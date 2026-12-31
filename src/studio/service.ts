/** Coordinate the owner-facing timeline, native sessions, and the verified private-chat transport. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { studioBlockTarget, studioTaskStatusLabel } from './domain.ts'
import type { ManagedWorkerStore } from '../managed-worker/store.ts'
import type { StudioPreference as StoredPreference } from '../managed-worker/memory-store.ts'
import type { ProjectChange } from '../managed-worker/project-store.ts'
import { verifyWorkspaceIdentity, WorkspacePathError } from '../managed-worker/workspace.ts'
import { confirmStudioModel, studioModelOptions } from './models.ts'
import { StudioError } from './pending.ts'
import { classifyOwnerInput, namesConfirmation, refersToThisConfirmation, type OwnerInput, type TextDecision } from './owner-text.ts'
import { ASSISTANT_CONVERSATION, GUARD_PENDING_CHOICES, GUARD_PENDING_PREFIX, GUARD_PENDING_TEXT_HINT, SELF_UPDATE_PENDING_ID, SELF_UPDATE_CHOICES, STUDIO_TEXT_LIMIT,
  type FeishuState, type StudioEvent, type StudioHealthStatus, type StudioFeishuMessageStatus, type StudioForwardSummary, type StudioMessage, type StudioMessageStatus, type StudioPending,
  type StudioPreference, type StudioProjectArchive, type StudioProjectCoordinate, type StudioProjectCreate, type StudioProjectSummary, type StudioSend, type StudioSettings } from './protocol.ts'
import { StudioSessions } from './sessions.ts'
import type { StudioFeishuInput, StudioFeishuPort } from './feishu.ts'
import type { StudioHttpOperations } from './http.ts'
import type { StudioConfigurationOp } from './settings-protocol.ts'
import { resolveLoadedBuildInfo } from './build-info.ts'
import { disabledSelfUpdateStatus, studioBuildIdentity, type StudioSelfUpdate } from './self-update.ts'

interface StudioServiceRuntime {
  readonly updates?: StudioSelfUpdate
  draining(): boolean
  probation?(): boolean
  sealed(): boolean
  available(): boolean
  configOk(): boolean
}

type FeishuLookup = { scope: string; verifiedMessage(id: string, cutover: number, signal: AbortSignal): Promise<StudioFeishuInput> }
const preferenceView = ({ prefKey, ...value }: StoredPreference): StudioPreference => ({ ...value, key: prefKey })
const projectView = ({ id, name, objective, workspacePath, state, managementEpoch }: StudioProjectSummary): StudioProjectSummary =>
  ({ id, name, objective, workspacePath, state, managementEpoch })

/** Offer the same Assistant and pending state to the authorized Web and Feishu entry points. */
export class StudioService {
  readonly sessions: StudioSessions
  private feishuLookup?: FeishuLookup
  private readonly listeners = new Set<(event: StudioEvent) => void>()
  private updateQueued = false
  readonly subscribe = (listener: (event: StudioEvent) => void) => { this.listeners.add(listener); return () => this.listeners.delete(listener) }
  private publish(event: StudioEvent): void {
    for (const listener of this.listeners) {
      try { listener(event) } catch { this.ctx.logger.warn('Studio update observer failed') }
    }
  }
  private changed = () => {
    if (!this.listeners.size || this.updateQueued || this.stopping.aborted) return
    this.updateQueued = true
    queueMicrotask(() => { this.updateQueued = false; if (!this.stopping.aborted) this.publish({ kind: 'update', scope: 'studio' }) })
  }
  private reactionDegraded = false
  private mediaDegraded = false
  private ownerLookups = 0

  constructor(private readonly ctx: Context, private readonly domain: ManagedWorkerStore, cwd: string,
    defaults: Pick<StudioSettings, 'assistant' | 'leader'>, ready: (agent: Agent, role: 'assistant' | 'leader') => boolean,
    private readonly stopping: AbortSignal, private readonly feishuState: () => FeishuState, private readonly wake: () => void,
    private readonly settingsScope?: string, private readonly runtime?: StudioServiceRuntime) {
    domain.onStudioChange = this.changed
    this.sessions = new StudioSessions(ctx, domain, cwd, defaults, ready, stopping, wake, (id, project) => this.prepareChatUpdate(id, project), event => this.publish(event))
  }

  /** 健康读取不经过普通状态查询，不刷新待办或调用 Feishu / 模型适配器。 */
  health(internalProbe = false): StudioHealthStatus {
    const build = studioBuildIdentity(resolveLoadedBuildInfo())
    const sqlite = this.domain.sqliteHealth(), configOk = this.runtime?.configOk() ?? !this.stopping.aborted
    const feishu = this.feishuState(), transportOk = feishu === 'disabled' || feishu === 'online'
    // 私有探针可测试候选就绪，但浏览器在控制器确认前仍看到排空；业务写入使用独立栅栏。
    const draining = this.runtime?.draining() || (!internalProbe && this.runtime?.probation?.())
    const ok = configOk && sqlite.ok && transportOk
    const ready = ok && !draining && (this.runtime?.available() ?? !this.stopping.aborted)
    return { ...build, ok, ready, phase: draining ? 'draining' : ready ? 'ready' : 'starting', pid: process.pid, sqlite, feishu, configOk }
  }

  get busy(): boolean { return this.sessions.busy || this.ownerLookups > 0 }

  private assertAccepting(): void {
    if (this.runtime?.draining() || this.runtime?.probation?.()) throw new StudioError('STUDIO_DRAINING', 'Studio is not accepting writes during managed reload.', 503)
  }

  private get store() { return this.domain.studio }

  bindFeishuLookup(lookup: FeishuLookup): void { this.feishuLookup = lookup }

  private project(id: string, state?: StudioProjectSummary['state'], expectedEpoch?: number) {
    const project = this.domain.studioProject(id)
    if (!project) throw new StudioError('PROJECT_NOT_FOUND', 'This Studio project does not exist.', 404)
    if (expectedEpoch !== undefined && project.managementEpoch !== expectedEpoch) {
      throw new StudioError('PROJECT_EPOCH_CONFLICT', 'Studio project state changed. Reload its management epoch.', 409)
    }
    if (state && project.state !== state) throw project.state === 'archived'
      ? new StudioError('PROJECT_ARCHIVED', 'This project is archived. Reopen it before making changes.', 409)
      : new StudioError('PROJECT_NOT_ARCHIVED', 'This Studio project is already active.', 409)
    return project
  }

  private conversation(id: string): void { if (id !== ASSISTANT_CONVERSATION) this.project(id) }

  private async send(input: StudioSend, signal: AbortSignal) {
    if (input.conversationId !== ASSISTANT_CONVERSATION) {
      const project = this.project(input.conversationId, 'active')
      if (!project.leaderSessionId || project.readonlyLegacy) await this.sessions.ensureProjectLeader(input.conversationId, signal)
    }
    signal.throwIfAborted()
    if (input.conversationId !== ASSISTANT_CONVERSATION) this.project(input.conversationId, 'active')
    const { message, created } = this.store.addUser({ ...input, channel: 'gui' })
    if (created) {
      this.ownerInput(message, message.replyTo ? this.store.pendingItem(message.replyTo) : undefined)
      this.wake()
    }
    return this.store.message(message.conversationId, message.id) ?? message
  }

  /** 两个可信入口共用这一分流。先处理读查询、确认与定向控制，不等任何模型轮次。 */
  private ownerInput(message: StudioMessage, direct?: StudioPending, input = classifyOwnerInput(message.text, message.conversationId, direct), recovered = false): void {
    if (input.kind === 'feishu-check') { this.reply(message.id, '此指令仅用于飞书私聊绑定验证。'); return }
    if (input.kind === 'pending') { this.publishPendingSummary(message.id); return }
    if (input.kind === 'projects') {
      const projects = this.domain.studioProjects()
      this.reply(message.id, projects.length === 0 ? '目前没有登记的项目。'
        : [`目前有 ${projects.length} 个项目：`, ...projects.slice(0, 50).map(item => `- ${item.name}（${item.id}）`),
          ...(projects.length > 50 ? ['这里只列出前 50 项。'] : [])].join('\n'))
      return
    }
    if (input.kind === 'active-work') {
      const active = this.domain.studioActiveTasks()
        .map(task => `${task.displayCode} · ${task.title}（${studioTaskStatusLabel[task.status]}）`).concat(this.sessions.activeWork())
      this.reply(message.id, active.length ? `Assistant 当前正在处理：\n${active.map(item => `- ${item}`).join('\n')}`
        : 'Assistant 当前没有在处理的请求。')
      return
    }
    if (input.kind === 'work-query') { this.ownerWorkQuery(message, input.query); return }
    if (input.kind === 'confirmation-status') { this.publishDecisions(message.id, input.target, direct); return }
    if (input.kind === 'task-stop') {
      const task = this.domain.task(input.taskId)
      if (!task || (message.conversationId !== ASSISTANT_CONVERSATION && message.conversationId !== task.projectId)) {
        this.reply(message.id, '没有找到对应的任务。未停止任何工作。')
      } else if (this.sessions.stopTask(task.taskId)) this.reply(message.id, `已停止任务 ${task.displayCode}，其他任务不受影响。`)
      else this.reply(message.id, '该任务不再运行，没有改变任何工作。')
      return
    }
    if (input.kind === 'self-update-decision') {
      const id = input.id ?? direct?.id
      if (!id || input.approve === undefined || (direct && direct.id !== id) || message.conversationId !== ASSISTANT_CONVERSATION) {
        this.reply(message.id, '没有作出更新决定：请直接回复确认消息，或指定确切的更新待办 ID。'); return
      }
      const item = this.store.pendingItem(id)
      if (!item || message.createdAt < item.createdAt) { this.reply(message.id, '找不到当前的更新待办。'); return }
      try {
        const settled = this.answerConfirmation(id, SELF_UPDATE_CHOICES[input.approve ? 0 : 1], message.channel === 'feishu' ? 'feishu' : 'gui', 'text')
        this.reply(message.id, `${this.describeDecision(settled)}：${settled.title}。`)
      } catch (error) {
        if (!(error instanceof StudioError)) throw error
        this.reply(message.id, '未作出更新决定：该事项已处理、失效或不可确认。')
      }
      return
    }
    if (input.kind === 'self-update-prepare') {
      try { this.reply(message.id, this.prepareChatUpdate(message.id)) }
      catch (error) {
        if (!(error instanceof StudioError)) throw error
        this.reply(message.id, `未能发起自举更新：${error.message}`)
      }
      return
    }
    if (input.kind === 'guard-decision') { this.reply(message.id, this.guardTextDecision(message, input, direct)); return }
    if (input.kind === 'confirmation-ack') { this.reply(message.id, '仍待确认：这条文字没有批准事项。请明确说「批准」或「拒绝」。'); return }
    if (input.kind === 'decision') {
      const result = this.textDecision(message, input.decision, direct)
      if (result !== undefined) { this.reply(message.id, result); return }
    }
    if (input.kind === 'unblock') {
      const unblocking = input.command
      this.refreshBlockers()
      const item = this.store.openBlockers().find(item => item.taskId === unblocking.taskId)
      if (!item || message.createdAt < item.createdAt) { this.reply(message.id, '找不到对应的当前阻塞。未改变任何任务。'); return }
      try {
        this.answerBlock(item.id, unblocking.detail, message.channel === 'feishu' ? 'feishu' : 'gui')
        this.reply(message.id, '已解除该任务的阻塞，原执行不会自动重启。')
      } catch (error) {
        if (!(error instanceof StudioError)) throw error
        this.reply(message.id, '该任务的阻塞已处理或失效。未重新派工。')
      }
      return
    }
    if (input.kind === 'route-control') {
      const control = input.command
      const related = this.sessions.relatedWork(message)
      const target = control.target.replace(/^[#＃]/u, '')
      const task = target ? this.domain.task(target) : related && this.domain.task(related.taskId)
      const validRoom = message.conversationId === ASSISTANT_CONVERSATION || task?.projectId === message.conversationId
      if (task && validRoom) {
        if (this.sessions.stopTask(task.taskId)) {
          if (control.kind === 'redirect') this.reply(message.id, `任务 ${task.displayCode} 已停止。请另发明确的新请求；不会沿用旧任务授权。`)
          else this.reply(message.id, `已停止任务 ${task.displayCode}，其他任务不受影响。`)
        } else this.reply(message.id, '该任务不再运行，没有改变任何工作。')
        return
      }
      const result = this.sessions.control(message, control)
      if (result?.reply) { this.reply(message.id, result.reply); return }
      if (result?.redirectFrom) { this.sessions.enqueue(message, result.redirectFrom); return }
      this.reply(message.id, '没有唯一对应的在途事项；没有停止任何工作。请直接回复相关消息，或指定任务 ID。')
      return
    }
    this.sessions.enqueue(message, undefined, recovered)
  }

  /** 模型和应急命令共用宿主登记的运行指纹；这里只创建预检，不消费切换版本的确认。 */
  private prepareChatUpdate(requestId: string, project?: StudioProjectCoordinate): string {
    this.assertAccepting()
    const status = this.runtime?.updates?.status()
    if (!status?.enabled) throw new StudioError('STUDIO_SELF_UPDATE_DISABLED', '当前 Host 未配置受管自更新。', 409)
    if (!status.managedReload) throw new StudioError('STUDIO_UPDATE_RELOAD_UNAVAILABLE', '当前 Host 未启用受管自动重启。', 409)
    try {
      const record = this.updates().prepareUpdate({ requestId, ...project, expectedCurrentFingerprint: status.current.artifactFingerprint }, this.stopping, requestId)
      if (record.phase !== 'prechecking') return `本请求已登记（更新 ID：${record.updateId}，当前状态：${record.phase}），未重复发起更新。`
      return `已开始 Agent Studio 自举更新预检（更新 ID：${record.updateId}）。预检通过后会发送确认卡片，批准后才会切换版本并重启。`
    } catch (error) {
      if (error instanceof StudioError && error.code === 'STUDIO_UPDATE_BUSY') {
        throw new StudioError(error.code, '已有正在进行的 Agent Studio 更新，请先处理当前待办或等待完成。', error.status)
      }
      throw error
    }
  }

  private reply(id: string, text: string): void {
    this.store.addReply(id, text)
    this.store.finishMessage(id, 'completed')
  }

  private intake(message: StudioMessage | undefined, forward?: StudioForwardSummary): StudioMessageStatus {
    if (!message || message.role !== 'user') return { accepted: false, messageId: null, messageStatus: null, forward: null, tasks: [] }
    forward ??= this.store.forwardByOrigin(message.id) ?? this.store.forwardByProjectMessage(message.id)
    const destination = forward ? this.store.message(forward.projectId, forward.projectMessageId) : message
    const task = destination && this.domain.taskForInput(destination)
    return { accepted: true, messageId: message.id, messageStatus: message.status ?? null,
      forward: forward ? { forwardId: forward.forwardId, projectId: forward.projectId, projectName: forward.projectName,
        projectMessageId: forward.projectMessageId, status: forward.status } : null, tasks: task ? [task] : [] }
  }

  private intakeText(status: StudioMessageStatus): string {
    if (!status.accepted) return 'Studio 尚未受理登记。若是当前飞书私聊的消息，可以用「补交消息 <飞书消息 ID>」手动补交。'
    const stage = { registered: '排队中', running: '执行中', delegated: '已派发', delivered: '已交付', failed: '处理失败', interrupted: '已中断' } as const
    const messageStage = { queued: '排队中', running: '执行中', completed: '对话已处理（不等于任务已交付）', failed: '处理失败', interrupted: '已中断' } as const
    return [`已受理登记（${status.messageId}）${status.messageStatus ? ` · ${messageStage[status.messageStatus]}` : ''}`,
      ...(status.forward ? [`项目「${status.forward.projectName}」 · ${stage[status.forward.status]}（${status.forward.forwardId}）`] : []),
      ...status.tasks.map(task => `任务 ${task.displayCode} · ${studioTaskStatusLabel[task.status]} · ${task.title}`)].join('\n')
  }

  private ownerWorkQuery(message: StudioMessage, query: Extract<OwnerInput, { kind: 'work-query' }>['query']): void {
    const { kind, id } = query
    if (kind === 'tasks') {
      const room = message.conversationId === ASSISTANT_CONVERSATION ? undefined : message.conversationId
      const tasks = this.domain.tasks(room).items.slice(0, 10)
      this.reply(message.id, tasks.map(task => `${task.displayCode} · ${studioTaskStatusLabel[task.status]} · ${task.title}`).join('\n') || '没有已登记的任务。')
      return
    }
    if (kind === 'task') {
      const task = id && this.domain.task(id)
      this.reply(message.id, task && (message.conversationId === ASSISTANT_CONVERSATION || message.conversationId === task.projectId)
        ? `任务 ${task.displayCode} · ${studioTaskStatusLabel[task.status]} · ${task.title}` : '没有找到对应的任务。')
      return
    }
    if (id && /^om_/u.test(id) && message.conversationId === ASSISTANT_CONVERSATION) {
      this.ownerLookups++
      void this.feishuStatus(id, kind === 'resubmit', this.stopping).then(status => {
        if (!this.stopping.aborted) this.reply(message.id, this.intakeText(status))
      }, error => {
        if (!this.stopping.aborted) this.reply(message.id, error instanceof StudioError ? error.message : '未能确认飞书消息的受理状态。')
      }).catch(() => { if (!this.stopping.aborted) this.ctx.logger.warn('Studio could not publish the Feishu intake query') }).finally(() => { this.ownerLookups--; this.wake() })
      return
    }
    if (kind === 'resubmit') { this.reply(message.id, '请在 Assistant 指定精确的飞书消息 ID。'); return }
    const { conversationId } = message
    const course = id && this.store.forwardById(id)
    if (course && (course.projectId === conversationId || conversationId === ASSISTANT_CONVERSATION)) {
      const source = course.projectId === conversationId ? course.projectMessageId : course.originMessageId
      this.reply(message.id, this.intakeText(this.intake(this.store.message(conversationId, source), course)))
      return
    }
    let parent = id ?? message.replyTo
    for (let depth = 0; parent && depth < 64; depth++) {
      const input = this.store.message(conversationId, parent)
      if (input?.role === 'user' && input.id !== message.id) { this.reply(message.id, this.intakeText(this.intake(input))); return }
      parent = input?.replyTo
    }
    this.reply(message.id, '没有找到对应的已登记消息。请回复这条消息或指定消息 ID / 受理追踪号。')
  }

  private async feishuStatus(messageId: string, resubmit: boolean, request: AbortSignal): Promise<StudioFeishuMessageStatus> {
    const signal = AbortSignal.any([request, this.stopping])
    signal.throwIfAborted()
    if (!/^om_[a-zA-Z0-9_-]{1,253}$/u.test(messageId)) throw new StudioError('INVALID_INPUT', 'Expected an exact Feishu message ID.')
    const lookup = this.feishuLookup
    if (!lookup) throw new StudioError('FEISHU_LOOKUP_UNAVAILABLE', 'Feishu message lookup requires a configured binding and credentials.', 503)
    const cutover = this.store.feishuCutover(lookup.scope)
    if (cutover === undefined) throw new StudioError('FEISHU_LOOKUP_UNAVAILABLE', 'No verified Feishu private chat binding is active.', 503)
    const received = () => this.store.feishuInput(lookup.scope, messageId)
    const known = (message: StudioMessage) => {
      if (resubmit) {
        const item = message.replyTo ? this.store.pendingItem(message.replyTo) : undefined
        this.assertRecoverableFeishu(classifyOwnerInput(message.text, message.conversationId, item), item)
      }
      return { feishuMessageId: messageId, ...this.intake(message) }
    }
    const prior = received()
    if (prior) return known(prior)
    const source = await lookup.verifiedMessage(messageId, cutover, signal)
    signal.throwIfAborted()
    if (lookup !== this.feishuLookup || this.store.feishuCutover(lookup.scope) !== cutover || source.scope !== lookup.scope || source.id !== messageId) {
      throw new StudioError('FEISHU_BINDING_CHANGED', 'The Feishu binding changed. No message was submitted.', 409)
    }
    // 长连接或并行补交可能已登记同一消息；控制类即使已登记也不可补交。
    if (resubmit) await this.receiveFeishu(source, signal, true)
    return { feishuMessageId: messageId, ...this.intake(received()) }
  }

  private decisionsNamed(target: string): StudioPending[] {
    const exact = this.store.pendingItem(target.replace(/^[#＃]/u, ''))
    if (exact?.kind === 'confirmation') return [exact]
    return [...this.store.openConfirmations(), ...this.store.recentDecisions()].filter(item => namesConfirmation(target, item,
      item.conversationId === ASSISTANT_CONVERSATION ? undefined : this.domain.studioProject(item.conversationId)?.name))
  }

  private describeDecision(item: StudioPending): string {
    return item.state === 'pending' ? '待你确认' : item.state === 'expired' ? '已失效'
      : item.id.startsWith(GUARD_PENDING_PREFIX) ? `已处理：${item.answer ?? ''}`
        : item.answer === item.options[0] ? '已记录批准（不等于动作已执行）' : '已记录拒绝'
  }

  private publishDecisions(id: string, target: string, direct?: StudioPending): void {
    const items = target ? this.decisionsNamed(target) : direct?.kind === 'confirmation' ? [direct]
      : this.store.recentDecisions().slice(0, 10)
    if (!items.length) { this.reply(id, target ? '没有找到对应的确认事项。' : '目前没有已处理的确认事项。'); return }
    this.reply(id, items.slice(0, 10).map(item => `${item.title}（${item.id}）：${this.describeDecision(item)}${items.length === 1 && item.detail ? `\n${item.detail}` : ''}`)
      .join('\n').slice(0, STUDIO_TEXT_LIMIT).toWellFormed())
  }

  /** 守卫待办没有「批准」语义。只接受原卡片下的明确动作，或动作加确切待办 ID。 */
  private guardTextDecision(message: StudioMessage, { action, id }: Extract<OwnerInput, { kind: 'guard-decision' }>, direct?: StudioPending): string {
    const anchor = direct?.id.startsWith(GUARD_PENDING_PREFIX) ? direct : undefined
    if (!action) return GUARD_PENDING_TEXT_HINT
    if (anchor && id && anchor.id !== id) return '回复对象与指定的拦截事项不一致，未改变任何任务。'
    const item = anchor ?? (id && this.store.pendingItem(id))
    if (!item || message.createdAt < item.createdAt) return '没有找到对应的当前拦截事项，未改变任何任务。'
    try {
      this.sessions.answer(item.id, action, message.channel === 'feishu' ? 'feishu' : 'gui', 'text')
      return action === GUARD_PENDING_CHOICES[0] ? `已取消任务 ${item.taskDisplayCode ?? ''}，原执行不会重启。`
        : `已解除任务 ${item.taskDisplayCode ?? ''} 的等待，不重放被拒动作。如需继续，请另发合规范围的新请求。`
    } catch (error) {
      if (error instanceof StudioError) return '该拦截事项已经处理或失效，未改变任何任务。'
      throw error
    }
  }

  /** 只能用认证用户的原文确定决定与对象。不能把其他文字、模型解释或旧答复当成当前授权。 */
  private textDecision(message: StudioMessage, parsed: TextDecision, direct?: StudioPending): string | undefined {
    const anchor = direct?.kind === 'confirmation' ? direct : undefined
    const mentionsAnchor = anchor && (refersToThisConfirmation(parsed.target) || namesConfirmation(parsed.target, anchor,
      anchor.conversationId === ASSISTANT_CONVERSATION ? undefined : this.domain.studioProject(anchor.conversationId)?.name))
    const matches = anchor ? mentionsAnchor ? [anchor] : [] : this.decisionsNamed(parsed.target)
    if (!anchor && !matches.length && parsed.ambiguous && parsed.target) return undefined
    if (matches.length !== 1) return matches.length > 1
      ? `没有作出决定：有多个匹配事项。请直接回复其中一条，或说清是哪项。\n${matches.slice(0, 6).map(item => `${item.title}（${item.id}）`).join('\n')}`
      : '没有作出决定：请明确是哪一项确认，可直接回复对应的确认消息。'
    const item = matches[0]!
    if (item.state !== 'pending') return `没有再次作出决定：${item.title}，${this.describeDecision(item)}。`
    if (message.createdAt < item.createdAt) return '这条消息早于当前确认，未作出决定。'
    if (item.id.startsWith(GUARD_PENDING_PREFIX)) return GUARD_PENDING_TEXT_HINT
    if (SELF_UPDATE_PENDING_ID.test(item.id)) return '更新决定须直接回复对应确认消息，或指定确切更新待办 ID。'
    const selected = item.options[parsed.approve ? 0 : 1]
    if (item.options.length !== 2 || selected === undefined) return '该事项没有可对应的批准或拒绝选项。'
    try {
      const settled = this.sessions.answer(item.id, selected, message.channel === 'feishu' ? 'feishu' : 'gui', 'text')
      return `${this.describeDecision(settled)}：${settled.title}。`
    } catch (error) {
      if (error instanceof StudioError) return '未作出决定：该事项已经处理、失效或当前不可确认。'
      throw error
    }
  }

  /** Refresh the status of managed blockers without invoking a model, changing a job, or clearing a hold. */
  refreshBlockers(): void {
    if (this.runtime?.draining() || this.runtime?.probation?.()) return
    const current = new Map(this.domain.studioBlockingItems().map(item => [item.id, item]))
    const previous = new Map(this.store.openBlockers().map(item => [item.id, item]))
    for (const item of current.values()) if (!previous.has(item.id) || item.conflict && !previous.get(item.id)?.conflict) this.store.addPending(item)
    for (const item of previous.values()) if (!current.has(item.id)) this.store.settlePending(item.id, 'expired')
  }

  private publishPendingSummary(requestId: string): void {
    this.refreshBlockers()
    const count = this.store.pendingCount()
    const items = this.store.pending().items.filter(item => item.state === 'pending').slice(0, 10)
    const summary = !count ? '目前没有待你处理的事项。' : [`还有 ${count} 项待你处理：`, ...items.map((item, index) =>
      `${index + 1}. ${item.requester} — ${item.title.slice(0, 160)}${item.taskDisplayCode ? `（任务 ${item.taskDisplayCode}）` : ''}`
      + (item.kind === 'confirmation' ? ` · 待你确认（${item.id}）` : '')),
    ...(items.some(item => item.kind === 'confirmation' && !item.id.startsWith(GUARD_PENDING_PREFIX))
      ? ['可直接回复对应的确认消息说「批准」或「拒绝」，也可以在私聊说清决定和事项。'] : []),
    ...(items.some(item => item.id.startsWith(GUARD_PENDING_PREFIX)) ? [GUARD_PENDING_TEXT_HINT] : []),
    ...(count > items.length ? ['这里只显示前 10 项；可说出要查询的确切事项。'] : [])].join('\n')
    this.reply(requestId, summary)
  }

  /** 仅解除指定版本的现役阻塞，不恢复执行授权或重派原任务。 */
  private answerBlock(id: string, value: string, channel: 'gui' | 'feishu'): StudioPending {
    const target = studioBlockTarget(id)
    const item = this.store.pendingItem(id)
    if (!target || !item || item.kind !== 'blocked' || item.state !== 'pending' || item.taskId !== target.taskId) {
      throw new StudioError('BLOCK_NOT_CURRENT', 'The task is no longer waiting on this block.', 409)
    }
    if (item.conflict) {
      const settled = this.domain.resolveGitConflict(id, target.taskId, target.version, value, channel)
      if (!settled) throw new StudioError('BLOCK_NOT_CURRENT', 'The Git conflict is no longer current.', 409)
      this.sessions.terminateInvalidated([target.taskId]); this.wake()
      return settled
    }
    if (!value.trim() || value.length > 1_000 || !value.isWellFormed() || value.includes('\0')) {
      throw new StudioError('INVALID_ANSWER', 'Describe the condition you verified in at most 1000 characters.')
    }
    if (!this.domain.invalidateTask(target.taskId, 'interrupted', target.version)) {
      throw new StudioError('BLOCK_NOT_CURRENT', 'The blocking condition is no longer current.', 409)
    }
    this.sessions.terminateInvalidated([target.taskId])
    this.sessions.notifyForwardTask(target.taskId)
    const settled = this.store.settlePending(id, 'resolved', value.trim(), channel)
    this.wake()
    return settled ?? item
  }

  private task(id: string) {
    const item = this.domain.task(id, true)
    if (!item) throw new StudioError('TASK_NOT_FOUND', 'Studio task not found.', 404)
    return item
  }

  private scoped(settings: StudioSettings): StudioSettings {
    return this.settingsScope ? { ...settings, scope: this.settingsScope } : settings
  }

  private async saveSettings(input: StudioSettings, request: AbortSignal): Promise<StudioSettings> {
    const signal = AbortSignal.any([request, this.stopping])
    if ((input.scope !== undefined && input.scope !== this.settingsScope) || input.revision !== this.sessions.settings.revision) {
      throw new StudioError('SETTINGS_CONFLICT', 'Studio settings changed. Reload them before saving.', 409)
    }
    await Promise.all([input.assistant, input.leader].map(route => route ? confirmStudioModel(this.ctx, route, signal) : undefined))
    signal.throwIfAborted()
    return this.scoped(this.store.saveSettings(input))
  }

  private async createProject(input: StudioProjectCreate, signal: AbortSignal): Promise<StudioProjectSummary> {
    const workspace = input.workspacePath === undefined ? null : this.domain.projects.workspaceBinding(input.workspacePath)
    const leaderSessionId = await this.sessions.prepareLeader(signal)
    if (workspace && !verifyWorkspaceIdentity(workspace.root, workspace)) {
      throw new WorkspacePathError('STUDIO_WORKSPACE_INVALID', 'The workspace changed while preparing the project. No project was created.')
    }
    return projectView(this.domain.projects.create({ ...input, workspacePath: workspace?.root ?? null, leaderSessionId }))
  }

  private changedProject(change: ProjectChange): StudioProjectSummary { this.sessions.projectChanged(change); return projectView(change.project) }

  private async bindLeader({ projectId, expectedEpoch }: StudioProjectCoordinate, reopen: boolean, signal: AbortSignal) {
    this.project(projectId, reopen ? 'archived' : 'active', expectedEpoch)
    const id = await this.sessions.prepareLeader(signal)
    return this.changedProject(reopen ? this.domain.projects.reopen(projectId, expectedEpoch, id)
      : this.domain.projects.replaceLeader(projectId, expectedEpoch, id))
  }

  private projectArchive(projectId: string): StudioProjectArchive {
    const project = this.project(projectId)
    return { projectId, decisions: '', progress: '', openIssues: '', updatedAt: null, ...this.domain.projectArchive.get(projectId),
      readonly: project.state === 'archived' }
  }

  private preferenceResult(item: StoredPreference | undefined): StudioPreference {
    if (!item) throw new StudioError('PREFERENCE_CONFLICT', 'This preference changed or was forgotten. Reload before making changes.', 409)
    return preferenceView(item)
  }

  private updates(): StudioSelfUpdate {
    if (!this.runtime?.updates) throw new StudioError('STUDIO_SELF_UPDATE_DISABLED', 'Studio self-update is not provisioned for this Host.', 409)
    return this.runtime.updates
  }

  private answerConfirmation(id: string, value: string, by: 'gui' | 'feishu', via: 'gui' | 'card' | 'text') {
    this.assertAccepting()
    return SELF_UPDATE_PENDING_ID.test(id) ? this.updates().answer(id, value, by) : this.sessions.answer(id, value, by, via)
  }

  private pendingSource(item: StudioPending): StudioPending {
    const recordSessionId = item.kind === 'blocked' ? this.domain.studioPendingRecord(item.id) : undefined
    return recordSessionId && (this.store.session(recordSessionId) || this.domain.studioSession(recordSessionId))
      ? { ...item, recordSessionId } : item
  }

  readonly operations: Omit<StudioHttpOperations, StudioConfigurationOp> = {
    selfUpdateStatus: ({ updateId }) => this.runtime?.updates?.status(updateId) ?? disabledSelfUpdateStatus(),
    prepareSelfUpdate: (input, signal) => this.updates().prepareUpdate(input, signal),
    rollbackSelfUpdate: (input, signal) => this.updates().rollbackSelfUpdate(input, signal),
    state: () => {
      this.refreshBlockers()
      return { projects: this.domain.studioProjects(), archivedProjects: this.domain.studioProjects('archived'), pendingCount: this.store.pendingCount(), settings: this.scoped(this.sessions.settings),
        feishu: this.feishuState(), ...(this.reactionDegraded && { feishuReactionDegraded: true }), ...(this.mediaDegraded && { feishuMediaDegraded: true }), hiddenSessionIds: this.domain.studioHiddenIds(),
        uiPreferences: this.store.getUiPreferences() }
    },
    models: (_input, signal) => studioModelOptions(this.ctx, AbortSignal.any([signal, this.stopping])),
    settings: (input, signal) => this.saveSettings(input, signal),
    // 存储写入提交后会广播更新，其他设备重读 state 即可同步。
    uiPreferences: input => this.store.setUiPreferences(input),
    timeline: input => {
      const { conversationId, topicId, threadRootId } = input
      this.conversation(conversationId)
      if (topicId !== undefined && threadRootId !== undefined) throw new StudioError('INVALID_INPUT', 'Expected either a topic or a reply thread.')
      const root = topicId ?? threadRootId
      if (root && !this.store.message(conversationId, root)) throw new StudioError('TOPIC_NOT_FOUND', 'Studio topic not found.', 404)
      this.refreshBlockers()
      const { pending, ...page } = this.store.timeline(input)
      return { ...page, pending: pending.map(item => this.pendingSource(item)) }
    },
    topics: ({ conversationId, before }) => {
      this.conversation(conversationId)
      return this.store.topics(conversationId, before)
    },
    message: ({ conversationId, id }) => {
      this.conversation(conversationId)
      const message = this.store.message(conversationId, id)
      if (!message) throw new StudioError('MESSAGE_NOT_FOUND', 'Studio message not found.', 404)
      return message
    },
    send: (input, signal) => this.send(input, signal),
    messageStatus: ({ conversationId, id }) => {
      this.conversation(conversationId)
      const message = this.store.message(conversationId, id)
      if (!message || message.role !== 'user') throw new StudioError('MESSAGE_NOT_FOUND', 'Studio owner message not found.', 404)
      return this.intake(message)
    },
    feishuMessageStatus: ({ messageId }, signal) => this.feishuStatus(messageId, false, signal),
    resubmitFeishuMessage: ({ messageId }, signal) => this.feishuStatus(messageId, true, signal),
    createProject: (input, signal) => this.createProject(input, signal),
    updateProject: ({ projectId, expectedEpoch, ...changes }) => this.changedProject(this.domain.projects.update(projectId, expectedEpoch, changes)),
    replaceProjectLeader: (input, signal) => this.bindLeader(input, false, signal),
    archiveProject: ({ projectId, expectedEpoch }) => this.changedProject(this.domain.projects.archive(projectId, expectedEpoch)),
    reopenProject: (input, signal) => this.bindLeader(input, true, signal),
    projectArchive: ({ projectId }) => this.projectArchive(projectId),
    updateProjectArchive: ({ projectId, ...fields }) => {
      this.project(projectId, 'active')
      return { ...this.domain.projectArchive.update(projectId, fields), readonly: false }
    },
    preferences: ({ projectId }) => {
      if (projectId !== undefined) this.project(projectId)
      return this.domain.memory.list(projectId).map(preferenceView)
    },
    savePreference: ({ projectId, key, text }) => {
      if (projectId !== undefined) this.project(projectId, 'active')
      if (this.domain.memory.get(key, projectId)) return this.preferenceResult(undefined)
      return preferenceView(this.domain.memory.save(key, text, projectId))
    },
    updatePreference: ({ projectId, key, expectedVersion, text }) => {
      if (projectId !== undefined) this.project(projectId, 'active')
      return this.preferenceResult(this.domain.memory.update(key, expectedVersion, text, projectId))
    },
    forgetPreference: ({ projectId, key, expectedVersion }) => {
      if (projectId !== undefined) this.project(projectId, 'active')
      return this.preferenceResult(this.domain.memory.forget(key, expectedVersion, projectId))
    },
    tasks: ({ conversationId, before, scope, status }) => {
      if (conversationId !== undefined) this.conversation(conversationId)
      return this.domain.tasks(conversationId, before, scope, status)
    },
    consultations: ({ conversationId, taskId, before }) => this.domain.consultations(conversationId, taskId, before),
    task: ({ taskId }) => {
      const task = this.task(taskId), consultations = this.domain.consultations(task.conversationId, task.taskId)
      return consultations.items.length ? { ...task, consultations } : task
    },
    stopTask: ({ taskId }) => {
      const task = this.task(taskId)
      if (!this.sessions.stopTask(task.taskId)) throw new StudioError('TASK_NOT_ACTIVE', 'This task is no longer active.', 409)
      return this.task(taskId)
    },
    pending: ({ before }) => {
      this.refreshBlockers()
      const page = this.store.pending(before)
      return { ...page, items: page.items.map(item => this.pendingSource(item)) }
    },
    answer: ({ id, value }) => studioBlockTarget(id) ? this.answerBlock(id, value, 'gui') : this.answerConfirmation(id, value, 'gui', 'gui'),
    records: ({ query, before }) => this.store.records(query, before),
    record: ({ sessionId, from }, signal) => this.sessions.record(sessionId, from ?? 0, signal),
  }

  /** Card identity and owner identity are separate checks: the adapter checked the latter before calling here. */
  private answerCard({ scope, messageId, pendingId, value }: Parameters<StudioFeishuPort['answer']>[0]): boolean {
    const item = this.store.feishuQuestion(scope, messageId)
    if (!item || item.id !== pendingId || item.state !== 'pending' || item.mobile !== 'card' || !item.options.includes(value)) return false
    try {
      this.assertAccepting()
      return (item.kind === 'blocked' && item.conflict ? this.answerBlock(item.id, value, 'feishu') : this.answerConfirmation(item.id, value, 'feishu', 'card')).state === 'resolved'
    }
    catch (error) { if (error instanceof StudioError) return false; throw error }
  }

  private assertRecoverableFeishu(input: OwnerInput, item?: StudioPending): void {
    if (item || input.kind !== 'conversation') {
      throw new StudioError('FEISHU_RECOVERY_CONTROL_UNSUPPORTED', 'Manual submission is only for task or conversation messages. Send a new control or confirmation instead.', 409)
    }
  }

  private receiveFeishu(input: StudioFeishuInput, signal: AbortSignal, recovered = false): Promise<void> {
    signal.throwIfAborted()
    this.assertAccepting()
    // A callback must point to the exact bound conversation/card; old-history replies are never new assignments.
    const anchors = [...new Set([input.parentId, input.rootId].filter((id): id is string => !!id))]
    const card = input.parentId ?? input.rootId
    const item = card ? this.store.feishuQuestion(input.scope, card) : undefined
    const conversationId = ASSISTANT_CONVERSATION
    const classified = classifyOwnerInput(input.text, conversationId, item)
    if (recovered) this.assertRecoverableFeishu(classified, item)
    if (classified.kind === 'feishu-check') return Promise.resolve()
    const parent = anchors.map(id => this.store.findMessageByFeishuRemoteId(id, input.scope)).find(value => value !== undefined)
      ?? (input.threadId ? this.store.feishuThread(input.scope, input.threadId) : undefined)
    if (item?.kind === 'question' && item.conversationId !== conversationId) {
      // 兼容既有的问题卡片；项目消息不加入 Assistant 的时间线。
      if (item.mobile === 'topic' && item.state === 'pending') {
        try { this.sessions.answer(item.id, input.text, 'feishu', 'topic') }
        catch (error) { if (!(error instanceof StudioError)) throw error }
      }
      return Promise.resolve()
    }
    if ((anchors.length || input.threadId) && !item && !parent) {
      if (recovered) throw new StudioError('FEISHU_MESSAGE_CONTEXT_UNKNOWN', 'The original reply context was not registered. Send a new standalone message.', 409)
      return Promise.resolve()
    }
    const replyTo = item?.conversationId === conversationId
      ? (item.kind === 'confirmation' && this.store.message(conversationId, item.id) ? item.id : item.messageId) ?? parent?.id
      : parent?.id
    const { message, created } = this.store.addUser({ requestId: input.id, conversationId, channel: 'feishu', text: input.text,
      ...(input.assetIds?.length && { assetIds: input.assetIds }), createdAt: input.sourceTimeMs, ...(replyTo ? { replyTo } : {}), feishu: { scope: input.scope, id: input.id,
        ...(input.threadId ? { threadId: input.threadId } : {}) } })
    if (!created) return Promise.resolve()
    if (item?.kind === 'question') {
      // 旧记录里的澄清仍可在绑定的原卡片补充；新对话不会再创建这类阻塞问答。
      let accepted = false
      if (item.mobile === 'topic' && item.state === 'pending') {
        try { this.sessions.answer(item.id, input.text, 'feishu', 'topic'); accepted = true }
        catch (error) { if (!(error instanceof StudioError)) throw error }
      }
      if (!accepted) this.store.addReply(message.id, '这项问题已处理或失效。')
      this.store.finishMessage(message.id, 'completed')
    } else this.ownerInput(message, item, classified, recovered)
    this.wake()
    return Promise.resolve()
  }

  readonly feishu: StudioFeishuPort & {
    assets(): ManagedWorkerStore['assets'] | undefined; mediaPermission(missing: boolean): void
  } = {
    assets: () => !this.stopping.aborted && !this.runtime?.sealed() && !this.runtime?.probation?.() && !this.runtime?.draining() ? this.domain.assets : undefined,
    mediaPermission: missing => { if (missing !== this.mediaDegraded) { this.mediaDegraded = missing; this.changed() } },
    ledger: () => !this.runtime?.sealed() && !this.runtime?.probation?.() ? this.store : undefined,
    activate: (scope, at) => {
      if (!this.runtime?.draining() && !this.runtime?.probation?.()) return this.store.activateFeishu(scope, at)
      const cutover = this.store.feishuCutover(scope)
      if (cutover === undefined || this.runtime.sealed()) throw new StudioError('STUDIO_DRAINING', 'Studio is draining for a managed update.', 503)
      return cutover
    },
    receive: (input, signal) => this.receiveFeishu(input, signal),
    answer: input => this.answerCard(input),
    next: scope => {
      if (this.runtime?.sealed() || this.runtime?.probation?.()) return
      this.refreshBlockers()
      // 出箱认领时已投影交付消息的 Guard 放行记录或待办风险说明，传输层无需再查任务。
      return this.store.nextFeishu(scope)
    },
    onChange: listener => this.subscribe(event => { if (event.kind === 'update') listener() }),
    processing: (scope, remoteId) => this.store.processingFeishu(scope, remoteId),
    reactionPermission: missing => { if (missing !== this.reactionDegraded) { this.reactionDegraded = missing; this.changed() } },
    finish: (id, remoteId) => this.store.finishFeishu(id, remoteId),
  }

}

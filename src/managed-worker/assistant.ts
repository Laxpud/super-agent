/** Assistant 和 Leader 从当前已认证的用户原文登记任务，Worker 只处理指定执行轮次。 */
import { AsyncLocalStorage } from 'node:async_hooks'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { freezeMessage, MessageId, type UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type SessionId } from '@deepseek-ai/dsh-session'
import type { ToolExecution, ToolExecutionResult, ToolOutputDefinition } from '@deepseek-ai/dsh-tools'
import { studioTaskText } from '../studio/domain.ts'
import { taskDisplayCodePattern } from '../studio/presentation.ts'
import { z } from 'zod'
import { CONSULT_ADVISOR, GUARD_REVIEW, FORWARD_PROJECT, LIST_PROJECTS, PREPARE_SELF_UPDATE, REGISTER_ARTIFACT, STUDIO_TEXT_LIMIT, WORKER_DELEGATE, WORKER_READ, type StudioModel, type StudioRole, type StudioWorkerPermission } from '../studio/protocol.ts'
import { StudioError } from '../studio/pending.ts'
import type { StudioSessions } from '../studio/sessions.ts'
import { isStudioMessageContext, newStudioSessionId } from '../studio/source.ts'
import { leaderDispatchWorkspace, studioPromptContext } from './project.ts'
import type { ManagedWorkerStore, StudioExecution, StudioStopEvidence } from './store.ts'
import { classifyProviderFailure, type WorkerModelPolicy } from './text-worker-model-policy.ts'
import { capabilities, taskProfiles, DEFAULT_GIT_CONCURRENT_MERGE_MODE, type StudioGitConcurrentMergeMode } from '../studio/settings-protocol.ts'
import { runtimeFailure, type AttemptFailure } from './stop-loss.ts'
import { StudioAdvisor, advisorArgs } from './advisor.ts'
import { WorkspaceDispatch, type DispatchWorkspace } from './workspace-dispatch.ts'
import { WorkerEvidence } from './worker-evidence.ts'
import { correctionArgs, type StudioGuardRuntime } from './guard-runtime.ts'
import { evaluateWorkerToolCall, inGuardRoot, type SemanticProposal, STUDIO_LIST_DIRECTORY, workerSandboxMatches, type WorkerGuardExecution, type WorkerSandboxPolicy } from './worker-guard.ts'
import { assertWorkspaceTraversal, canonicalizeWorkspaceRoot, listWorkspaceDirectory, namesWorkspace, resolveWorkspaceTarget, verifyWorkspaceIdentity, WORKSPACE_LIST_LIMIT, WorkspacePathError,
  type WorkspaceBinding, worktreeProtectedRoots } from './workspace.ts'

export const ASSISTANT_PRESET = 'agent-studio-assistant'
export const WORKER_PRESET = 'agent-studio-managed-worker'
const WORKER_TIMEOUT_MS = 180_000
const noArgs = z.strictObject({})
const boundedText = (max: number) => z.string().min(1).max(max).refine(value => value.isWellFormed() && !value.includes('\0') && !!value.trim())
const delegateArgs = z.strictObject({
  workspacePath: boundedText(4_096).exactOptional().describe('Assistant: absolute directory explicitly named by the owner, or a project directory containing an explicitly named absolute file. Leader: omit to use the project workspace.'),
  permission: z.enum(['read-only', 'workspace-write']).exactOptional().describe('Defaults to read-only. Workspace write requires a bound workspace and host-verified owner authorization.'),
  assetIds: z.array(z.uuid()).max(32).exactOptional().describe('Optional input asset IDs from this conversation. Current message attachments are included automatically.'),
  routeId: boundedText(256).exactOptional(), taskProfile: z.enum(taskProfiles).exactOptional(), minCapability: z.enum(capabilities).exactOptional(),
  retryTaskId: z.uuid().exactOptional().describe('Resume this failed task when the owner names its ID or replies in its thread.'),
  newStrategy: boundedText(2_000).exactOptional().describe('Changed approach, not additional authorization.'),
  newEvidence: boundedText(2_000).exactOptional().describe('New evidence for this attempt, not additional authorization.'),
  title: boundedText(120).exactOptional().describe('A display label only; do not put directions or permissions in it.'),
  request: boundedText(STUDIO_TEXT_LIMIT).exactOptional().describe('Omit to use the current owner request. If supplied, it must match that request verbatim.'),
})
const displayCode = z.string().regex(taskDisplayCodePattern)
const taskArg = z.strictObject({ taskId: z.union([z.uuid(), displayCode]).optional(), displayCode: displayCode.optional() })
  .refine(input => !!input.taskId !== !!input.displayCode)
const artifactArgs = z.strictObject({ path: boundedText(4_096), label: z.string().max(256).exactOptional(),
  snapshot: z.boolean().exactOptional().describe('Request an independent copy instead of the default workspace reference. Oversize files remain references.') })
const forwardArgs = z.strictObject({
  projectId: boundedText(256).describe('The exact ID of the existing project named by the owner.'),
  request: boundedText(STUDIO_TEXT_LIMIT).exactOptional().describe('Omit to forward the original owner text. If supplied, it must match verbatim.'),
})

const delegatePermission = "When delegating, pass permission: 'workspace-write' if the owner explicitly asks to create, edit, or delete files or run mutating commands in the workspace; use 'read-only' for inspection or analysis."
const guardedWorkerPermission = `The standing sandbox never changes. When the owner's explicit request requires a file write, edit, or single literal shell command (such as rm, mv, cp, or git commit) beyond your standing sandbox in a bound workspace, invoke the tool with sandbox_permissions: 'workspace-write' (or 'danger-full-access' for explicitly authorized external edits) and a concise justification so Studio's Semantic Guard can review it. Use one simple literal command per bash call; avoid chaining with &&, semicolons, or pipes when a single command suffices. For read-only inspection do not request wider permissions. A denial is not permission. If available, use ${GUARD_REVIEW} only with concrete new evidence, narrowed scope or a specific contradiction; after approval repeat the exact reviewed call once.`
const prompts: Record<StudioRole, string> = {
  assistant: `You are the Agent Studio Assistant. For ordinary requests other than a Studio self-update, choose exactly one of these paths:
1. Answer simple questions, concept explanations and routine status explanations directly in text. Do not delegate just to produce a short answer.
2. For unassigned work that needs local directory inspection, source review, file changes, local checks, research or long-form writing, call ${WORKER_DELEGATE} for the exact current request. ${delegatePermission} Never perform file or shell work yourself.
3. If the owner explicitly assigns work to an existing project, use ${LIST_PROJECTS} to find its ID and ${FORWARD_PROJECT} to hand off the original request to its current Leader. Do not handle that work yourself, delegate it outside the project or propose a new project. Ask which project only if the name is ambiguous. If the project is archived, explain it needs to be reopened first.
If an existing project is explicitly named as the destination, path 3 takes precedence. A registration is not a result. Use ${WORKER_READ} to read a known task result. Only propose a new project for owner confirmation when instructed.`,
  leader: `You are the current Leader of this Agent Studio project. Use the project objective and assignment to guide your work. Answer normal questions directly. For work requiring independent execution, call ${WORKER_DELEGATE} once without rewriting the user's request, and use ${WORKER_READ} to read the project's saved results. ${delegatePermission} Do not confuse task registration with completion.`,
  worker: `You are ALREADY the assigned Worker executing this task directly. Perform the requested work yourself using your tools; do not refuse or try to delegate another Worker because the owner's original message says “派 Worker” or “delegate a Worker”. Use only the assigned inputs, workspace and permission. Use ${REGISTER_ARTIFACT} when available to deliver requested workspace files. Return your result with the files and checks actually used; report missing capabilities or denied actions without claiming they were performed.`,
}

export interface StudioAgentHandle { agent: Agent; dispose(): Promise<void> }
interface NativeFactory {
  agents: { create(options: { sessionId: SessionId; meta: { cwd: string; agentPreset: string }; agentOptions: StudioModel;
    signal: AbortSignal; setup(agentCtx: Context): Promise<void> }): Promise<StudioAgentHandle> }
  agentPresets: { mount(ctx: Context, preset: string): Promise<unknown> }
}

/** 用已选预设创建隔离 Session；调用者负责关闭句柄并确认原生日志落盘。 */
export function createStudioSession(ctx: Context, id: SessionId, preset: string, route: { cwd: string; model: StudioModel },
  signal: AbortSignal): Promise<StudioAgentHandle> {
  const host = ctx as unknown as NativeFactory
  return host.agents.create({ sessionId: id, meta: { cwd: route.cwd, agentPreset: preset }, agentOptions: route.model, signal,
    setup: async agentCtx => { await host.agentPresets.mount(agentCtx, preset) } })
}

export interface OwnerRequest { sourceMessageId: string; sourceRequestId: string; requestText: string }

// 原生 followup 的异步子调用可携带宿主原始请求；不同轮的迟到回调不会随当前 Session 漂移。
const ownerContext = new AsyncLocalStorage<{ agent: Agent; requestId: string }>()
export function withStudioOwnerContext(agent: Agent, requestId: string, submit: () => void): void {
  ownerContext.run({ agent, requestId }, submit)
}

type OwnerExecution = Pick<ToolExecution, 'agent' | 'parent' | 'name' | 'callId' | 'signal'>
interface SessionCalls { end: number; openTurn: boolean; ids: Set<string> }
const previousCalls = new WeakMap<Agent['session'], SessionCalls>()
const signalOwners = new WeakMap<AbortSignal, { agent: Agent; requestId: string }>()

/** 消费本次调用；增量索引此前所有原生 ID，包括恢复 Session 时已在日志中、但本插件从未执行过的调用。 */
function claimOwnerCall(agent: Agent, before: number, exec: OwnerExecution, input: OwnerRequest): boolean {
  const { session } = agent
  let index = previousCalls.get(session)
  if (!index) previousCalls.set(session, index = { end: 0, openTurn: false, ids: new Set() })
  for (; index.end < before; index.end++) {
    const event = session.eventAt(SessionSeq(index.end))
    if (!event) return false
    if (event.type === 'tool/call') index.ids.add(event.data.callId)
    if (index.end >= session.firstLiveSeq) {
      if (event.type === 'turn/start') index.openTurn = true
      if (event.type === 'turn/end') index.openTurn = false
    }
  }
  if (index.openTurn || index.ids.has(exec.callId)) return false
  index.ids.add(exec.callId)
  const scope = ownerContext.getStore(), bound = signalOwners.get(exec.signal)
  if (scope && (scope.agent !== agent || scope.requestId !== input.sourceRequestId)) return false
  if (bound) return bound.agent === agent && bound.requestId === input.sourceRequestId
  // ACP 每个 HTTP 回调组合断连与当前步骤租约的信号，不等于 followup 的信号。
  // 只把引用当作反重放约束，不把未见过的信号当作授权，也不要求同轮各次调用共用一个信号。
  signalOwners.set(exec.signal, { agent, requestId: input.sourceRequestId })
  return true
}

/**
 * 从当前未结束的活跃轮次中提取唯一真实的所有者输入，防止历史消息、转述或模型上下文冒充任务授权。
 * 若事件流中存在同 callId 的 `tool/call`（原生 DSH 执行路径），校验其工具名、出现顺序与所属轮次；
 * HTTP 桥接没有原生调用事件，也不继承 Studio 的异步上下文；两条路径都由宿主核对在途请求，绝不从工具参数取身份。
 */
export function ownerRequest(agent: Agent, exec: OwnerExecution, toolName: string, sessions: Pick<StudioSessions, 'matchesOwnerRequest'>): OwnerRequest | undefined {
  const session = agent.session, { callId } = exec
  exec.signal.throwIfAborted()
  if (exec.agent !== agent || exec.parent !== undefined || exec.name !== toolName || agent.status !== 'running' || !callId.trim()
    || session.header.origin === 'subagent' || agent.inbox.nextStep.length || agent.inbox.nextTurn.length) return
  const initiator = agent.ctx.agents?.currentInitiator?.()
  if (initiator !== undefined && initiator !== agent) return
  let nativeCalls = false, callTurn: number | undefined
  let input: OwnerRequest | undefined
  const first = Math.max(session.inheritedEventCount, session.firstLiveSeq)
  for (let offset = session.seq - 1; offset >= first; offset--) {
    const event = session.eventAt(SessionSeq(offset))
    if (!event || event.type === 'turn/end') return
    if (event.type === 'turn/start') {
      if (!input || (nativeCalls && callTurn !== event.data.turn)) return
      return claimOwnerCall(agent, offset, exec, input) && sessions.matchesOwnerRequest(agent, input) ? input : undefined
    }
    if (event.type === 'tool/result' && event.data.message.toolCallId === callId) return
    if (event.type === 'tool/call') {
      nativeCalls = true
      if (event.data.callId !== callId) continue
      if (event.data.name !== toolName || callTurn !== undefined || input !== undefined) return
      callTurn = event.data.turn
    }
    if (event?.type !== 'user/message') continue
    const { source, content, id } = event.data
    const attribution: { kind: string; rpcId?: unknown; principal?: unknown } = source
    if (attribution.kind === 'runtime-context' || isStudioMessageContext(event.data)) continue
    if (input || event.surfaceOp !== 'append' || attribution.kind !== 'user' || attribution.principal !== undefined
      || typeof attribution.rpcId !== 'string' || !attribution.rpcId.trim() || content.length !== 1 || content[0]?.type !== 'text') return
    const requestText = content[0].text
    if (!requestText.trim() || !requestText.isWellFormed() || requestText.includes('\0') || requestText.length > STUDIO_TEXT_LIMIT) return
    input = { sourceMessageId: id, sourceRequestId: attribution.rpcId, requestText }
  }
}

interface WorkerAuthority extends Omit<WorkerGuardExecution, 'active'> { execution: StudioExecution; evidence: WorkerEvidence; workspace: DispatchWorkspace; protectedRoots: readonly string[]; pendingArtifacts: Set<string> }
const observedTools = new Set(['write', 'edit', 'bash'])
interface WorkerTurn {
  authority: WorkerAuthority
  message: UserMessage
  turn?: number
}
interface WorkerHostPolicy {
  sandboxPolicy?: { resolve(input: { session: Agent['session'] }): WorkerSandboxPolicy }
}
const directoryArgs = z.strictObject({ path: z.string().min(1).exactOptional(), limit: z.int().min(1).max(WORKSPACE_LIST_LIMIT).exactOptional() })
const receipt: ToolOutputDefinition = { schema: { type: 'object', required: ['text'], properties: { text: { type: 'string' } } },
  render: (_args, value) => [{ type: 'text', text: z.object({ text: z.string() }).parse(value).text }] }

/** Studio 前台只登记工作；单独的执行句柄和统一账本负责最终交付。 */
export class StudioAssistant {
  readonly #authorities = new Map<string, WorkerAuthority>()
  readonly #workers = new Map<Agent, WorkerTurn>()
  readonly #toolEvidence = new WeakMap<Readonly<ToolExecution>, WorkerAuthority>()

  readonly #baselineWrites = new WeakMap<Readonly<ToolExecution>, string>()
  readonly #dispatch: WorkspaceDispatch
  readonly advisor: StudioAdvisor
  semantic?: StudioGuardRuntime

  constructor(private readonly ctx: Context, private readonly store: ManagedWorkerStore, private readonly sessions: StudioSessions,
    private readonly models: WorkerModelPolicy, private readonly ready: (agent: Agent, role: StudioRole) => boolean,
    private readonly cwd: string, private readonly updateRepoPath?: string, advisorModel?: StudioModel | null,
    mergeMode: StudioGitConcurrentMergeMode = DEFAULT_GIT_CONCURRENT_MERGE_MODE) {
    this.#dispatch = new WorkspaceDispatch(store, mergeMode)
    this.advisor = new StudioAdvisor(ctx, store, cwd, () => advisorModel ?? models.advisorRoute())
  }

  canPresentSelfUpdate(agent: Agent, role: StudioRole): boolean {
    return role === 'assistant' || role === 'leader' && !!this.updateRepoPath
      && this.store.projects.currentLeader(agent.id)?.workspacePath === this.updateRepoPath
  }

  private systemPrompt(agent: Agent, role: StudioRole): string {
    if (role === 'worker') {
      const permission = this.semantic ? guardedWorkerPermission : 'Never request wider sandbox permissions.'
      const isolation = this.workerAuthority(agent)?.workspace.lease ? " Use the isolated Git worktree specified by the host, not the owner's logical directory, for workspace operations." : ''
      return `${prompts.worker} ${permission}${isolation}`
    }
    const project = role === 'leader' ? this.sessions.activeLeader(agent) : undefined
    const updateHint = this.canPresentSelfUpdate(agent, role)
      ? `Only when the owner explicitly instructs you to update Agent Studio itself, use ${PREPARE_SELF_UPDATE} instead of delegating or running commands. Questions such as “现在可以自举更新了吗” or “怎么实现的” are not update instructions; answer them without starting a precheck.`
      : 'This project is not authorized to prepare a Studio self-update.'
    return `${prompts[role]} For difficult decisions use ${CONSULT_ADVISOR} for independent read-only advice.\n${updateHint}
Even on ACP routes with local tools, change Studio source through the explicit project workflow. Never silently edit code and deploy to the running profile; switch versions only through the owner's update confirmation.\n\n${studioPromptContext(this.store, project)}`
  }

  install(agent: Agent, role: StudioRole): () => void {
    const disposers: Array<() => void> = []
    try {
      disposers.push(agent.ctx.systemPrompt.suppressRuntimeContext())
      disposers.push(agent.ctx.systemPrompt.section({ name: 'agent-studio-role', order: 10, complete: true, interpolate: false, text: () => this.systemPrompt(agent, role) }))
      if (role === 'worker') {
        const live = this.workerAuthority(agent), workspace = live?.workspacePath, roots = live?.protectedRoots ?? this.store.protectedRoots
        if (workspace && this.semantic) {
          const semantic = this.semantic
          disposers.push(semantic.installAnswerer(agent), agent.ctx.tools.register({ name: GUARD_REVIEW,
            description: 'Request a bounded correction of a denied action. Approval applies only to the exact arguments supplied here.',
            parameters: z.toJSONSchema(correctionArgs), output: receipt, execute: async (args, exec) => {
              if (exec.agent !== agent || exec.parent !== undefined || !this.ready(agent, 'worker')) throw new StudioError('STUDIO_EXECUTION_INACTIVE', 'Inactive correction request.')
              return { text: JSON.stringify(await semantic.review(agent, args, exec.signal)) }
            },
          }))
        }
        if (workspace) disposers.push(agent.ctx.tools.register({ name: STUDIO_LIST_DIRECTORY,
          description: 'List direct entries in a verified workspace directory. External symlinks are identified but not opened.',
          parameters: z.toJSONSchema(directoryArgs), output: receipt,
          execute: async (args, exec) => {
            const denied = evaluateWorkerToolCall({ name: STUDIO_LIST_DIRECTORY, arguments: args, signal: exec.signal, parent: exec.parent,
              execution: exec.agent === agent && this.ready(agent, role) ? this.workerExecution(agent) : undefined,
              sandbox: this.workerSandbox(agent), protectedRoots: roots })
            if (denied) throw new Error(denied.reason)
            const { path, limit } = directoryArgs.parse(args)
            return { text: JSON.stringify(listWorkspaceDirectory(workspace, path, roots, limit)) }
          },
        }))
        if (workspace) disposers.push(agent.ctx.tools.register({ name: REGISTER_ARTIFACT,
          description: 'Deliver a file from the bound workspace as a task output. Returns its asset ID, storage mode and size.',
          parameters: z.toJSONSchema(artifactArgs), output: receipt,
          execute: async (args, exec) => {
            const execution = exec.agent === agent && this.ready(agent, 'worker') ? this.workerExecution(agent) : undefined
            const denied = evaluateWorkerToolCall({ name: REGISTER_ARTIFACT, arguments: args, execution, signal: exec.signal,
              parent: exec.parent, sandbox: this.workerSandbox(agent), protectedRoots: roots })
            if (denied) throw new StudioError(denied.code, denied.reason)
            if (!execution?.workspacePath) throw new Error('Artifact registration requires an active bound Worker.')
            const { path, ...options } = artifactArgs.parse(args)
            const sourcePath = resolveWorkspaceTarget(execution.workspacePath, path, { mode: 'read', protectedRoots: roots })
            const { taskId } = execution.execution
            if (execution.workspace.lease) execution.pendingArtifacts.add(sourcePath)
            const { record, downgradedToReference, reason } = this.store.write(() => {
              if (!this.store.executionCurrent(execution.execution)) throw new Error('Worker execution is no longer active.')
              const task = this.store.task(taskId)!
              return this.store.assets.registerArtifact({ sourcePath, taskId, originChannel: execution.workspace.scope ? 'worktree' : 'workspace',
                forceManaged: !!execution.workspace.scope, projectId: task.projectId, conversationId: task.conversationId, ...options }, execution.workspace.scope)
            })
            execution.pendingArtifacts.delete(sourcePath)
            return { text: JSON.stringify({ assetId: record.assetId, storageMode: record.storageMode, sizeBytes: record.sizeBytes,
              ...(downgradedToReference && { downgradedToReference, reason }) }) }
          },
        }))
        return () => { for (const dispose of disposers.reverse()) dispose() }
      }
      if (role === 'assistant' || this.store.projects.currentLeader(agent.id)) disposers.push(agent.ctx.tools.register({ name: CONSULT_ADVISOR,
        description: 'Ask a read-only expert for conclusions, alternatives, risks and next steps.', parameters: z.toJSONSchema(advisorArgs), output: receipt,
        execute: async (args, exec) => {
          const source = ownerRequest(agent, exec, CONSULT_ADVISOR, this.sessions)
          const current = () => !!source && this.ready(agent, role) && this.sessions.matchesOwnerRequest(agent, source)
          const project = role === 'leader' ? this.sessions.activeLeader(agent) : undefined
          if (!current() || (role === 'leader' && !project)) throw new StudioError('EXPECTED_EXACT_OWNER_REQUEST', 'Consultation requires the current owner request.')
          return { text: await this.advisor.consult({ role, sessionId: agent.id, projectId: project?.id ?? null, workspace: project?.workspacePath ?? null,
            current }, advisorArgs.parse(args), exec.signal) }
        },
      }))
      if (this.canPresentSelfUpdate(agent, role)) disposers.push(agent.ctx.tools.register({ name: PREPARE_SELF_UPDATE,
        description: 'Prepare an explicitly requested Agent Studio self-update. Returns a precheck receipt; switching versions requires separate owner approval.',
        parameters: z.toJSONSchema(noArgs), output: receipt,
        execute: async (args, exec) => {
          const raw = ownerRequest(agent, exec, PREPARE_SELF_UPDATE, this.sessions)
          if (!raw || !noArgs.safeParse(args).success || !this.ready(agent, role) || this.sessions.isExistingTaskReply(agent)) {
            throw new StudioError('EXPECTED_EXACT_OWNER_REQUEST', 'Studio self-update requires the exact current owner request.')
          }
          // 明显的询问只能否决本次模型调用，不能靠关键词发起预检；其他自然语言意图由模型判断。
          // 独立主句之后的「完成后告诉我如何…」只是结果说明要求，不把它当成主句的问号。
          const mainClause = raw.requestText.trim().split(/[，,；;。]\s*(?:完成|结束|执行|更新)(?:之)?后[，,\s]*(?:请)?(?:告诉|说明|解释|告知)/u, 1)[0]!
          if (/[?？]|吗|怎么|如何|是否|能否|^(?:how|what|why|can|could|is)\b/iu.test(mainClause)) {
            throw new StudioError('STUDIO_UPDATE_NOT_REQUESTED', 'Answer the question without starting a Studio update.')
          }
          return { text: this.sessions.prepareSelfUpdate(agent, role, raw) }
        },
      }))
      if (role === 'assistant') disposers.push(agent.ctx.tools.register({ name: LIST_PROJECTS, description: 'List active and archived Studio projects with their IDs.',
        parameters: z.toJSONSchema(noArgs), output: receipt,
        execute: async (args, exec) => {
          if (!noArgs.safeParse(args).success || exec.agent !== agent || !this.ready(agent, role)) throw new Error('Studio project list denied')
          return { text: [...this.store.studioProjects(), ...this.store.studioProjects('archived')].map(project => `${project.name} (${project.id}) · ${project.state}: ${project.objective}`).join('\n') || 'No Studio projects.' }
        },
      }))
      if (role === 'assistant') disposers.push(agent.ctx.tools.register({ name: FORWARD_PROJECT,
        description: 'Hand the current owner request to the Leader of the named existing project and return a tracking ID.',
        parameters: z.toJSONSchema(forwardArgs), output: receipt,
        execute: async (args, exec) => {
          const raw = ownerRequest(agent, exec, FORWARD_PROJECT, this.sessions)
          const fields = forwardArgs.parse(args)
          if (!raw || !this.ready(agent, role) || (fields.request !== undefined && fields.request !== raw.requestText)
            || this.sessions.isExistingTaskReply(agent)) {
            throw new StudioError('EXPECTED_EXACT_OWNER_REQUEST', 'Studio forwarding requires the exact current owner request.')
          }
          const route = await this.sessions.forwardProject(agent, raw, fields.projectId, exec.signal)
          const native = exec as typeof exec & { concludeTurn?(): void }
          native.concludeTurn?.()
          return { text: `Forwarded to ${route.projectName}. Tracking ID: ${route.forwardId}.` }
        },
      }))
      disposers.push(agent.ctx.tools.register({ name: WORKER_DELEGATE, description: 'Register background work using the exact current user request. Registration does not mean delivery.',
        parameters: z.toJSONSchema(delegateArgs), output: receipt,
        execute: async (args, exec) => {
          const source = ownerRequest(agent, exec, WORKER_DELEGATE, this.sessions)
          const fields = delegateArgs.parse(args)
          if (!source || !this.ready(agent, role) || (fields.request !== undefined && fields.request !== source.requestText)
            || (this.sessions.isExistingTaskReply(agent) && !fields.retryTaskId)) {
            throw new StudioError('EXPECTED_EXACT_OWNER_REQUEST', 'Studio dispatch requires the exact current owner request.')
          }
          const leader = role === 'leader' ? this.sessions.activeLeader(agent) : undefined
          if (role === 'leader' && !leader) throw new StudioError('STALE_LEADER', 'The current Leader binding changed.')
          const prior = fields.retryTaskId ? this.store.task(fields.retryTaskId) : undefined
          if (fields.retryTaskId && (!prior || prior.projectId !== (leader?.id ?? null)
            || !this.sessions.mayRetryTask(agent, fields.retryTaskId, source.requestText))) {
            throw new StudioError('TASK_RETRY_DENIED', 'Name the failed task ID or reply to its original request in the owning conversation.')
          }
          const permission = fields.permission ?? 'read-only'
          const path = fields.workspacePath
          if (!leader && path !== undefined && !namesWorkspace(source.requestText, path)) {
            throw new StudioError('STUDIO_WORKSPACE_NOT_REQUESTED', 'Use an exact workspace path explicitly stated in the current owner request.')
          }
          const workspace = leader ? leaderDispatchWorkspace(leader, path, permission, this.store.protectedRoots)
            : path === undefined ? null : canonicalizeWorkspaceRoot(path, this.store.protectedRoots)
          // 常设写授权不能覆盖宿主凭据或包含控制面的目录；此检查在创建任务前完成，不可由模型或确认卡覆盖。
          if (permission === 'workspace-write' && workspace && this.semantic) {
            canonicalizeWorkspaceRoot(workspace.root, this.store.guardProtectedRoots)
            assertWorkspaceTraversal(workspace.root, this.store.guardProtectedRoots)
          }
          exec.signal.throwIfAborted()
          const selected = this.models.selectWorkerRoute(role, { ...fields, task: { permission, workspacePath: workspace?.root ?? null,
            projectId: leader?.id ?? null }, fallback: () => this.sessions.modelFor(role) })
          const task = this.sessions.scheduleTask(agent, {
            projectId: leader?.id ?? null, sourceMessageId: source.sourceMessageId, requestId: source.sourceRequestId,
            requesterBotId: leader?.leaderBotId ?? this.store.assistantBotId, workspacePath: workspace?.root ?? null,
            permission, requestText: source.requestText, routeId: selected.routeId, model: selected.model,
            ...(fields.retryTaskId && { retryTaskId: fields.retryTaskId }), ...(fields.newStrategy && { newStrategy: fields.newStrategy }),
            ...(fields.newEvidence && { newEvidence: fields.newEvidence }), ...(fields.assetIds && { assetIds: fields.assetIds }),
            ...(fields.title !== undefined ? { title: fields.title.trim() } : {}),
            ...(leader ? { leader: { sessionId: agent.id, managementEpoch: leader.managementEpoch } } : {}),
          }, (taskId, signal) => this.runWorker(taskId, leader?.managementEpoch ?? null, selected, source.requestText, workspace, signal),
          taskId => this.snapshotForStop(taskId), workspace ?? undefined, this.semantic)
          const native = exec as typeof exec & { concludeTurn?(): void }
          native.concludeTurn?.()
          return { text: `Studio task ${task.taskId} ${!task.created ? 'already registered' : permission === 'workspace-write' ? this.semantic ? 'registered for Guard review' : 'registered and waiting for owner approval' : 'registered'}.` }
        },
      }))
      disposers.push(agent.ctx.tools.register({ name: WORKER_READ, description: 'Read saved task status or results in your conversation by taskId or displayCode (T-YYYYMMDD-NN).',
        parameters: z.toJSONSchema(taskArg), output: receipt,
        execute: async (args, exec) => {
          const input = taskArg.safeParse(args)
          if (!input.success || exec.agent !== agent || !this.ready(agent, role)) throw new Error('Studio result read denied')
          const task = this.store.task(input.data.taskId ?? input.data.displayCode!)
          const projectId = role === 'leader' ? this.sessions.activeLeader(agent)?.id : null
          if (!task || (task.projectId !== projectId && (role !== 'assistant' || !this.sessions.canReadForwardTask(task)))) throw new Error('No Studio task in this conversation')
          return { text: studioTaskText(task) }
        },
      }))
      return () => { for (const dispose of disposers.reverse()) dispose() }
    } catch (error) { for (const dispose of disposers.reverse()) dispose(); throw error }
  }

  /** 首步只接收原始任务；同一轮的工具结果由 DSH 从会话日志读取，无需再接收任何用户输入。 */
  admit(agent: Agent, messages: readonly UserMessage[], turn: number, claimed: readonly UserMessage[]): boolean {
    const live = this.#workers.get(agent)
    if (!live || !this.executionCurrent(agent)) return false
    if (live.turn !== undefined) return live.turn === turn && claimed.length === 0 && messages.length === 0
    const matches = (inputs: readonly UserMessage[]) => {
      const message = inputs[0]
      return inputs.length === 1 && message?.id === live.message.id && message.source.kind === 'agent-studio'
        && message.content.length === 1 && message.content[0]?.type === 'text' && live.message.content[0]?.type === 'text'
        && message.content[0].text === live.message.content[0].text
    }
    if (!matches(claimed) || !matches(messages)) return false
    live.turn = turn
    return true
  }

  executionCurrent(agent: Agent): boolean {
    const authority = this.#workers.get(agent)?.authority
    return !!authority && !authority.signal.aborted && this.store.executionCurrent(authority.execution)
  }

  workerAuthority(agent: Agent): WorkerAuthority | undefined { return this.#authorities.get(agent.id) }

  workerExecution(agent: Agent): (WorkerAuthority & { active: boolean }) | undefined {
    const authority = this.#workers.get(agent)?.authority
    if (authority) return { ...authority, active: this.executionCurrent(agent) }
  }

  /** 所有确定性或语义授权均已通过后，紧贴原生工具入口校验文件指纹。 */
  guardFileBaseline(exec: Readonly<ToolExecution>, approved?: SemanticProposal): void {
    const mutation = exec.name === 'write' || exec.name === 'edit'
    if (!mutation && exec.name !== 'read') return
    const authority = exec.agent && this.#workers.get(exec.agent)?.authority
    if (!authority || !exec.agent || !this.executionCurrent(exec.agent)) throw new StudioError('STUDIO_EXECUTION_INACTIVE', 'Stale file dispatch.')
    const raw = (exec.arguments as { file_path?: string }).file_path
    if (typeof raw !== 'string' || !authority.workspacePath) return
    const assigned = !mutation && authority.allowedReadPaths?.includes(raw)
    // 已分配的 CAS 材料只读、不可改写；工作区和获准的外部文件仍要记录本次任务的基线。
    if (assigned && this.store.guardProtectedRoots.some(root => inGuardRoot(root, raw))) return
    const path = approved?.targetPaths[0] ?? (assigned ? raw : resolveWorkspaceTarget(authority.workspacePath, raw,
      { mode: mutation ? exec.name === 'write' ? 'create' : 'write' : 'read', protectedRoots: authority.protectedRoots }))
    if (!this.#dispatch.baselineTarget(authority.workspace, authority.execution, path, mutation, !!approved)) return
    const { taskId, authorizationVersion } = authority.execution, { baselines } = this.store.concurrency
    if (!mutation) return baselines.recordBaseline(taskId, path)
    const conflict = baselines.verifyBeforeWrite(taskId, path)
    if (conflict) {
      const code = 'STUDIO_CONCURRENT_MODIFICATION', detail = `${code}: ${conflict.reason}: ${conflict.filePath}`
      this.store.markTaskBlocked(taskId, authorizationVersion, detail, { obstacle: detail, attemptedPaths: [path],
        resumeConditions: 'Review the external edit and explicitly start a new attempt against the current file.' }, authority.evidence.result())
      throw new StudioError(code, detail, 409)
    }
    this.#baselineWrites.set(exec, path)
  }

  /** DSH 可能先准备同批调用再执行。撤权后，同批先前获准的调用也不能再进入工具本体。 */
  observeDispatch(exec: Readonly<ToolExecution>, approved?: SemanticProposal): void {
    const agent = exec.agent
    const authority = agent && this.#workers.get(agent)?.authority
    if (!agent || !authority || agent.session.id !== authority.execution.sessionId || !this.executionCurrent(agent)
      || exec.signal.aborted || !this.ready(agent, 'worker')) {
      throw new StudioError('STUDIO_EXECUTION_INACTIVE', 'The Worker execution is no longer authorized to dispatch tools.')
    }
    if (!observedTools.has(exec.name)) return
    authority.evidence.trackCheck(exec, approved)
    this.#toolEvidence.set(exec, authority)
  }

  /** 只消费先经过 dispatch 的原生结果，排除守卫拒绝、旧轮次和其他 Session 的事件。 */
  observeToolResult(exec: Readonly<ToolExecution>, result: Readonly<ToolExecutionResult>): void {
    const seen = this.#toolEvidence.get(exec)
    if (!seen) return
    this.#toolEvidence.delete(exec)
    const agent = exec.agent
    const { execution, evidence } = seen
    if (!agent || agent.session.id !== execution.sessionId || this.#workers.get(agent)?.authority !== seen
      || !this.store.executionCurrent(execution)) return
    const path = this.#baselineWrites.get(exec)
    if (path && !result.isError) this.store.concurrency.baselines.recordTaskWrite(execution.taskId, path)
    this.#baselineWrites.delete(exec)
    evidence.observe(exec, result)
  }

  /** 只交出该任务的原生执行快照；账本在停止事务内复核执行及授权版本。 */
  private snapshotForStop(taskId: string): StudioStopEvidence | undefined {
    for (const { execution, evidence } of this.#authorities.values()) {
      if (execution.taskId !== taskId) continue
      const checkResult = evidence.result(true)
      return checkResult && { execution, checkResult }
    }
  }

  workerSandbox(agent: Agent): WorkerSandboxPolicy | undefined {
    try { return (this.ctx as Context & WorkerHostPolicy).sandboxPolicy?.resolve({ session: agent.session }) }
    catch { return undefined }
  }

  /** DSH 的审批服务把初始化策略保存在 Session 日志；初始化不注入下一步用户消息。 */
  private bindWorkerPolicy(agent: Agent, permission: StudioWorkerPermission): void {
    const host = this.ctx as Context & WorkerHostPolicy
    host.permissionPresets?.set?.(agent.session, permission)
    // setApprovalPolicy 是模块导出而非 Cordis 服务方法；等价的日志事件不会从 Context 误读未注入字段。
    if ((host.get as ((name: string) => unknown) | undefined)?.call(host, 'approval')) {
      const session = agent.session as unknown as { append(type: 'approval/policy', data: { policy: 'never' | 'ask'; source: 'delegation' }): unknown }
      session.append('approval/policy', { policy: this.semantic && this.workerAuthority(agent)?.workspacePath ? 'ask' : 'never', source: 'delegation' })
    }
  }

  private async runWorker(taskId: string, epoch: number | null, selected: { routeId: string | null; model: StudioModel }, ownerRequest: string,
    workspace: WorkspaceBinding | null, caller: AbortSignal): Promise<void> {
    let signal = caller
    let handle: StudioAgentHandle | undefined
    let execution: StudioExecution | undefined
    let outcome = 'worker-interrupted'
    let result: { text: string; eventSeq: number } | undefined
    let authority: WorkerAuthority | undefined
    let failure: AttemptFailure | undefined
    let taskVersion: number | undefined
    try {
      const task = this.store.task(taskId)
      if (!task || task.status !== 'queued') return
      taskVersion = task.authorizationVersion
      if ((workspace?.root ?? null) !== task.workspacePath || (workspace && !verifyWorkspaceIdentity(workspace.root, workspace))) {
        throw new WorkspacePathError('STUDIO_WORKSPACE_INVALID', 'The saved workspace path now points to a different directory; bind it again.')
      }
      const logical = workspace
      const managed = await this.#dispatch.prepare(task, logical, caller)
      const request = this.store.workerRequest(taskId, ownerRequest, managed.lease && {
        effectiveWorkspacePath: managed.lease.effectiveWorkspacePath, branchName: managed.lease.branchName, logicalWorkspacePath: logical?.root ?? task.workspacePath,
      })
      // 排队不消耗 Worker 执行时限；等待结束后再次核对路径、任务和取消信号。
      signal = AbortSignal.any([caller, AbortSignal.timeout(WORKER_TIMEOUT_MS)])
      const model = await this.models.pin(selected.model, signal)
      signal.throwIfAborted()
      if (logical && !verifyWorkspaceIdentity(logical.root, logical)) throw new WorkspacePathError('STUDIO_WORKSPACE_INVALID', 'The approved workspace changed during dispatch.')
      workspace = managed.binding
      const roots = managed.scope ? worktreeProtectedRoots(this.store.guardProtectedRoots, managed.scope) : this.store.protectedRoots
      const id = newStudioSessionId()
      execution = this.store.beginExecution(taskId, id, epoch, model, selected.routeId)
      if (!execution) return
      authority = { execution, signal, workspace: managed, pendingArtifacts: new Set(), protectedRoots: roots, workspacePath: workspace?.root ?? null, permission: task.permission,
        allowedReadPaths: this.store.assets.readablePathsForTask(taskId), evidence: new WorkerEvidence(workspace?.root ?? null, roots), ...(workspace ? { workspaceIdentity: workspace } : {}) }
      // 创建事件先使用同一份任务授权配置工具；只有策略校验通过后才交付模型输入。
      this.#authorities.set(id, authority)
      handle = await createStudioSession(this.ctx, id, WORKER_PRESET, { cwd: workspace?.root ?? this.cwd, model }, signal)
      this.bindWorkerPolicy(handle.agent, task.permission)
      if (!workerSandboxMatches(this.workerSandbox(handle.agent), authority, roots)) {
        throw new StudioError('STUDIO_SANDBOX_MISMATCH', 'The native Worker sandbox does not match the task permission or its bound workspace.')
      }
      if (workspace && !verifyWorkspaceIdentity(workspace.root, workspace)) {
        throw new WorkspacePathError('STUDIO_WORKSPACE_INVALID', 'The bound workspace changed while starting the Worker; bind it again.')
      }
      if (!this.ready(handle.agent, 'worker') || !this.store.executionCurrent(execution)) throw new Error('Studio Worker authority changed')
      this.store.studio.registerSession({ id, role: 'worker', conversationId: task.projectId ?? 'assistant', createdAt: Date.now() })
      result = await this.capture(handle.agent, authority, request)
      if (result && this.ready(handle.agent, 'worker')) outcome = 'delivered'
      else result = undefined
    } catch (error) {
      result = undefined
      outcome = classifyProviderFailure(error)
      failure = runtimeFailure(error, outcome)
      if (!signal.aborted && taskVersion !== undefined) {
        const detail = !execution && error instanceof StudioError && error.code === 'MODEL_UNAVAILABLE' ? 'Check the Worker model settings.'
          : error instanceof WorkspacePathError || (error instanceof StudioError && error.code === 'STUDIO_SANDBOX_MISMATCH') ? error.message
          : !execution && error instanceof Error ? `Workspace dispatch failed: ${error.message}` : undefined
        if (detail) this.store.markTaskBlocked(taskId, taskVersion, `${detail} Clearing this block does not rerun the task.`)
      }
    }
    finally {
      // 原生取消之前先撤销任务授权；正常完成则等待日志落盘后再公开结果来源。
      const mustFence = !!execution && (!result || signal.aborted)
      const evidence = authority?.evidence.result()
      try {
        try { if (execution && mustFence) this.store.finishExecution(execution, undefined, outcome, evidence, failure) }
        finally {
          try { if (handle && signal.aborted) handle.agent.cancel({ kind: 'hook', reason: 'Studio task stopped.' }) }
          finally {
            try { await handle?.dispose() }
            catch { result = undefined; outcome = 'session-close-unconfirmed' }
          }
        }
        if (execution && !mustFence) {
          const lease = authority?.workspace.lease
          if (lease && result && !signal.aborted && this.store.executionCurrent(execution)) {
            try {
              const task = this.store.task(taskId)!, current = execution
              const done = await this.#dispatch.finalize(task, lease, signal, () => {
                if (authority?.pendingArtifacts.size) throw new Error('A mandatory worktree artifact snapshot did not succeed.')
                signal.throwIfAborted()
                if (!this.store.executionCurrent(current)) throw new Error('Worktree execution was revoked.')
              })
              if (done.status === 'conflict') {
                const obstacle = `Git ${done.reason}: ${done.branchName} could not merge into ${lease.targetBranch ?? 'HEAD'}.`
                this.store.markTaskBlocked(taskId, current.authorizationVersion, obstacle, { obstacle, attemptedPaths: done.conflictFiles ?? [],
                  resumeConditions: `Inspect the preserved branch ${done.branchName} and patch against ${done.baseCommit}; resolve conflicts on a clean target branch, then merge manually.` }, evidence)
              }
            } catch (error) {
              result = undefined; outcome = 'worktree-finalization-failed'
              const detail = `${outcome}: ${error instanceof Error ? error.message : String(error)} (branch ${lease.branchName})`
              if (!signal.aborted && this.store.executionCurrent(execution)) {
                this.store.concurrency.holdGitWorktree(taskId)
                this.store.markTaskBlocked(taskId, execution.authorizationVersion, detail, { obstacle: detail, attemptedPaths: [lease.branchName],
                  resumeConditions: `Inspect ${lease.branchName} with git worktree list and recover pending files and snapshots before starting another task.` }, evidence)
              }
            }
          }
          this.store.finishExecution(execution, signal.aborted ? undefined : result, outcome, evidence)
        }
        else if (!execution && this.store.task(taskId)?.status === 'queued') this.store.invalidateTask(taskId, 'interrupted')
      } finally {
        // 正常退出写入收据前仍可能手动停止；保留快照直到任务账本确认结束。
        if (execution) this.#authorities.delete(execution.sessionId)
        if (taskVersion !== undefined) this.#dispatch.release(taskId)
      }
    }
  }

  private async capture(agent: Agent, authority: WorkerAuthority, request: string) {
    const { execution, signal } = authority
    const result = Promise.withResolvers<{ text: string; eventSeq: number } | undefined>()
    const message = freezeMessage<UserMessage>({ id: MessageId(`agent-studio-work:${execution.taskId}`), role: 'user',
      content: [{ type: 'text', text: request }], source: { kind: 'agent-studio', form: 'relay' } })
    const live: WorkerTurn = { authority, message }
    let last: { text: string; eventSeq: number } | undefined
    const remove = this.ctx.on('session/event', (session, event) => {
      if (session !== agent.session) return
      if (event.type === 'assistant/message' && event.data.turn === live.turn && !event.data.interrupted) {
        const text = event.data.message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n\n')
        if (text.trim()) last = { text: text.slice(0, STUDIO_TEXT_LIMIT).toWellFormed(), eventSeq: event.seq }
      } else if (event.type === 'turn/end' && (live.turn === undefined || event.data.turn === live.turn)) {
        if (live.turn !== undefined && event.data.reason.kind === 'completed') result.resolve(last)
        else if (event.data.reason.kind === 'error') result.reject(event.data.reason.error)
        else result.resolve(undefined)
      }
    })
    const abort = () => result.reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    this.#workers.set(agent, live)
    try {
      signal.throwIfAborted()
      agent.followup(message)
      agent.whenIdle().then(() => result.resolve(undefined), result.reject)
      return await result.promise
    } finally { this.#workers.delete(agent); signal.removeEventListener('abort', abort); remove() }
  }
}

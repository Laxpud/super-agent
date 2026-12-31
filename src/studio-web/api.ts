/** 浏览器只调用同源 Studio API；会话身份由宿主 Cookie 验证。 */
import { STUDIO_API, STUDIO_HEADER, STUDIO_HEALTH, STUDIO_SELF_UPDATE_FAILURE_CODES, STUDIO_SELF_UPDATE_LOG_REFS, STUDIO_SELF_UPDATE_PHASES,
  STUDIO_TASK_STATUSES, type StudioAssetGcResult, type StudioAssetStorageStats, type StudioAssetSummary, type StudioGitMergeMode, type StudioGuardAuditSummary, type StudioHealthStatus,
  type StudioInput, type StudioOp, type StudioRecordRole, type StudioResult, type StudioSend } from '../studio/protocol.ts'
import { capabilities, costs, speeds, routeRoles, taskProfiles } from '../studio/settings-protocol.ts'
import type { en, T } from './locales.ts'

declare const __AGENT_STUDIO_BUILD_ID__: string | undefined
export const STUDIO_WEB_BUILD_ID = typeof __AGENT_STUDIO_BUILD_ID__ === 'string' ? __AGENT_STUDIO_BUILD_ID__ : 'development'
export type StudioCall = <K extends StudioOp>(op: K, input: StudioInput<K>, signal?: AbortSignal) => Promise<StudioResult<K>>

type Failure = 'network' | 'timeout' | 'badResponse' | 'requestFailed' | 'unavailable'

/** 保留请求失败的类别、HTTP 状态和已知业务原因，供界面给出对应反馈；未收到响应时状态是 0。 */
export class StudioApiError extends Error {
  constructor(readonly kind: Failure, readonly status: number, readonly detail?: string, readonly code?: string) {
    super(detail ?? kind)
  }
}

const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const text = (value: unknown) => typeof value === 'string'
const boolean = (value: unknown) => typeof value === 'boolean'
const nullableText = (value: unknown) => value === null || text(value)
const whole = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const choice = (value: unknown, allowed: readonly string[]) => typeof value === 'string' && allowed.includes(value)
const optional = (value: unknown, check: (value: unknown) => boolean) => value === undefined || check(value)
const items = (value: unknown, check: (value: unknown) => boolean) => Array.isArray(value) && value.every(check)
const positiveWhole = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0
const page = (value: Record<string, unknown>, check: (value: unknown) => boolean) => items(value.items, check) && optional(value.next, positiveWhole)
const source = (value: unknown) => object(value) && text(value.sessionId) && whole(value.eventSeq)
const model = (value: unknown) => object(value) && text(value.provider) && text(value.model) && optional(value.reasoningEffort, text)
const nullableModel = (value: unknown) => value === null || model(value)
const settings = (value: unknown) => object(value) && whole(value.revision) && optional(value.scope, revision)
  && nullableModel(value.assistant) && nullableModel(value.leader)
const feishuState = (value: unknown) => choice(value, ['disabled', 'connecting', 'online', 'offline', 'identity-mismatch', 'credential-missing'])
const binding = (value: unknown) => object(value) && [value.appId, value.botOpenId, value.ownerOpenId, value.chatId].every(text)
const feishu = (value: unknown) => object(value) && (value.mode === 'disabled' ? value.binding === undefined
  : value.mode === 'conversation' && binding(value.binding))
export const isGitMergeMode = (value: unknown): value is StudioGitMergeMode => value === 'auto-merge' || value === 'keep-branch'
const permission = (value: unknown) => choice(value, ['read-only', 'workspace-write'])
const revision = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value)
const buildIdentity = (value: unknown) => object(value) && text(value.version) && text(value.buildId)
  && (value.artifactFingerprint === '' || revision(value.artifactFingerprint))
const updatePhase = (value: unknown) => choice(value, STUDIO_SELF_UPDATE_PHASES)
const updateRecord = (value: unknown) => object(value) && typeof value.updateId === 'string'
  && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(value.updateId) && choice(value.kind, ['update', 'rollback'])
  && updatePhase(value.phase) && whole(value.createdAt) && whole(value.updatedAt) && choice(value.logRef, STUDIO_SELF_UPDATE_LOG_REFS)
  && !Object.hasOwn(value, 'logPath') && optional(value.failureCode, code => choice(code, STUDIO_SELF_UPDATE_FAILURE_CODES))
  && text(value.baselineBuildId) && text(value.candidateBuildId) && revision(value.baselineFingerprint)
  && optional(value.candidateFingerprint, revision) && optional(value.expiresAt, whole) && optional(value.failedPhase, updatePhase)
  && optional(value.projectEpoch, positiveWhole)
  && [value.projectId, value.rollbackOf, value.pendingId, value.sourceHead].every(field => optional(field, text))
  && optional(value.sourceFingerprint, revision) && optional(value.exitCode, code => code === null || Number.isSafeInteger(code))
const health = (value: unknown): value is StudioHealthStatus => object(value) && buildIdentity(value)
  && boolean(value.ok) && boolean(value.ready) && choice(value.phase, ['ready', 'draining', 'starting']) && positiveWhole(value.pid)
  && object(value.sqlite) && whole(value.sqlite.version) && boolean(value.sqlite.ok) && feishuState(value.feishu) && boolean(value.configOk)
const route = (value: unknown) => object(value) && text(value.id) && model(value)
  && optional(value.capabilityTier, v => choice(v, capabilities)) && optional(value.costTier, v => choice(v, costs))
  && optional(value.speedTier, v => choice(v, speeds)) && optional(value.allowedRoles, v => items(v, role => choice(role, routeRoles)))
  && optional(value.taskProfiles, v => items(v, profile => choice(profile, taskProfiles)))
const defaults = (value: unknown) => object(value) && optional(value.assistant, text) && optional(value.leader, text) && taskProfiles.every(key => optional(value[key], text))
const configuration = (value: unknown) => object(value) && text(value.stateDir) && text(value.studioCwd) && feishu(value.feishu)
  && optional(value.advisorModel, nullableModel) && optional(value.guardModel, nullableModel)
  && optional(value.guardMode, v => choice(v, ['off', 'semantic'])) && optional(value.guardMaxReviews, v => whole(v) && Number(v) <= 3)
  && optional(value.gitConcurrentMergeMode, isGitMergeMode)
  && nullableModel(value.assistantModel) && nullableModel(value.leaderModel) && items(value.workerModelRoutes, route)
  && defaults(value.workerModelDefaults) && permission(value.defaultWorkerPermission)
  && optional(value.assetPolicy, v => object(v) && positiveWhole(v.quotaMb) && positiveWhole(v.maxFileMb) && whole(v.retentionDays))
const roles = ['assistant', 'leader', 'worker', 'document-worker', 'draft-worker', 'study-worker', 'advisor', 'subagent', 'legacy'] as const satisfies readonly StudioRecordRole[]
const session = (value: unknown) => object(value) && text(value.id) && text(value.conversationId) && whole(value.createdAt)
  && choice(value.role, roles) && optional(value.readonlyLegacy, boolean)
const project = (value: unknown) => object(value) && text(value.id) && text(value.name) && text(value.objective)
  && nullableText(value.workspacePath) && choice(value.state, ['active', 'archived']) && positiveWhole(value.managementEpoch)
const dateText = (value: unknown) => typeof value === 'string' && Number.isFinite(Date.parse(value))
const archive = (value: Record<string, unknown>) => [value.projectId, value.decisions, value.progress, value.openIssues].every(text)
  && (value.updatedAt === null || dateText(value.updatedAt)) && boolean(value.readonly)
const preference = (value: unknown) => object(value) && [value.preferenceId, value.key, value.text].every(text) && dateText(value.updatedAt)
  && nullableText(value.projectId) && choice(value.state, ['active', 'forgotten']) && positiveWhole(value.version)
const forward = (value: unknown) => value === null || (object(value)
  && [value.forwardId, value.projectId, value.projectName, value.projectMessageId].every(text)
  && choice(value.status, ['registered', 'running', 'delegated', 'delivered', 'failed', 'interrupted']))
const asset = (v: unknown): v is StudioAssetSummary => object(v) && [v.assetId, v.filename, v.mimeType].every(text) && whole(v.sizeBytes)
  && nullableText(v.sourcePath) && nullableText(v.label) && boolean(v.pinned) && boolean(v.safeInline)
  && choice(v.storageMode, ['managed', 'reference']) && choice(v.direction, ['input', 'output'])
  && choice(v.originChannel, ['web', 'feishu', 'workspace', 'worktree']) && choice(v.state, ['available', 'source_changed', 'source_missing', 'expired'])
const assetList = (v: unknown) => items(v, asset)
const storageStats = (v: unknown): v is StudioAssetStorageStats => object(v) && [v.managedBytes, v.quotaBytes, v.managedCount,
  v.referenceCount, v.pinnedCount, v.expiredCount, v.reclaimableBytes, v.reclaimableCount].every(whole)
const guardAudit = (v: unknown): v is StudioGuardAuditSummary => object(v) && [v.auditId, v.taskId, v.toolName, v.targetSummary, v.summary, v.reason].every(text)
  && optional(v.source, kind => choice(kind, ['semantic', 'hard-redline'])) && choice(v.decision, ['approve', 'escalate', 'deny'])
  && nullableText(v.requestedMode) && nullableText(v.authorizedByQuote)
  && choice(v.riskLevel, ['low', 'medium', 'high']) && boolean(v.isReview) && whole(v.reviewAttempt) && whole(v.createdAt)
const artifact = (value: unknown) => object(value) && text(value.title) && text(value.text) && source(value.source)
const checkEvidence = (value: Record<string, unknown>) =>
  choice(value.overallCheckStatus, ['passed', 'failed', 'not_run'])
  && items(value.changedFiles, file => object(file) && text(file.path) && choice(file.action, ['write', 'edit']))
  && items(value.checks, check => object(check) && [check.command, check.workdir, check.output].every(text) && nullableText(check.signal)
    && (check.exitCode === null || Number.isSafeInteger(check.exitCode)) && boolean(check.timedOut) && boolean(check.aborted)
    && choice(check.status, ['passed', 'failed']))
  && optional(value.omittedChecks, positiveWhole) && optional(value.omittedChangedFiles, positiveWhole)
const checkReceipt = (value: unknown) => nullableText(value) || (object(value) && value.version === 1 && checkEvidence(value))
const deliveryReceipt = (value: unknown) => object(value) && text(value.taskId) && text(value.taskDisplayCode)
  && nullableText(value.workspacePath) && permission(value.permission) && optional(value.legacySummary, text) && checkEvidence(value)
const consultation = (v: unknown) => object(v) && [v.consultationId, v.conversationId, v.requesterSessionId, v.advisorSessionId,
      v.question, v.adviceText].every(text) && nullableText(v.projectId) && nullableText(v.taskId) && choice(v.requesterRole, ['assistant', 'leader'])
      && model(v.model) && whole(v.createdAt)
const concurrency = (v: unknown) => object(v) && choice(v.mode, ['git-worktree', 'dir-lock'])
  && [v.branchName, v.baseCommit, v.mergeCommit, v.conflictReason, v.patchAssetId, v.waitingOnTaskId].every(field => optional(field, text))
  && optional(v.targetBranch, nullableText) && optional(v.mergeMode, isGitMergeMode) && optional(v.conflictFiles, paths => items(paths, text))
  && optional(v.mergeStatus, status => choice(status, ['active', 'no_changes', 'merged', 'kept_branch', 'conflict', 'aborted']))
const task = (value: unknown) => object(value) && [value.taskId, value.conversationId, value.title, value.requestText].every(text)
  && [value.projectId, value.projectName, value.sourceSessionId, value.workerSessionId, value.sourceMessageId,
    value.requesterBotId, value.assigneeBotId, value.workspacePath, value.resultSummary].every(nullableText)
  && optional(value.inputs, assetList) && optional(value.outputs, assetList) && optional(value.consultations, v => object(v) && page(v, consultation))
  && optional(value.guardAudits, list => items(list, guardAudit)) && optional(value.concurrency, concurrency)
  && optional(value.routeId, nullableText) && optional(value.model, nullableModel) && optional(value.failureStreak, whole)
  && optional(value.blockedReason, v => v === null || (object(v) && text(v.obstacle) && items(v.attemptedPaths, text) && text(v.resumeConditions)))
  && checkReceipt(value.checkResult) && permission(value.permission) && whole(value.authorizationVersion)
  && whole(value.createdAt) && whole(value.updatedAt) && choice(value.status, STUDIO_TASK_STATUSES)
  && items(value.artifacts, artifact) && Object.hasOwn(value, 'externalJob') && optional(value.source, source)
const intake = (value: Record<string, unknown>) => boolean(value.accepted) && nullableText(value.messageId) && forward(value.forward)
  && (value.messageStatus === null || choice(value.messageStatus, ['queued', 'running', 'completed', 'failed', 'interrupted'])) && items(value.tasks, task)
const pending = (value: unknown) => object(value) && [value.id, value.conversationId, value.title, value.detail, value.requester].every(text)
  && [value.messageId, value.topicId, value.taskId, value.recordSessionId, value.answer, value.guardSummary].every(field => optional(field, text))
  && optional(value.conflict, v => object(v) && text(v.reason) && text(v.branchName) && items(v.conflictFiles, text)
    && optional(v.baseCommit, text) && optional(v.patchAssetId, text))
  && whole(value.createdAt) && typeof value.acceptsText === 'boolean' && items(value.options, text)
  && choice(value.kind, ['confirmation', 'question', 'blocked']) && choice(value.mobile, ['card', 'topic', 'unsupported'])
  && choice(value.state, ['pending', 'resolved', 'expired']) && optional(value.answeredBy, field => choice(field, ['gui', 'feishu']))
const messageRole = (value: unknown) => choice(value, ['user', 'assistant', 'leader'])
// 回复摘录与直接回复数只是时间线读取的展示提示；旧宿主省略时仍按原样显示消息。
const replyPreview = (value: unknown) => object(value) && text(value.messageId) && messageRole(value.role) && text(value.text)
  && optional(value.topicId, text)
const topicPreview = (value: unknown) => object(value) && text(value.id) && messageRole(value.role) && text(value.text) && whole(value.createdAt)
const topicSummary = (value: unknown) => object(value) && text(value.topicId) && text(value.conversationId)
  && topicPreview(value.root) && topicPreview(value.latestReply) && whole(value.replyCount) && whole(value.lastActivityAt)
  && optional(value.hasActive, boolean) && optional(value.hasPending, boolean)
const uiPreferences = (value: unknown) => object(value) && boolean(value.showTopicRepliesInMain)
const message = (value: unknown) => object(value) && [value.id, value.conversationId, value.text].every(text)
  && [value.topicId, value.replyTo, value.error].every(field => optional(field, text)) && whole(value.sequence) && whole(value.createdAt) && whole(value.replyCount)
  && messageRole(value.role) && choice(value.channel, ['gui', 'feishu', 'studio'])
  && optional(value.replyPreview, replyPreview) && optional(value.directReplyCount, whole)
  && optional(value.status, field => choice(field, ['queued', 'running', 'completed', 'failed', 'interrupted']))
  && optional(value.feishuDelivery, field => choice(field, ['pending', 'sent', 'unconfirmed'])) && optional(value.source, source)
  && optional(value.quote, quote => object(quote) && text(quote.messageId) && text(quote.text))
  && optional(value.artifacts, list => items(list, artifact)) && optional(value.assets, assetList)
  && optional(value.receipt, deliveryReceipt)
  && optional(value.guardApprovals, list => items(list, v => guardAudit(v) && v.decision === 'approve'))
  && optional(value.guardInterceptions, list => items(list, v => guardAudit(v) && v.decision === 'deny'))

/** 先核对视图要使用的数据。旧版宿主返回的有效 JSON 若不符合契约，也不能替换已显示的快照。 */
function readable(op: StudioOp, value: unknown): boolean {
  if (op === 'models') return items(value, option => object(option) && text(option.provider) && text(option.model)
    && text(option.label) && items(option.reasoningEfforts, text))
  if (op === 'preferences') return items(value, preference)
  if (!object(value)) return false
  switch (op) {
    case 'selfUpdateStatus': return boolean(value.enabled) && boolean(value.managedReload) && buildIdentity(value.current)
      && (value.record === null || updateRecord(value.record))
    case 'prepareSelfUpdate': case 'rollbackSelfUpdate': return updateRecord(value)
    case 'state': return whole(value.pendingCount) && settings(value.settings) && feishuState(value.feishu) && optional(value.feishuReactionDegraded, boolean)
      && optional(value.feishuMediaDegraded, boolean) && items(value.projects, project) && optional(value.archivedProjects, list => items(list, project))
      && optional(value.hiddenSessionIds, list => items(list, text)) && optional(value.uiPreferences, uiPreferences)
    case 'configuration': return revision(value.revision) && optional(value.profile, text) && typeof value.writable === 'boolean'
      && optional(value.selfUpdate, registration => object(registration) && registration.registered === true)
      && typeof value.credentialsWritable === 'boolean' && configuration(value.config) && object(value.feishu)
      && feishuState(value.feishu.state) && choice(value.feishu.credential, ['none', 'startup', 'stored', 'missing'])
    case 'saveConfiguration': return revision(value.revision) && optional(value.credentialCleanup, state => state === 'unconfirmed')
    case 'feishuCheck': return text(value.id) && ((value.state === 'connecting' || value.state === 'waiting') ? text(value.phrase) && whole(value.expiresAt)
      : value.state === 'verified' ? binding(value.binding) && whole(value.expiresAt) : value.state === 'failed'
        ? choice(value.reason, ['FEISHU_BOT_UNCONFIRMED', 'FEISHU_BOT_MISMATCH', 'FEISHU_CONNECTION_UNCONFIRMED'])
        : value.state === 'cancelled' || value.state === 'expired')
    case 'settings': return settings(value)
    case 'uiPreferences': return uiPreferences(value)
    case 'timeline': return page(value, message) && optional(value.activeMessage, item => item === null || (object(item) && text(item.id) && choice(item.status, ['queued', 'running'])))
      && optional(value.pending, list => items(list, pending)) && optional(value.topicCount, whole)
    case 'topics': return page(value, topicSummary) && whole(value.total)
    case 'message': case 'send': return message(value)
    case 'messageStatus': return intake(value)
    case 'feishuMessageStatus': case 'resubmitFeishuMessage': return text(value.feishuMessageId) && intake(value)
    case 'createProject': case 'updateProject': case 'replaceProjectLeader': case 'archiveProject': case 'reopenProject': return project(value)
    case 'projectArchive': case 'updateProjectArchive': return archive(value)
    case 'savePreference': case 'updatePreference': case 'forgetPreference': return preference(value)
    case 'consultations': return page(value, consultation)
    case 'tasks': return page(value, task)
    case 'task': case 'stopTask': return task(value)
    case 'pending': return page(value, pending)
    case 'answer': return pending(value)
    case 'records': return page(value, session)
    case 'record': return session(value.record) && items(value.events, event => object(event) && whole(event.seq) && text(event.kind) && text(event.text))
      && optional(value.next, positiveWhole)
  }
}

// 建项、换任和重开需验证模型并准备原生 Leader，会和其他长请求一样使用较长的等待上限。
const longRequests = new Set<StudioOp>(['send', 'answer', 'settings', 'stopTask', 'feishuMessageStatus', 'resubmitFeishuMessage',
  'createProject', 'replaceProjectLeader', 'reopenProject'])

export const callStudio: StudioCall = async (op, input, signal) => {
  // 请求有上限，避免网络挂起后阻塞轮询，也避免写入未应答时自动重发。
  const timeout = AbortSignal.timeout(op === 'saveConfiguration' ? 120_000 : longRequests.has(op) ? 35_000 : 15_000)
  const bounded = signal ? AbortSignal.any([signal, timeout]) : timeout
  let response: Response | undefined
  let data: unknown
  try {
    response = await fetch(STUDIO_API, { method: 'POST', credentials: 'same-origin', signal: bounded,
      headers: { 'content-type': 'application/json', [STUDIO_HEADER]: '1' }, body: JSON.stringify({ op, input }) })
    data = await response.json()
  } catch (cause) {
    if (signal?.aborted) throw cause
    if (timeout.aborted) throw new StudioApiError('timeout', response?.status ?? 0)
    if (!response) throw new StudioApiError('network', 0)
    if (response.ok) throw new StudioApiError('badResponse', response.status)
  }
  // 消息也可能有 error 字段，它与只含 error/code 的 API 错误对象不是同一回事。
  const failure = object(data) && typeof data.error === 'string' ? data : undefined
  if (!response.ok || (failure && Object.keys(failure).every(key => key === 'error' || key === 'code'))) {
    const detail = failure?.error as string | undefined
    const code = failure && 'code' in failure && typeof failure.code === 'string' ? failure.code : undefined
    throw new StudioApiError(response.status === 404 && !detail ? 'unavailable' : 'requestFailed', response.status, detail, code)
  }
  if (!readable(op, data)) throw new StudioApiError('badResponse', response.status)
  return data as StudioResult<typeof op>
}

export const sendMessage = (input: StudioSend, call: StudioCall = callStudio) => call('send', input)

/** 文件端点直接返回收据或二进制内容，不使用 Studio 操作信封。所有请求都携带同源标记，包括读取文件。 */
async function assetRequest<T>(path: string, init: RequestInit, read: (response: Response) => Promise<T>, signal?: AbortSignal): Promise<T> {
  const timeout = AbortSignal.timeout(120_000)
  let response: Response | undefined
  try {
    const headers = new Headers(init.headers)
    headers.set(STUDIO_HEADER, '1')
    response = await fetch(`${STUDIO_API}/assets/${path}`, { credentials: 'same-origin', cache: 'no-store', ...init, headers,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout })
    if (!response.ok) {
      const reason: unknown = await response.json().catch(() => undefined)
      throw new StudioApiError('requestFailed', response.status, object(reason) && typeof reason.error === 'string' ? reason.error : undefined,
        object(reason) && typeof reason.code === 'string' ? reason.code : undefined)
    }
    return await read(response)
  } catch (error) {
    if (signal?.aborted || error instanceof StudioApiError) throw error
    throw new StudioApiError(timeout.aborted ? 'timeout' : response ? 'badResponse' : 'network', response?.status ?? 0)
  }
}
const checkedJson = <T,>(check: (v: unknown) => v is T) => async (res: Response) => {
  const data: unknown = await res.json()
  if (!check(data)) throw new StudioApiError('badResponse', res.status)
  return data
}
const postJson = (input: unknown): RequestInit => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) })
export function uploadAsset(file: File, conversationId?: string) {
  const query = new URLSearchParams({ filename: file.name, ...(conversationId && { conversationId }) })
  return assetRequest(`upload?${query}`, { method: 'POST', body: file, headers: { 'content-type': file.type || 'application/octet-stream' } }, checkedJson(asset))
}
export const registerAssetReference = (path: string, conversationId?: string) => assetRequest('reference', postJson({ path, conversationId }), checkedJson(asset))
export const setAssetPinned = (id: string, pinned: boolean) => assetRequest(`${encodeURIComponent(id)}/pin`, postJson({ pinned }), checkedJson(asset))
export const fetchAssetStorage = (signal?: AbortSignal) => assetRequest('storage', { method: 'GET' }, checkedJson(storageStats), signal)
type GcReceipt = StudioAssetGcResult & { stats: StudioAssetStorageStats }
export const runAssetGc = () => assetRequest('gc', { method: 'POST' }, checkedJson((v): v is GcReceipt => object(v)
  && [v.expiredCount, v.removedBlobs, v.freedBytes].every(whole) && storageStats(v.stats)))

/** 下载保留完整文件；纯文本预览只取指定字节的前缀，避免把大型路径引用整份装进浏览器。 */
export function fetchAssetContent(id: string, signal?: AbortSignal, maxBytes?: number) {
  return assetRequest(`${encodeURIComponent(id)}/content`, { method: 'GET' }, async response => {
    const mimeType = (response.headers.get('content-type') ?? 'application/octet-stream').split(';')[0]!.trim().toLowerCase()
    const disposition = response.headers.get('content-disposition') ?? ''
    const encoded = /filename\*=UTF-8''([^;]+)/iu.exec(disposition)?.[1]
    const filename = encoded ? decodeURIComponent(encoded) : /filename="([^"]+)"/iu.exec(disposition)?.[1] ?? ''
    if (maxBytes === undefined || !response.body) return { blob: await response.blob(), mimeType, filename }
    const reader = response.body.getReader(), chunks: ArrayBuffer[] = []
    let remaining = maxBytes
    try {
      while (remaining > 0) {
        const { done, value } = await reader.read()
        if (done) break
        const chunk = value.slice(0, remaining)
        chunks.push(chunk.buffer); remaining -= chunk.length
      }
    } finally { void reader.cancel().catch(() => {}); reader.releaseLock() }
    return { blob: new Blob(chunks, { type: mimeType }), mimeType, filename }
  }, signal)
}

/** 健康探针返回的是当前进程的只读快照，不会触发 API 的待办同步。 */
export async function callStudioHealth(signal?: AbortSignal): Promise<StudioHealthStatus> {
  const timeout = AbortSignal.timeout(5_000)
  let response: Response | undefined
  let data: unknown
  try {
    response = await fetch(STUDIO_HEALTH, { method: 'GET', credentials: 'same-origin', cache: 'no-store',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout, headers: { [STUDIO_HEADER]: '1' } })
    if (!response.ok) throw new StudioApiError('requestFailed', response.status)
    data = await response.json()
  } catch (cause) {
    if (signal?.aborted || cause instanceof StudioApiError) throw cause
    if (timeout.aborted) throw new StudioApiError('timeout', response?.status ?? 0)
    throw new StudioApiError(response ? 'badResponse' : 'network', response?.status ?? 0)
  }
  if (!health(data)) throw new StudioApiError('badResponse', response.status)
  return data
}

const operationErrors = {
  STUDIO_ASSET_PROTECTED: 'assetError.protected', STUDIO_ASSET_QUOTA: 'assetError.quota', STUDIO_ASSET_TOO_LARGE: 'assetError.tooLarge',
  STUDIO_ASSET_CHANGED: 'assetError.changed', STUDIO_ASSET_NOT_FOUND: 'assetError.notFound', STUDIO_ASSET_BINDING: 'assetError.binding',
  PREFERENCE_CONFLICT: 'domainError.PREFERENCE_CONFLICT',
  PROJECT_EPOCH_CONFLICT: 'domainError.PROJECT_EPOCH_CONFLICT',
  PROJECT_ARCHIVED: 'domainError.PROJECT_ARCHIVED',
  PROJECT_NOT_ARCHIVED: 'domainError.PROJECT_NOT_ARCHIVED',
  PROJECT_NOT_FOUND: 'domainError.PROJECT_NOT_FOUND',
  STUDIO_WORKSPACE_INVALID: 'configError.STUDIO_WORKSPACE_INVALID',
  MODEL_UNAVAILABLE: 'configError.MODEL_UNAVAILABLE',
  TASK_NOT_ACTIVE: 'domainError.TASK_NOT_ACTIVE',
  TASK_NOT_FOUND: 'domainError.TASK_NOT_FOUND',
  INVALID_INPUT: 'domainError.INVALID_INPUT',
  STUDIO_UNAVAILABLE: 'unavailable',
} as const satisfies Record<string, keyof typeof en>

/** 已知操作错误给出本地化说明；未知业务拒绝仍以字面文本显示宿主返回的原因。 */
export function failureText(t: T, failure: unknown): string {
  if (failure instanceof StudioApiError) {
    if (failure.code && Object.hasOwn(operationErrors, failure.code)) return t(operationErrors[failure.code as keyof typeof operationErrors])
    return failure.detail || t(failure.kind, { status: failure.status })
  }
  return failure instanceof Error ? failure.message : t('badResponse')
}

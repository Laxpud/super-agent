/** Browser-safe contract for the owner-facing Studio. Session IDs are provenance, never conversation addresses. */
import type { ConfigurationChange, ConfigurationReceipt, ConfigurationSnapshot, FeishuCheck, FeishuCheckResult } from './settings-protocol.ts'

export const ASSISTANT_CONVERSATION = 'assistant'
export const STUDIO_API = '/agent-studio/api'
export const STUDIO_EVENTS = '/agent-studio/events'
export const STUDIO_HEALTH = '/agent-studio/health'
export const STUDIO_HEADER = 'x-agent-studio-request'
export const STUDIO_TEXT_LIMIT = 32_000
export const STUDIO_PAGE_SIZE = 40
export const STUDIO_TOPIC_PAGE_SIZE = 20
const INTERNAL_SESSION = /^agent-studio-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u

/** Studio-allocated native identities can be omitted from presentation before their first catalog event. */
export const isStudioInternalSession = (id: string): boolean => INTERNAL_SESSION.test(id)

export type StudioActivity = { kind: 'activity'; conversationId: string; topicId?: string; messageId: string; phase: 'thinking' | 'responding' }
export type StudioEvent = { kind: 'update'; scope: 'studio'; conversationId?: string } | StudioActivity

export interface StudioSource { sessionId: string; eventSeq: number }
export interface StudioArtifact { title: string; text: string; source: StudioSource }
/** 只公开用户文件与可展示的状态；受管目录、数据库列和内部读取地址不出现在浏览器协议中。 */
export interface StudioAssetSummary {
  assetId: string; direction: 'input' | 'output'; storageMode: 'managed' | 'reference'; originChannel: 'web' | 'feishu' | 'workspace' | 'worktree'
  filename: string; mimeType: string; sizeBytes: number; sourcePath: string | null; label: string | null
  pinned: boolean; state: 'available' | 'source_changed' | 'source_missing' | 'expired'; safeInline: boolean
}
export interface StudioAssetStorageStats {
  managedBytes: number; quotaBytes: number; managedCount: number; referenceCount: number; pinnedCount: number; expiredCount: number
  reclaimableBytes: number; reclaimableCount: number
}
export interface StudioAssetGcResult { expiredCount: number; removedBlobs: number; freedBytes: number }
export type StudioGuardDecision = 'approve' | 'escalate' | 'deny'
export type StudioGuardRiskLevel = 'low' | 'medium' | 'high'
/** 对话与任务详情共享这份裁决摘要；动作参数、指纹和单次许可不进入展示协议。 */
export interface StudioGuardAuditSummary {
  source?: 'semantic' | 'hard-redline'
  auditId: string; taskId: string; toolName: string; targetSummary: string; requestedMode: string | null
  decision: StudioGuardDecision; riskLevel: StudioGuardRiskLevel; summary: string; reason: string; authorizedByQuote: string | null
  isReview: boolean; reviewAttempt: number; createdAt: number
}
export interface StudioQuote { messageId: string; text: string }
/** 直接上级消息的单行摘录；只用于展示，不改变写入侧的 topicId / replyTo。 */
export interface StudioReplyPreview { messageId: string; role: StudioMessage['role']; text: string; topicId?: string }
export interface StudioMessage {
  id: string
  sequence: number
  conversationId: string
  role: 'user' | 'assistant' | 'leader'
  channel: 'gui' | 'feishu' | 'studio'
  text: string
  createdAt: number
  /** The root message ID. The root itself stays on the main timeline. */
  topicId?: string
  replyTo?: string
  quote?: StudioQuote
  replyCount: number
  status?: 'queued' | 'running' | 'completed' | 'failed' | 'interrupted'
  error?: string
  source?: StudioSource
  artifacts?: StudioArtifact[]
  assets?: StudioAssetSummary[]
  guardApprovals?: StudioGuardAuditSummary[]
  guardInterceptions?: StudioGuardAuditSummary[]
  receipt?: StudioDeliveryReceiptSummary
  feishuDelivery?: 'pending' | 'sent' | 'unconfirmed'
  /** 仅时间线读取时填充：话题内消息指向 replyTo ?? topicId 的上级。 */
  replyPreview?: StudioReplyPreview
  /** 仅时间线读取时填充：同对话内 replyTo 或 topicId 指向本条的消息数，始终为非负整数。 */
  directReplyCount?: number
}
export interface StudioTopicMessagePreview { id: string; role: StudioMessage['role']; text: string; createdAt: number }
/** 只收录至少有一条 topicId 追问的主时间线消息；普通一问一答不算话题。 */
export interface StudioTopicSummary {
  topicId: string
  conversationId: string
  root: StudioTopicMessagePreview
  latestReply: StudioTopicMessagePreview
  replyCount: number
  lastActivityAt: number
  hasActive?: boolean
  hasPending?: boolean
}
/** 跨设备同步的轻量展示偏好，独立于模型设置的 revision。 */
export interface StudioUiPreferences { showTopicRepliesInMain: boolean }
export interface StudioTimelineInput { conversationId: string; topicId?: string; threadRootId?: string; includeTopics?: boolean; before?: number }

export const WORKER_DELEGATE = 'studio_delegate_task'
export const REGISTER_ARTIFACT = 'studio_register_artifact'
export const CONSULT_ADVISOR = 'studio_consult_advisor'
export const GUARD_REVIEW = 'studio_request_guard_review'
export const WORKER_READ = 'studio_read_task'
export const FORWARD_PROJECT = 'studio_forward_to_project'
export const LIST_PROJECTS = 'studio_list_projects'
export const PREPARE_SELF_UPDATE = 'studio_prepare_self_update'
export const PROPOSE_PROJECT = 'studio_propose_project'
/** 仅供只读记录渲染旧 Worker 工具调用；宿主不再注册这些工具。 */
export const DRAFT_DELEGATE = 'studio_delegate_draft'
export const DRAFT_READ = 'studio_read_draft'

export type StudioRole = 'assistant' | 'leader' | 'worker'
export type StudioRecordRole = StudioRole | 'document-worker' | 'draft-worker' | 'study-worker' | 'advisor' | 'subagent' | 'legacy'
export type StudioWorkerPermission = 'read-only' | 'workspace-write'
export type StudioTaskPermission = StudioWorkerPermission
export const STUDIO_TASK_STATUSES = ['queued', 'running', 'waiting_approval', 'blocked', 'interrupted', 'cancelled', 'delivered'] as const
export type StudioTaskStatus = typeof STUDIO_TASK_STATUSES[number]
export const STUDIO_ACTIVE_TASK_STATUSES = ['queued', 'running', 'waiting_approval', 'blocked'] as const satisfies readonly StudioTaskStatus[]
export const isStudioTaskActive = (status: StudioTaskStatus): boolean => (STUDIO_ACTIVE_TASK_STATUSES as readonly StudioTaskStatus[]).includes(status)
export type StudioTaskScope = 'all' | 'active' | 'terminal'
export interface StudioChangedFile { path: string; action: 'write' | 'edit' }
export interface StudioCommandCheck {
  command: string
  workdir: string
  exitCode: number | null
  signal: string | null
  timedOut: boolean
  aborted: boolean
  status: 'passed' | 'failed'
  output: string
}
export interface StudioCheckResult {
  version: 1
  changedFiles: StudioChangedFile[]
  checks: StudioCommandCheck[]
  overallCheckStatus: 'passed' | 'failed' | 'not_run'
  /** 达到收据容量后仍统计省略条数，并用全部检查计算总体状态。 */
  omittedChecks?: number
  omittedChangedFiles?: number
}
/** 仅在关联交付消息上公开宿主证据；历史纯文本没有可推断的改动数或检查状态。 */
export interface StudioDeliveryReceiptSummary extends Omit<StudioCheckResult, 'version'> {
  taskId: string
  taskDisplayCode: string
  workspacePath: string | null
  permission: StudioTaskPermission
  legacySummary?: string
}
export interface StudioConsultation {
  consultationId: string; projectId: string | null; taskId: string | null; conversationId: string
  requesterRole: 'assistant' | 'leader'; requesterSessionId: string; advisorSessionId: string
  model: StudioModel; question: string; adviceText: string; createdAt: number
}
export interface StudioBlockedReason { obstacle: string; attemptedPaths: string[]; resumeConditions: string }
export type StudioGitMergeMode = 'auto-merge' | 'keep-branch'
export type StudioTaskMergeStatus = 'active' | 'no_changes' | 'merged' | 'kept_branch' | 'conflict' | 'aborted'
/** 任务收据只展示分支、合并结果或锁等待对象，不暴露宿主管理的临时工作区路径。 */
export interface StudioTaskConcurrencySummary {
  mode: 'git-worktree' | 'dir-lock'
  branchName?: string
  baseCommit?: string
  targetBranch?: string | null
  mergeMode?: StudioGitMergeMode
  mergeStatus?: StudioTaskMergeStatus
  mergeCommit?: string
  conflictReason?: string
  conflictFiles?: string[]
  patchAssetId?: string
  waitingOnTaskId?: string
}
export interface StudioTaskSummary {
  concurrency?: StudioTaskConcurrencySummary
  inputs?: StudioAssetSummary[]
  outputs?: StudioAssetSummary[]
  consultations?: StudioPage<StudioConsultation>
  guardAudits?: StudioGuardAuditSummary[]
  routeId?: string | null
  model?: StudioModel | null
  failureStreak?: number
  blockedReason?: StudioBlockedReason | null
  taskId: string
  displayCode: string
  /** 项目任务由项目 Leader 负责；未立项任务由 Assistant 负责。 */
  projectId: string | null
  projectName: string | null
  conversationId: string
  sourceSessionId: string | null
  /** 实际分配的 Worker Session；未分配时为 null，不用请求方 Session 代替。 */
  workerSessionId: string | null
  sourceMessageId: string | null
  requesterBotId: string | null
  assigneeBotId: string | null
  workspacePath: string | null
  permission: StudioWorkerPermission
  authorizationVersion: number
  status: StudioTaskStatus
  title: string
  requestText: string
  resultSummary: string | null
  /** 新收据采用结构化格式；旧阻塞说明和历史检查仍可能是纯文本。 */
  checkResult: StudioCheckResult | string | null
  artifacts: StudioArtifact[]
  externalJob: unknown
  createdAt: number
  updatedAt: number
  source?: StudioSource
}

export interface StudioProjectSummary {
  id: string; name: string; objective: string; workspacePath: string | null; state: 'active' | 'archived'; managementEpoch: number
}
export interface StudioProjectCoordinate { projectId: string; expectedEpoch: number }
export interface StudioProjectCreate { name: string; objective: string; workspacePath?: string }
export interface StudioProjectUpdate extends StudioProjectCoordinate { name?: string; objective?: string; workspacePath?: string | null }
export interface StudioProjectArchive {
  projectId: string; decisions: string; progress: string; openIssues: string; updatedAt: string | null; readonly: boolean
}
export interface StudioPreference {
  preferenceId: string; key: string; projectId: string | null; text: string; state: 'active' | 'forgotten'; version: number; updatedAt: string
}
export type StudioForwardStatus = 'registered' | 'running' | 'delegated' | 'delivered' | 'failed' | 'interrupted'
export interface StudioForwardSummary {
  forwardId: string; projectId: string; projectName: string; projectMessageId: string; status: StudioForwardStatus
}
export interface StudioMessageStatus {
  accepted: boolean
  messageId: string | null
  /** 对话轮次的状态，不代表关联的工作已交付。 */
  messageStatus: NonNullable<StudioMessage['status']> | null
  forward: StudioForwardSummary | null
  tasks: StudioTaskSummary[]
}
export interface StudioFeishuMessageStatus extends StudioMessageStatus { feishuMessageId: string }
export interface StudioModel { provider: string; model: string; reasoningEffort?: string }
export interface StudioModelOption { provider: string; model: string; label: string; reasoningEfforts: string[] }
export interface StudioSettings {
  revision: number
  /** 数据目录或缺省设置改变时，旧数据库版本不能用于保存当前对话模型。 */
  scope?: string
  assistant: StudioModel | null
  leader: StudioModel | null
}
export type FeishuState = 'disabled' | 'connecting' | 'online' | 'offline' | 'identity-mismatch' | 'credential-missing'
export interface StudioBuildInfo { version: string; buildId: string; artifactFingerprint: string; packageRoot: string }
export type StudioBuildIdentity = Omit<StudioBuildInfo, 'packageRoot'>
export interface StudioHealthStatus extends StudioBuildIdentity {
  ok: boolean
  ready: boolean
  phase: 'ready' | 'draining' | 'starting'
  pid: number
  sqlite: { version: number; ok: boolean }
  feishu: FeishuState
  configOk: boolean
}

export const STUDIO_SELF_UPDATE_PHASES = ['prechecking', 'failed_precheck', 'awaiting_confirmation', 'expired', 'cancelled', 'approved',
  'draining', 'failed_drain', 'stopping', 'switching', 'starting', 'reloading', 'succeeded', 'rolling_back', 'rolled_back', 'recovery_required'] as const
export type StudioSelfUpdatePhase = typeof STUDIO_SELF_UPDATE_PHASES[number]
export const STUDIO_SELF_UPDATE_FAILURE_CODES = ['PRECHECK_FAILED', 'DRAIN_FAILED', 'SEAL_MISSING', 'STOP_TIMEOUT', 'LOCK_CONFLICT',
  'CONTROLLER_EXITED', 'CANDIDATE_EXITED', 'ORIGIN_MISMATCH', 'FINGERPRINT_MISMATCH', 'HEALTH_TIMEOUT', 'DB_CORRUPT', 'ROLLBACK_FAILED',
  'RECOVERY_UNCONFIRMED'] as const
export type StudioSelfUpdateFailureCode = typeof STUDIO_SELF_UPDATE_FAILURE_CODES[number]
export const STUDIO_SELF_UPDATE_LOG_REFS = ['precheck.log', 'controller.log'] as const
export interface StudioSelfUpdateRecord {
  updateId: string
  kind: 'update' | 'rollback'
  phase: StudioSelfUpdatePhase
  createdAt: number
  updatedAt: number
  baselineBuildId: string
  baselineFingerprint: string
  candidateBuildId: string
  candidateFingerprint?: string
  projectId?: string
  projectEpoch?: number
  rollbackOf?: string
  pendingId?: string
  expiresAt?: number
  sourceHead?: string
  /** 以下均为展示提示，不参与构建身份或更新授权校验。 */
  baselineCommit?: string
  baselineBuiltAt?: number
  candidateCommit?: string
  candidateSubject?: string
  candidateBuiltAt?: number
  sourceFingerprint?: string
  failedPhase?: StudioSelfUpdatePhase
  failureCode?: StudioSelfUpdateFailureCode
  exitCode?: number | null
  logRef: typeof STUDIO_SELF_UPDATE_LOG_REFS[number]
}
export interface StudioSelfUpdateStatus {
  enabled: boolean
  managedReload: boolean
  current: StudioBuildIdentity
  record: StudioSelfUpdateRecord | null
}
export const SELF_UPDATE_CHOICES = ['批准更新', '取消更新'] as const
export const SELF_UPDATE_PENDING_ID = /^self-update(?:-rollback)?:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u

export interface StudioState {
  projects: StudioProjectSummary[]
  archivedProjects?: StudioProjectSummary[]
  pendingCount: number
  settings: StudioSettings
  feishu: FeishuState
  feishuReactionDegraded?: boolean
  feishuMediaDegraded?: boolean
  /** Implicit IDs are self-identifying. This list covers adopted native Sessions without a Studio-allocated ID. */
  hiddenSessionIds?: string[]
  uiPreferences?: StudioUiPreferences
}

export const GUARD_PENDING_PREFIX = 'guard-intercept:'
export const GUARD_PENDING_CHOICES = ['取消任务', '仅解除等待（不重放被拒动作）'] as const
export const GUARD_PENDING_TEXT_HINT = '直接回复确认消息，或在私聊发送「取消任务 <待办 ID>」或「仅解除等待 <待办 ID>」。解除等待不会重放被拒动作。'

export const GIT_CONFLICT_CHOICES = ['已知晓，自行合并', '丢弃任务分支'] as const
export interface StudioGitConflict { reason: string; branchName: string; baseCommit?: string; conflictFiles: string[]; patchAssetId?: string }

export interface StudioPending {
  conflict?: StudioGitConflict
  id: string
  kind: 'confirmation' | 'question' | 'blocked'
  conversationId: string
  topicId?: string
  messageId?: string
  taskId?: string
  taskDisplayCode?: string
  selfUpdate?: StudioSelfUpdateRecord
  /** Read-only native task record when the action has no Studio timeline message. */
  recordSessionId?: string
  requester: string
  title: string
  detail: string
  guardSummary?: string
  options: string[]
  acceptsText: boolean
  mobile: 'card' | 'topic' | 'unsupported'
  state: 'pending' | 'resolved' | 'expired'
  createdAt: number
  answer?: string
  answeredBy?: 'gui' | 'feishu'
}

export interface StudioSessionRecord {
  id: string
  projectName?: string
  taskDisplayCode?: string
  taskTitle?: string
  conversationId: string
  role: StudioRecordRole
  readonlyLegacy?: boolean
  createdAt: number
}
export interface StudioRecordEvent {
  seq: number
  kind: string
  text: string
}
export interface StudioPage<T> { items: T[]; next?: number }
export interface StudioSend {
  assetIds?: string[]
  conversationId: string
  requestId: string
  text: string
  replyTo?: string
  quoteId?: string
}

export interface StudioSelfUpdateRequest { requestId: string; expectedCurrentFingerprint: string }
export interface StudioPrepareSelfUpdate extends StudioSelfUpdateRequest { projectId?: string; expectedEpoch?: number }
export interface StudioRollbackSelfUpdate extends StudioSelfUpdateRequest { updateId: string }

export interface StudioOperations {
  selfUpdateStatus: { input: { updateId?: string }; result: StudioSelfUpdateStatus }
  prepareSelfUpdate: { input: StudioPrepareSelfUpdate; result: StudioSelfUpdateRecord }
  rollbackSelfUpdate: { input: StudioRollbackSelfUpdate; result: StudioSelfUpdateRecord }
  state: { input: Record<string, never>; result: StudioState }
  models: { input: Record<string, never>; result: StudioModelOption[] }
  configuration: { input: Record<string, never>; result: ConfigurationSnapshot }
  saveConfiguration: { input: ConfigurationChange; result: ConfigurationReceipt }
  feishuCheck: { input: FeishuCheck; result: FeishuCheckResult }
  settings: { input: StudioSettings; result: StudioSettings }
  uiPreferences: { input: Partial<StudioUiPreferences>; result: StudioUiPreferences }
  timeline: { input: StudioTimelineInput; result: StudioPage<StudioMessage> & { pending?: StudioPending[]; activeMessage?: { id: string; status: 'running' | 'queued' } | null; topicCount?: number } }
  topics: { input: { conversationId: string; before?: number }; result: StudioPage<StudioTopicSummary> & { total: number } }
  message: { input: { conversationId: string; id: string }; result: StudioMessage }
  send: { input: StudioSend; result: StudioMessage }
  messageStatus: { input: { conversationId: string; id: string }; result: StudioMessageStatus }
  feishuMessageStatus: { input: { messageId: string }; result: StudioFeishuMessageStatus }
  resubmitFeishuMessage: { input: { messageId: string }; result: StudioFeishuMessageStatus }
  createProject: { input: StudioProjectCreate; result: StudioProjectSummary }
  updateProject: { input: StudioProjectUpdate; result: StudioProjectSummary }
  replaceProjectLeader: { input: StudioProjectCoordinate; result: StudioProjectSummary }
  archiveProject: { input: StudioProjectCoordinate; result: StudioProjectSummary }
  reopenProject: { input: StudioProjectCoordinate; result: StudioProjectSummary }
  projectArchive: { input: { projectId: string }; result: StudioProjectArchive }
  updateProjectArchive: { input: { projectId: string; decisions?: string; progress?: string; openIssues?: string }; result: StudioProjectArchive }
  preferences: { input: { projectId?: string }; result: StudioPreference[] }
  savePreference: { input: { key: string; text: string; projectId?: string }; result: StudioPreference }
  updatePreference: { input: { key: string; expectedVersion: number; text: string; projectId?: string }; result: StudioPreference }
  forgetPreference: { input: { key: string; expectedVersion: number; projectId?: string }; result: StudioPreference }
  tasks: { input: { conversationId?: string; scope?: StudioTaskScope; status?: StudioTaskStatus; before?: number }; result: StudioPage<StudioTaskSummary> }
  task: { input: { taskId: string }; result: StudioTaskSummary }
  consultations: { input: { conversationId: string; taskId?: string; before?: number }; result: StudioPage<StudioConsultation> }
  stopTask: { input: { taskId: string }; result: StudioTaskSummary }
  pending: { input: { before?: number }; result: StudioPage<StudioPending> }
  answer: { input: { id: string; value: string }; result: StudioPending }
  records: { input: { query?: string; before?: number }; result: StudioPage<StudioSessionRecord> }
  record: { input: { sessionId: string; from?: number }; result: { record: StudioSessionRecord; events: StudioRecordEvent[]; next?: number } }
}
export type StudioOp = keyof StudioOperations
export type StudioInput<K extends StudioOp> = StudioOperations[K]['input']
export type StudioResult<K extends StudioOp> = StudioOperations[K]['result']

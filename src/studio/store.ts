import { studioAssetSummary, type StudioAssetManager } from './assets.ts'
import { updateRecordView } from './self-update-ledger.ts'
import { formatUpdateConfirmation } from './presentation.ts'
import { StudioError } from './pending.ts'
import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { studioDeliveryReceipts, studioGuardAudits, studioRecordRole, studioRecords, studioSession, studioTaskStatusLabel } from './domain.ts'
import {
  ASSISTANT_CONVERSATION, SELF_UPDATE_PENDING_ID, GUARD_PENDING_PREFIX, GUARD_PENDING_TEXT_HINT, STUDIO_PAGE_SIZE, STUDIO_TEXT_LIMIT, STUDIO_TOPIC_PAGE_SIZE,
  type StudioAssetSummary, type StudioArtifact, type StudioDeliveryReceiptSummary, type StudioForwardStatus, type StudioForwardSummary, type StudioGuardAuditSummary,
  type StudioMessage, type StudioModel, type StudioPage, type StudioPending, type StudioSend, type StudioSessionRecord, type StudioSelfUpdateRecord, type StudioSettings, type StudioSource,
  type StudioTimelineInput, type StudioTopicSummary, type StudioUiPreferences,
} from './protocol.ts'

export interface StudioFeishuInput {
  assetIds?: string[]
  scope: string
  id: string
  sourceTimeMs: number
  text: string
  parentId?: string
  rootId?: string
  threadId?: string
}

/** recordSessionId 由读取端根据任务关联补齐，不作为待办写入。 */
export type StudioPendingInput = Omit<StudioPending, 'recordSessionId'>

export interface StudioFeishuDelivery {
  receipt?: StudioDeliveryReceiptSummary
  outputs?: StudioAssetSummary[]
  guardApprovals?: StudioGuardAuditSummary[]
  guardInterceptions?: StudioGuardAuditSummary[]
  id: string
  kind: 'message' | 'pending' | 'pending-update'
  text?: string
  channel?: 'gui' | 'studio'
  pending?: StudioPending
  parentId?: string
  /** An ordinary Assistant answer can reply in the main chat without creating a new topic. */
  inThread?: boolean
  cardMessageId?: string
}

export interface FeishuReactionKey { bindingGeneration: number; remoteMessageId: string; reactionId: string }
export interface StudioFeishuReaction extends FeishuReactionKey {
  studioMessageId: string; emoji: string; state: 'active' | 'pending_delete'; attempts: number; updatedAt: number
}
export type NewFeishuReaction = Omit<StudioFeishuReaction, 'state' | 'attempts' | 'updatedAt'>

/** Identifies expected conflicts without exposing raw SQLite errors to the caller's transport. */
export class StudioStoreError extends Error {
  constructor(readonly code: 'SETTINGS_CONFLICT' | 'REQUEST_CONFLICT' | 'REPLY_PARENT_NOT_FOUND' | 'QUOTE_NOT_FOUND' | 'MESSAGE_STATUS_CONFLICT',
    message: string) { super(message); this.name = 'StudioStoreError' }
}

type UserInput = StudioSend & {
  channel: 'gui' | 'feishu'
  createdAt?: number
  feishu?: { scope: string; id: string; threadId?: string }
}
type TerminalMessage = 'completed' | 'failed' | 'interrupted'
type PendingDecision = 'resolved' | 'expired'
type DeliveryState = 'queued' | 'claimed' | 'sent' | 'unconfirmed'

// The prefix separates the conversation ledger from existing managed work and Feishu route ledgers on the same connection.
export const STUDIO_SCHEMA = `
  CREATE TABLE IF NOT EXISTS agent_studio_assistant (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1), session_id TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS agent_studio_settings (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1), revision INTEGER NOT NULL CHECK (revision > 0),
    assistant TEXT NOT NULL, leader TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS agent_studio_message (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    conversation_id TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'leader')),
    channel TEXT NOT NULL CHECK (channel IN ('gui', 'feishu', 'studio')),
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    topic_id TEXT REFERENCES agent_studio_message(id),
    reply_to TEXT REFERENCES agent_studio_message(id),
    quote_id TEXT REFERENCES agent_studio_message(id),
    quote_text TEXT,
    request_id TEXT,
    status TEXT CHECK (status IN ('queued', 'running', 'completed', 'failed', 'interrupted')),
    error TEXT,
    run_session_id TEXT,
    source_session_id TEXT,
    source_event_seq INTEGER,
    artifacts TEXT,
    feishu_scope TEXT,
    feishu_id TEXT,
    feishu_thread_id TEXT,
    feishu_generation INTEGER,
    UNIQUE (source_session_id, source_event_seq),
    UNIQUE (feishu_scope, feishu_id)
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS agent_studio_gui_request ON agent_studio_message(request_id) WHERE channel = 'gui';
  CREATE INDEX IF NOT EXISTS agent_studio_timeline ON agent_studio_message(conversation_id, topic_id, sequence);
  CREATE UNIQUE INDEX IF NOT EXISTS agent_studio_inbound ON agent_studio_message(feishu_generation, feishu_id) WHERE channel = 'feishu';
  CREATE INDEX IF NOT EXISTS agent_studio_thread ON agent_studio_message(feishu_generation, feishu_thread_id, sequence);
  CREATE TABLE IF NOT EXISTS agent_studio_parallel_turn (
    request_id TEXT PRIMARY KEY REFERENCES agent_studio_message(id), session_id TEXT NOT NULL UNIQUE
  ) STRICT;
  CREATE TABLE IF NOT EXISTS agent_studio_route_control (
    target_id TEXT PRIMARY KEY REFERENCES agent_studio_message(id), request_id TEXT NOT NULL UNIQUE REFERENCES agent_studio_message(id),
    kind TEXT NOT NULL CHECK (kind IN ('stop', 'redirect'))
  ) STRICT;
  CREATE TABLE IF NOT EXISTS agent_studio_session (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE, conversation_id TEXT NOT NULL, role TEXT NOT NULL, created_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS agent_studio_pending (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL CHECK (kind IN ('confirmation', 'question', 'blocked')),
    conversation_id TEXT NOT NULL,
    topic_id TEXT,
    message_id TEXT,
    task_id TEXT,
    requester TEXT NOT NULL,
    title TEXT NOT NULL,
    detail TEXT NOT NULL,
    options TEXT NOT NULL,
    accepts_text INTEGER NOT NULL CHECK (accepts_text IN (0, 1)),
    mobile TEXT NOT NULL CHECK (mobile IN ('card', 'topic', 'unsupported')),
    state TEXT NOT NULL CHECK (state IN ('pending', 'resolved', 'expired')),
    created_at INTEGER NOT NULL,
    answer TEXT,
    answered_by TEXT CHECK (answered_by IN ('gui', 'feishu')),
    guard_summary TEXT
  ) STRICT;
  CREATE INDEX IF NOT EXISTS agent_studio_pending_page ON agent_studio_pending((state = 'pending'), sequence);
  CREATE INDEX IF NOT EXISTS agent_studio_pending_room ON agent_studio_pending(conversation_id, sequence);
  CREATE TABLE IF NOT EXISTS agent_studio_feishu_binding (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    scope TEXT,
    generation INTEGER NOT NULL,
    cutover INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS agent_studio_feishu_outbox (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    generation INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('message', 'pending', 'pending-update')),
    message_id TEXT UNIQUE REFERENCES agent_studio_message(id),
    pending_id TEXT REFERENCES agent_studio_pending(id),
    parent_message_id TEXT,
    state TEXT NOT NULL CHECK (state IN ('queued', 'claimed', 'sent', 'unconfirmed')),
    remote_id TEXT,
    UNIQUE (pending_id, kind),
    CHECK ((kind = 'message') = (message_id IS NOT NULL) AND (kind = 'message') = (pending_id IS NULL)),
    CHECK ((state = 'sent') = (remote_id IS NOT NULL))
  ) STRICT;
  CREATE INDEX IF NOT EXISTS agent_studio_outbox_queue ON agent_studio_feishu_outbox(generation, sequence) WHERE state = 'queued';
  CREATE UNIQUE INDEX IF NOT EXISTS agent_studio_outbox_remote ON agent_studio_feishu_outbox(generation, remote_id)
    WHERE state = 'sent' AND kind <> 'pending-update';
`

// V2 关系图不变；旧 Host 不读取这些辅助索引，仍可打开并写入同一账本。
const SEGMENT_SCHEMA = `CREATE TABLE IF NOT EXISTS agent_studio_reply_segment (
  request_id TEXT NOT NULL REFERENCES agent_studio_message(id), step_key TEXT NOT NULL, segment_index INTEGER NOT NULL,
  message_id TEXT NOT NULL UNIQUE REFERENCES agent_studio_message(id), kind TEXT NOT NULL CHECK(kind IN ('progress','final')),
  source_session_id TEXT, source_event_seq INTEGER, PRIMARY KEY(request_id, step_key, segment_index)
) STRICT;`

const FEISHU_AUX_SCHEMA = `
  CREATE TABLE IF NOT EXISTS agent_studio_feishu_reaction (
    binding_generation INTEGER NOT NULL, studio_message_id TEXT NOT NULL REFERENCES agent_studio_message(id),
    remote_message_id TEXT NOT NULL, reaction_id TEXT NOT NULL, emoji TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('active', 'pending_delete')), attempts INTEGER NOT NULL CHECK(attempts >= 0),
    updated_at INTEGER NOT NULL, PRIMARY KEY(binding_generation, remote_message_id, reaction_id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS agent_studio_reaction_state ON agent_studio_feishu_reaction(binding_generation, state, updated_at);
  CREATE TABLE IF NOT EXISTS agent_studio_feishu_delivery_part (
    delivery_id TEXT NOT NULL REFERENCES agent_studio_feishu_outbox(id), studio_message_id TEXT NOT NULL REFERENCES agent_studio_message(id),
    part_index INTEGER NOT NULL CHECK(part_index >= 0), remote_id TEXT NOT NULL, PRIMARY KEY(delivery_id, part_index)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS agent_studio_part_remote ON agent_studio_feishu_delivery_part(remote_id);
`

// 展示偏好与回复链索引都是辅助结构；旧 Host 不读取它们，仍可打开同一账本。
const UI_SCHEMA = `
  CREATE TABLE IF NOT EXISTS agent_studio_ui_preference (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
  CREATE INDEX IF NOT EXISTS agent_studio_reply_link ON agent_studio_message(conversation_id, reply_to);
`
const UI_DEFAULTS: StudioUiPreferences = { showTopicRepliesInMain: true }

interface ReplySegment { index: number; text: string; kind: 'progress' | 'final' }
export const TASK_WRITE_PENDING_PREFIX = 'task-write:'

/** V2 的转发关系绑定到原始用户消息、目标项目消息及具体管理版本。 */
export const STUDIO_FORWARD_SCHEMA = `
  CREATE TABLE studio_project_forward (
    forward_id TEXT PRIMARY KEY,
    origin_conversation_id TEXT NOT NULL,
    origin_message_id TEXT NOT NULL UNIQUE REFERENCES agent_studio_message(id),
    origin_channel TEXT NOT NULL CHECK (origin_channel IN ('gui', 'feishu')),
    project_id TEXT NOT NULL REFERENCES studio_project(project_id),
    management_epoch INTEGER NOT NULL CHECK (management_epoch > 0),
    project_message_id TEXT NOT NULL UNIQUE REFERENCES agent_studio_message(id),
    status TEXT NOT NULL CHECK (status IN ('registered', 'running', 'delegated', 'delivered', 'failed', 'interrupted')),
    created_at INTEGER NOT NULL,
    FOREIGN KEY (project_id, management_epoch) REFERENCES studio_project_leader(project_id, management_epoch)
  ) STRICT;
  CREATE INDEX studio_project_forward_epoch ON studio_project_forward(project_id, management_epoch);
  CREATE TABLE studio_project_forward_notice (
    forward_id TEXT NOT NULL REFERENCES studio_project_forward(forward_id), notice_key TEXT NOT NULL,
    PRIMARY KEY (forward_id, notice_key)
  ) STRICT;
`

interface ForwardRow {
  forward_id: string; project_id: string; name: string; project_message_id: string; status: StudioForwardStatus;
  origin_message_id: string; origin_conversation_id: string; origin_channel: 'gui' | 'feishu'; management_epoch: number
}
interface ForwardRoute extends StudioForwardSummary { originMessageId: string; originConversationId: string; managementEpoch: number }
const FORWARD_SELECT = `SELECT f.*, p.name FROM studio_project_forward f JOIN studio_project p ON p.project_id = f.project_id`
const decodeForward = (row: ForwardRow): ForwardRoute => ({ forwardId: row.forward_id, projectId: row.project_id, projectName: row.name,
  projectMessageId: row.project_message_id, status: row.status, originMessageId: row.origin_message_id,
  originConversationId: row.origin_conversation_id, managementEpoch: row.management_epoch })

interface MessageRow {
  id: string
  sequence: number
  conversation_id: string
  role: StudioMessage['role']
  channel: StudioMessage['channel']
  text: string
  created_at: number
  topic_id: string | null
  reply_to: string | null
  quote_id: string | null
  quote_text: string | null
  reply_count: number
  status: StudioMessage['status'] | null
  error: string | null
  resolved_session_id: string | null
  resolved_event_seq: number | null
  artifacts: string | null
  output_task_id: string | null
  feishu_delivery: DeliveryState | null
  feishu_generation: number | null
}

interface TimelineScope { where: string; params: SQLInputValue[] }
interface TopicRow {
  id: string; last_seq: number; reply_count: number; root_role: StudioMessage['role']; root_text: string; root_created_at: number
  latest_id: string; latest_role: StudioMessage['role']; latest_text: string; latest_created_at: number; has_active: number; has_pending: number
}

interface PendingRow {
  sequence: number
  id: string
  kind: StudioPending['kind']
  conversation_id: string
  topic_id: string | null
  message_id: string | null
  task_id: string | null
  requester: string
  title: string
  detail: string
  guard_summary: string | null
  conflict_json: string | null
  options: string
  accepts_text: number
  mobile: StudioPending['mobile']
  state: StudioPending['state']
  created_at: number
  answer: string | null
  answered_by: StudioPending['answeredBy'] | null
}

interface SessionRow {
  sequence: number
  id: string
  conversation_id: string
  role: StudioSessionRecord['role']
  created_at: number
}

interface BindingRow { scope: string; generation: number; cutover: number }
interface DeliveryRow {
  id: string
  generation: number
  kind: StudioFeishuDelivery['kind']
  state: DeliveryState
  message_id: string | null
  remote_id: string | null
  pending_id: string | null
  parent_message_id: string | null
}
interface CandidateRow extends DeliveryRow { parent_remote: string | null; card_remote: string | null }

// Count topic descendants, not links from automatic responses on the main timeline.
const MESSAGES = `SELECT m.*, link.output_task_id, COALESCE(m.source_session_id, seg.source_session_id) AS resolved_session_id,
  COALESCE(m.source_event_seq, seg.source_event_seq) AS resolved_event_seq,
  (SELECT COUNT(*) FROM agent_studio_message child WHERE child.conversation_id = m.conversation_id AND child.topic_id = m.id) AS reply_count,
  (SELECT state FROM agent_studio_feishu_outbox WHERE message_id = m.id) AS feishu_delivery
  FROM agent_studio_message m LEFT JOIN agent_studio_reply_segment seg ON seg.message_id = m.id
    LEFT JOIN agent_studio_delivery_task link ON link.message_id = m.id`

function decodeMessage(row: MessageRow): StudioMessage {
  const delivery = row.feishu_delivery
  return {
    id: row.id, sequence: row.sequence, conversationId: row.conversation_id, role: row.role, channel: row.channel,
    text: row.text, createdAt: row.created_at, replyCount: row.reply_count,
    ...(row.topic_id !== null && { topicId: row.topic_id }),
    ...(row.reply_to !== null && { replyTo: row.reply_to }),
    ...(row.quote_id !== null && row.quote_text !== null && { quote: { messageId: row.quote_id, text: row.quote_text } }),
    ...(row.status && { status: row.status }),
    ...(row.error !== null && { error: row.error }),
    ...(row.resolved_session_id !== null && row.resolved_event_seq !== null && {
      source: { sessionId: row.resolved_session_id, eventSeq: row.resolved_event_seq },
    }),
    ...(row.artifacts !== null && { artifacts: JSON.parse(row.artifacts) as StudioArtifact[] }),
    ...(delivery !== null && { feishuDelivery: delivery === 'queued' || delivery === 'claimed' ? 'pending' : delivery }),
  }
}

function decodePending(row: PendingRow): StudioPending {
  return {
    id: row.id, kind: row.kind, conversationId: row.conversation_id, requester: row.requester,
    title: row.title, detail: row.detail, options: JSON.parse(row.options) as string[], acceptsText: row.accepts_text === 1,
    mobile: row.mobile, state: row.state, createdAt: row.created_at,
    ...(row.conflict_json ? { conflict: JSON.parse(row.conflict_json) as NonNullable<StudioPending['conflict']> } : {}),
    ...(row.guard_summary ? { guardSummary: row.guard_summary } : {}),
    ...(row.topic_id !== null && { topicId: row.topic_id }), ...(row.message_id !== null && { messageId: row.message_id }),
    ...(row.task_id !== null && { taskId: row.task_id }), ...(row.answer !== null && { answer: row.answer }),
    ...(row.answered_by && { answeredBy: row.answered_by }),
  }
}

function decodeSession(row: SessionRow): StudioSessionRecord {
  return { id: row.id, conversationId: row.conversation_id, role: studioRecordRole(row.role), createdAt: row.created_at }
}

function page<Row, Item>(rows: Row[], decode: (row: Row) => Item, cursor: (row: Row) => number, ascending = false): StudioPage<Item> {
  const items = rows.slice(0, STUDIO_PAGE_SIZE).map(decode)
  const boundary = rows.length > STUDIO_PAGE_SIZE ? rows[STUDIO_PAGE_SIZE - 1] : undefined
  return { items: ascending ? items.reverse() : items, ...(boundary !== undefined && { next: cursor(boundary) }) }
}

function requireId(value: string, field: string): void {
  if (typeof value !== 'string' || !value || !value.isWellFormed() || value.includes('\0')) throw new Error(`Invalid Studio ${field}`)
}

function requireTime(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid Studio ${field}`)
}

/** Capture a short prefix, without ending on half of a Unicode character. */
function quoteSnippet(text: string, limit = 280): string {
  const prefix = text.slice(0, limit)
  return prefix.isWellFormed() ? prefix : prefix.slice(0, -1)
}

/** 回复引用和话题列表只展示单行摘录。 */
const previewSnippet = (text: string): string => quoteSnippet(text.replace(/\s+/gu, ' ').trim(), 120)

/** 网页保留一条可直接回复的确认消息；它与飞书卡片及待处理列表是一项决定，而不是新请求。 */
function confirmationNotice(item: StudioPending): string {
  const guard = item.id.startsWith(GUARD_PENDING_PREFIX)
  const status = item.state === 'pending' ? '待你确认' : item.state === 'expired' ? '确认事项已失效'
    : guard ? `已处理：${item.answer ?? ''}` : item.answer === item.options[0] ? '已记录批准' : '已记录拒绝'
  const hint = item.state === 'pending' ? `\n\n${guard ? GUARD_PENDING_TEXT_HINT : '可直接回复本条消息说「批准」或「拒绝」。'}` : ''
  return `${status} · ${item.requester}\n${item.title}${item.detail ? `\n\n${item.detail}` : ''}${hint}`
    .slice(0, STUDIO_TEXT_LIMIT).toWellFormed()
}

/** Conversations and their outbox share the caller's connection, but own their synchronous write transactions. */
export class StudioStore {
  constructor(private readonly db: DatabaseSync, private readonly assertActive: () => void, private readonly unifiedSessions = false,
    private readonly assertReadable = assertActive, private readonly changed?: () => void, private readonly assets?: StudioAssetManager) {
    this.write(() => {
      if (!unifiedSessions) db.exec(STUDIO_SCHEMA)
      db.exec(SEGMENT_SCHEMA + FEISHU_AUX_SCHEMA + UI_SCHEMA)
      // 单独保存交付关联，保持已发布消息的原始列不变；没有明确任务来源的旧消息不建立关联。
      db.exec(`CREATE TABLE IF NOT EXISTS agent_studio_delivery_task (
        message_id TEXT PRIMARY KEY REFERENCES agent_studio_message(id), output_task_id TEXT NOT NULL) STRICT`)
      if (!db.prepare("SELECT 1 FROM pragma_table_info('agent_studio_pending') WHERE name = 'guard_summary'").get()) {
        db.exec('ALTER TABLE agent_studio_pending ADD COLUMN guard_summary TEXT')
      }
      if (!db.prepare("SELECT 1 FROM pragma_table_info('agent_studio_pending') WHERE name = 'conflict_json'").get()) {
        db.exec('ALTER TABLE agent_studio_pending ADD COLUMN conflict_json TEXT')
      }
      if (assets) db.exec(`CREATE TABLE IF NOT EXISTS studio_delivered_asset (
        message_id TEXT NOT NULL REFERENCES agent_studio_message(id), asset_id TEXT NOT NULL REFERENCES studio_asset(asset_id),
        PRIMARY KEY (message_id, asset_id)) STRICT`)
    }, false)
  }

  /** 技术字段仍由各自账本持有；历史待办及 RETURNING 返回的行同样补齐展示信息。 */
  private readonly decodePending = (row: PendingRow): StudioPending => {
    const item = decodePending(row)
    if (this.unifiedSessions && item.taskId) {
      const code = this.db.prepare('SELECT display_code FROM studio_task WHERE task_id = ?').get(item.taskId)?.display_code
      if (typeof code === 'string') item.taskDisplayCode = code
    }
    if (SELF_UPDATE_PENDING_ID.test(item.id) && this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='studio_self_update'").get()) {
      const raw = this.db.prepare('SELECT record FROM studio_self_update WHERE update_id = ?').get(item.id.split(':')[1]!)?.record
      if (typeof raw === 'string') {
        const record = updateRecordView(JSON.parse(raw) as StudioSelfUpdateRecord)
        if (record.pendingId === item.id) {
          item.selfUpdate = record
          // 旧确认正文含完整指纹；只在读取时替换已知模板，不改写历史消息或原授权记录。
          if (item.detail.startsWith('当前发布指纹：')) item.detail = formatUpdateConfirmation(record)
        }
      }
    }
    return item
  }

  private write<T>(operation: () => T, notify = true): T {
    this.assertActive()
    if (this.db.isTransaction) throw new Error('Studio mutations require a new transaction')
    this.db.exec('BEGIN IMMEDIATE')
    try {
      // Recheck ownership under the writer lock: another run may have taken over while BEGIN waited.
      this.assertActive()
      const result = operation()
      this.db.exec('COMMIT')
      if (notify) this.changed?.()
      return result
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      throw error
    }
  }

  assistantSession(): string | undefined {
    this.assertReadable()
    return this.db.prepare('SELECT session_id FROM agent_studio_assistant WHERE singleton = 1').get()?.session_id as string | undefined
  }

  setAssistantSession(sessionId: string): void {
    this.write(() => {
      requireId(sessionId, 'Assistant session ID')
      this.db.prepare(`INSERT INTO agent_studio_assistant VALUES (1, ?)
        ON CONFLICT(singleton) DO UPDATE SET session_id = excluded.session_id`).run(sessionId)
    })
  }

  settings(defaults: Pick<StudioSettings, 'assistant' | 'leader'>): StudioSettings {
    this.assertReadable()
    const row = this.db.prepare('SELECT revision, assistant, leader FROM agent_studio_settings WHERE singleton = 1').get()
    return row ? { revision: row.revision as number, assistant: JSON.parse(row.assistant as string) as StudioModel | null,
      leader: JSON.parse(row.leader as string) as StudioModel | null } : { ...defaults, revision: 0 }
  }

  /** Compare against revision zero until settings have actually been saved. */
  saveSettings(input: StudioSettings): StudioSettings {
    return this.write(() => {
      const current = this.db.prepare('SELECT revision FROM agent_studio_settings WHERE singleton = 1').get()?.revision as number | undefined
      if (input.revision !== (current ?? 0)) {
        throw new StudioStoreError('SETTINGS_CONFLICT', 'Studio settings revision conflict; reload settings and try again')
      }
      const revision = input.revision + 1
      requireTime(revision, 'settings revision')
      this.db.prepare(`INSERT INTO agent_studio_settings VALUES (1, ?, ?, ?) ON CONFLICT(singleton) DO UPDATE SET
        revision = excluded.revision, assistant = excluded.assistant, leader = excluded.leader`)
        .run(revision, JSON.stringify(input.assistant), JSON.stringify(input.leader))
      return { revision, assistant: input.assistant, leader: input.leader }
    })
  }

  /** 未保存或无法识别的偏好项使用缺省值。 */
  getUiPreferences(): StudioUiPreferences {
    this.assertReadable()
    const stored = new Map(this.db.prepare('SELECT key, value FROM agent_studio_ui_preference').all()
      .map(row => [String(row.key), JSON.parse(String(row.value)) as unknown]))
    const show = stored.get('showTopicRepliesInMain')
    return { showTopicRepliesInMain: typeof show === 'boolean' ? show : UI_DEFAULTS.showTopicRepliesInMain }
  }

  /** 只写入传入的项，不参与模型设置的 revision 比较。 */
  setUiPreferences(patch: Partial<StudioUiPreferences>): StudioUiPreferences {
    return this.write(() => {
      const upsert = this.db.prepare(`INSERT INTO agent_studio_ui_preference VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
      for (const key of Object.keys(UI_DEFAULTS) as (keyof StudioUiPreferences)[]) {
        const value = patch[key]
        if (value === undefined) continue
        if (typeof value !== typeof UI_DEFAULTS[key]) throw new Error('Invalid Studio UI preference')
        upsert.run(key, JSON.stringify(value))
      }
      return this.getUiPreferences()
    })
  }

  private deliveredAssets(messageId: string): StudioAssetSummary[] {
    if (!this.assets) return []
    return this.db.prepare('SELECT asset_id FROM studio_delivered_asset WHERE message_id=? ORDER BY rowid').all(messageId)
      .map(row => studioAssetSummary(this.assets!.get(String(row.asset_id))))
  }

  taskGuardApprovals(taskId: string): StudioGuardAuditSummary[] {
    this.assertReadable()
    return studioGuardAudits(this.db, [taskId], true).get(taskId) ?? []
  }

  private deliveryEvidence(taskIds: readonly string[]) {
    return { audits: studioGuardAudits(this.db, taskIds), receipts: studioDeliveryReceipts(this.db, taskIds) }
  }

  private deliveryFields(row: MessageRow, byTask?: ReturnType<StudioStore['deliveryEvidence']>) {
    if (!row.output_task_id) return {}
    const evidence = byTask ?? this.deliveryEvidence([row.output_task_id])
    const audits = evidence.audits.get(row.output_task_id) ?? [], receipt = evidence.receipts.get(row.output_task_id)
    const guardApprovals = audits.filter(item => item.decision === 'approve'), guardInterceptions = audits.filter(item => item.decision === 'deny')
    return { ...(receipt && { receipt }), ...(guardApprovals.length && { guardApprovals }), ...(guardInterceptions.length && { guardInterceptions }) }
  }

  private view(row: MessageRow, byTask?: ReturnType<StudioStore['deliveryEvidence']>): StudioMessage {
    const message = { ...decodeMessage(row), ...this.deliveryFields(row, byTask) }
    const assets = row.role === 'user' ? this.assets?.list({ messageId: row.id, direction: 'input' }).map(studioAssetSummary) : this.deliveredAssets(row.id)
    return assets?.length ? { ...message, assets } : message
  }

  /** Store a user message and any eligible outbound delivery as one operation. Retries cannot change either. */
  addUser(input: UserInput): { message: StudioMessage; created: boolean } {
    return this.write(() => {
      const { conversationId, channel, requestId, feishu } = input
      requireId(conversationId, 'conversation ID')
      const binding = this.binding()
      let duplicate: MessageRow | undefined
      if (channel === 'feishu') {
        if (!feishu || conversationId !== ASSISTANT_CONVERSATION || binding?.scope !== feishu.scope) {
          throw new Error('Studio Feishu input requires the active Assistant binding')
        }
        requireId(feishu.id, 'Feishu message ID')
        duplicate = this.db.prepare(`${MESSAGES} WHERE m.feishu_scope = ? AND m.feishu_id = ? AND m.channel = 'feishu'`)
          .get(feishu.scope, feishu.id) as unknown as MessageRow | undefined
      } else {
        if (channel !== 'gui' || feishu) throw new Error('Invalid Studio input channel')
        requireId(requestId, 'request ID')
        duplicate = this.db.prepare(`${MESSAGES} WHERE m.channel = 'gui' AND m.request_id = ?`).get(requestId) as unknown as MessageRow | undefined
      }
      if (duplicate) {
        if (duplicate.conversation_id !== conversationId) {
          throw new StudioStoreError('REQUEST_CONFLICT', 'Studio request ID already belongs to another conversation')
        }
        return { message: this.view(duplicate), created: false }
      }

      const createdAt = input.createdAt ?? Date.now()
      requireTime(createdAt, 'message timestamp')
      if ((!input.text.trim() && !input.assetIds?.length) || input.text.length > STUDIO_TEXT_LIMIT || !input.text.isWellFormed() || input.text.includes('\0')) {
        throw new Error('Studio message must contain valid, non-blank text within the text limit')
      }
      if (feishu) {
        if (!binding || createdAt <= binding.cutover) throw new Error('Studio Feishu message is not newer than the active binding')
        if (this.sentRemote(binding.generation, feishu.id) || this.deliveryPart(binding.generation, feishu.id)) throw new Error('Studio Feishu message ID already belongs to an outbound delivery')
        if (feishu.threadId !== undefined) requireId(feishu.threadId, 'Feishu thread ID')
      }

      // An explicit parent defines the topic. A known Feishu thread can also provide a root; a quote never does.
      const parent = input.replyTo === undefined
        ? feishu?.threadId === undefined || !binding ? undefined : this.threadRoot(binding.generation, feishu.threadId)
        : this.messageRow(input.replyTo, conversationId)
      if (input.replyTo !== undefined && !parent) {
        throw new StudioStoreError('REPLY_PARENT_NOT_FOUND', 'Studio reply parent not found in this conversation')
      }
      const quote = input.quoteId === undefined ? undefined : this.messageRow(input.quoteId, conversationId)
      if (input.quoteId !== undefined && !quote) throw new StudioStoreError('QUOTE_NOT_FOUND', 'Studio quote not found in this conversation')
      const id = randomUUID()
      this.db.prepare(`INSERT INTO agent_studio_message (id, conversation_id, role, channel, text, created_at, topic_id, reply_to,
        quote_id, quote_text, request_id, status, feishu_scope, feishu_id, feishu_thread_id, feishu_generation)
        VALUES (?, ?, 'user', ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?)`)
        .run(id, conversationId, channel, input.text, createdAt, parent?.topic_id ?? parent?.id ?? null, parent?.id ?? null,
          quote?.id ?? null, quote ? quoteSnippet(quote.text) : null, channel === 'gui' ? requestId : null,
          feishu?.scope ?? null, feishu?.id ?? null, feishu?.threadId ?? null, feishu ? binding!.generation : null)
      if (input.assetIds?.length) {
        if (!this.assets) throw new StudioError('STUDIO_ASSET_UNAVAILABLE', 'Asset storage is unavailable.', 503)
        for (const id of new Set(input.assetIds)) {
          const item = this.assets.get(id, { verify: true })
          if (item.direction !== 'input' || item.state !== 'available' || item.originChannel !== (channel === 'gui' ? 'web' : 'feishu')) {
            throw new StudioError('STUDIO_ASSET_BINDING', 'An attached asset is not an available input for this channel.', 409)
          }
        }
        this.assets.bindToMessage(input.assetIds, id, conversationId, conversationId === ASSISTANT_CONVERSATION ? null : conversationId)
      }
      if (channel === 'gui' && conversationId === ASSISTANT_CONVERSATION && binding && createdAt >= binding.cutover) {
        this.enqueue(binding.generation, 'message', id, null, parent?.id)
      }
      return { message: this.view(this.messageRow(id)!), created: true }
    })
  }

  /** 在同一事务写入确切项目输入、来源与收据，重复调用只读取原登记。 */
  registerForward(originMessageId: string, projectId: string, epoch: number, leaderSessionId: string) {
    return this.write(() => {
      const prior = this.forwardByOrigin(originMessageId)
      if (prior) {
        if (prior.projectId !== projectId) throw new StudioStoreError('REQUEST_CONFLICT', 'This request already belongs to a different Studio project.')
        return { forward: prior, message: this.message(projectId, prior.projectMessageId)!, created: false }
      }
      const origin = this.messageRow(originMessageId, ASSISTANT_CONVERSATION)
      if (origin?.role !== 'user' || (origin.channel !== 'gui' && origin.channel !== 'feishu') || origin.status !== 'running'
        || !this.db.prepare(`SELECT 1 FROM studio_project p JOIN studio_project_leader b USING(project_id, management_epoch)
          JOIN studio_session s ON s.session_id = b.session_id WHERE p.project_id = ? AND p.state = 'active'
          AND p.management_epoch = ? AND b.session_id = ? AND s.readonly_legacy = 0`).get(projectId, epoch, leaderSessionId)) {
        throw new StudioStoreError('REQUEST_CONFLICT', 'The Studio project or owner request changed. No new request was forwarded.')
      }
      const messageId = randomUUID(), forwardId = randomUUID(), now = Date.now()
      this.db.prepare(`INSERT INTO agent_studio_message (id, conversation_id, role, channel, text, created_at, status)
        VALUES (?, ?, 'user', 'studio', ?, ?, 'queued')`).run(messageId, projectId, origin.text, now)
      this.db.prepare(`INSERT INTO studio_project_forward VALUES (?, ?, ?, ?, ?, ?, ?, 'registered', ?)`)
        .run(forwardId, ASSISTANT_CONVERSATION, originMessageId, origin.channel, projectId, epoch, messageId, now)
      for (const asset of this.assets?.list({ messageId: originMessageId, direction: 'input' }) ?? []) {
        this.assets!.copyInput(asset.assetId, projectId, projectId, messageId)
      }
      const forward = this.forwardByOrigin(originMessageId)!
      this.forwardNoticeInTx(forward, 'accepted', `已受理登记到项目「${forward.projectName}」。追踪号：${forwardId}。结果会回到这里。`)
      return { forward, message: this.message(projectId, messageId)!, created: true }
    })
  }

  private readForward(field: 'origin_message_id' | 'project_message_id' | 'forward_id', id: string): ForwardRoute | undefined {
    this.assertReadable()
    if (!this.unifiedSessions) return
    const row = this.db.prepare(`${FORWARD_SELECT} WHERE f.${field} = ?`).get(id) as unknown as ForwardRow | undefined
    return row && decodeForward(row)
  }

  forwardByOrigin(id: string) { return this.readForward('origin_message_id', id) }
  forwardByProjectMessage(id: string) { return this.readForward('project_message_id', id) }
  forwardById(id: string) { return this.readForward('forward_id', id) }

  /** 仅镜像路由结果，与原入口回复和出箱认领共享原子提交。 */
  forwardNoticeInTx(route: ForwardRoute, key: string, text: string, status?: StudioForwardStatus, skipFeishu = false, outputTaskId?: string): boolean {
    this.requirePendingTransaction()
    if (!this.db.prepare(`INSERT INTO studio_project_forward_notice VALUES (?, ?) ON CONFLICT DO NOTHING`).run(route.forwardId, key).changes) return false
    if (status !== undefined) this.db.prepare(`UPDATE studio_project_forward SET status = ? WHERE forward_id = ?
      AND status IN ('registered', 'running', 'delegated')`).run(status, route.forwardId)
    this.addReplyInTx(route.originMessageId, text, undefined, undefined, false, { skipFeishu, forwardOrigin: true }, outputTaskId)
    return true
  }

  finishForward(projectMessageId: string, text: string, status: Extract<StudioForwardStatus, 'delivered' | 'failed' | 'interrupted'>): void {
    this.write(() => {
      const route = this.forwardByProjectMessage(projectMessageId)
      if (route && (route.status === 'running' || route.status === 'registered')) {
        this.forwardNoticeInTx(route, 'leader-final', `项目「${route.projectName}」｜受理 ${route.forwardId}\n${text}`, status)
      }
    })
  }

  /** 撤权事务同时冻结尚未完成的项目输入及原入口路由；旧会话的晚到结果不能覆盖它。 */
  interruptProjectInTx(projectId: string, epoch: number): void {
    this.requirePendingTransaction()
    this.db.prepare(`UPDATE agent_studio_message SET status = 'interrupted', error = 'Project authority changed.'
      WHERE conversation_id = ? AND role = 'user' AND status IN ('queued', 'running')`).run(projectId)
    const rows = this.db.prepare(`${FORWARD_SELECT} WHERE f.project_id = ? AND f.management_epoch = ?
      AND f.status IN ('registered', 'running', 'delegated')`).all(projectId, epoch) as unknown as ForwardRow[]
    for (const row of rows) {
      const route = decodeForward(row)
      this.forwardNoticeInTx(route, 'authority-ended', `项目「${route.projectName}」｜受理 ${route.forwardId}：项目管理权已变更，未完成的工作已中断。`, 'interrupted')
    }
  }

  message(conversationId: string, id: string): StudioMessage | undefined {
    this.assertReadable()
    const row = this.messageRow(id, conversationId)
    return row && this.view(row)
  }

  /** Fetch the newest matching page below the exclusive sequence, then display that page oldest first. */
  messages(conversationId: string, topicId?: string, before?: number): StudioPage<StudioMessage> {
    return this.messagePage('m.conversation_id = ? AND m.topic_id IS ?', [conversationId, topicId ?? null], before)
  }

  private messagePage(where: string, params: SQLInputValue[], before?: number): StudioPage<StudioMessage> {
    this.assertReadable()
    const rows = this.db.prepare(`${MESSAGES} WHERE ${where} ${before === undefined ? '' : 'AND m.sequence < ?'}
      ORDER BY m.sequence DESC LIMIT ?`).all(...params, ...(before === undefined ? [] : [before]), STUDIO_PAGE_SIZE + 1) as unknown as MessageRow[]
    const taskIds = rows.slice(0, STUDIO_PAGE_SIZE).flatMap(row => row.output_task_id ? [row.output_task_id] : [])
    const evidence = this.deliveryEvidence(taskIds)
    return page(rows, row => this.view(row, evidence), row => row.sequence, true)
  }

  /** 即使长轮次的原请求已经翻出最新页，也保留该时间线的工作态；不跨话题选择。 */
  activeMessage(conversationId: string, topicId?: string) {
    this.assertReadable()
    return this.db.prepare(`SELECT id, status FROM agent_studio_message WHERE conversation_id = ? AND topic_id IS ?
      AND role = 'user' AND status IN ('queued', 'running') ORDER BY (status = 'running') DESC, sequence DESC LIMIT 1`)
      .get(conversationId, topicId ?? null) as { id: string; status: 'queued' | 'running' } | undefined
  }

  /** 本页锚点保留所有决定；未锚定的项只在所属时间线等待处理时出现。
   * 主消息发起的确认会以原消息 id 作为话题坐标，因此即使锚点翻到了旧页，也属于主时间线。 */
  timelinePending(conversationId: string, topicId: string | undefined, messages: StudioMessage[]): StudioPending[] {
    this.assertReadable()
    const rows = this.db.prepare(`WITH anchors AS (SELECT value FROM json_each(?))
      SELECT p.* FROM agent_studio_pending p
      LEFT JOIN agent_studio_message m ON m.id = p.message_id AND m.conversation_id = p.conversation_id
      WHERE p.conversation_id = ? AND (p.id IN anchors OR p.message_id IN anchors OR (p.state = 'pending' AND
        (COALESCE(p.topic_id, m.topic_id) IS ? OR (? IS NULL AND p.topic_id = m.id AND m.topic_id IS NULL))))
      ORDER BY p.sequence`).all(JSON.stringify(messages.map(message => message.id)), conversationId, topicId ?? null, topicId ?? null) as unknown as PendingRow[]
    return rows.map(this.decodePending)
  }

  /** 话题页与默认主时间线沿用原查询；回复串与全量冒泡只是额外的读取视图，不改写入侧的 topicId / replyTo。
   * 顶层根的回复串收录直接回复和话题追问；话题内的根只收录直接回复。 */
  timeline({ conversationId, topicId, threadRootId, includeTopics, before }: StudioTimelineInput) {
    this.assertReadable()
    let scope: TimelineScope | undefined, pending: ((items: StudioMessage[]) => StudioPending[]) | undefined
    if (threadRootId !== undefined) {
      const root = this.messageRow(threadRootId, conversationId)
      if (!root) throw new Error('Studio reply thread root not found')
      const top = root.topic_id === null
      scope = top
        ? { where: 'm.conversation_id = ? AND m.id <> ? AND (m.reply_to = ? OR m.topic_id = ?)', params: [conversationId, threadRootId, threadRootId, threadRootId] }
        : { where: 'm.conversation_id = ? AND m.id <> ? AND m.reply_to = ?', params: [conversationId, threadRootId, threadRootId] }
      pending = items => this.scopedPending(conversationId, items, 'p.message_id = ? OR m.reply_to = ? OR (? AND (m.topic_id = ? OR (m.id IS NULL AND p.topic_id = ?)))',
        [threadRootId, threadRootId, Number(top), threadRootId, threadRootId])
    } else if (topicId === undefined && includeTopics) {
      scope = { where: 'm.conversation_id = ?', params: [conversationId] }
      pending = items => this.scopedPending(conversationId, items, '1', [])
    }
    const page = scope ? this.messagePage(scope.where, scope.params, before) : this.messages(conversationId, topicId, before)
    const active = before !== undefined ? undefined : (scope ? this.scopedActive(scope) : this.activeMessage(conversationId, topicId)) ?? null
    return { ...page, items: this.replyMeta(conversationId, page.items), ...(active !== undefined && { activeMessage: active }),
      pending: pending ? pending(page.items) : this.timelinePending(conversationId, topicId, page.items),
      ...(topicId === undefined && threadRootId === undefined && { topicCount: this.topicCount(conversationId) }) }
  }

  private scopedActive({ where, params }: TimelineScope) {
    return this.db.prepare(`SELECT m.id, m.status FROM agent_studio_message m WHERE ${where}
      AND m.role = 'user' AND m.status IN ('queued', 'running') ORDER BY (m.status = 'running') DESC, m.sequence DESC LIMIT 1`)
      .get(...params) as { id: string; status: 'queued' | 'running' } | undefined
  }

  /** 本页锚点保留所有决定；其余只收录仍待处理且属于该视图的项。逐行读取待办表，同一待办不会重复。 */
  private scopedPending(conversationId: string, messages: StudioMessage[], scope: string, params: SQLInputValue[]): StudioPending[] {
    const rows = this.db.prepare(`WITH anchors AS (SELECT value FROM json_each(?))
      SELECT p.* FROM agent_studio_pending p
      LEFT JOIN agent_studio_message m ON m.id = p.message_id AND m.conversation_id = p.conversation_id
      WHERE p.conversation_id = ? AND (p.id IN anchors OR p.message_id IN anchors OR (p.state = 'pending' AND (${scope})))
      ORDER BY p.sequence`).all(JSON.stringify(messages.map(message => message.id)), conversationId, ...params) as unknown as PendingRow[]
    return rows.map(this.decodePending)
  }

  /** 回复数同时计入直接回复与话题追问；只有话题内消息附带上级摘录。 */
  private replyMeta(conversationId: string, items: StudioMessage[]): StudioMessage[] {
    if (!items.length) return items
    const counts = new Map(this.db.prepare(`SELECT ids.value AS id, (SELECT COUNT(*) FROM agent_studio_message c WHERE c.conversation_id = ?
        AND c.id <> ids.value AND (c.reply_to = ids.value OR c.topic_id = ids.value)) AS count FROM json_each(?) ids`)
      .all(conversationId, JSON.stringify(items.map(item => item.id))).map(row => [String(row.id), Number(row.count)]))
    const parentIds = [...new Set(items.flatMap(item => item.topicId ? [item.replyTo ?? item.topicId] : []))]
    const parents = new Map(parentIds.length ? this.db.prepare(`SELECT id, role, text, topic_id FROM agent_studio_message
      WHERE conversation_id = ? AND id IN (SELECT value FROM json_each(?))`).all(conversationId, JSON.stringify(parentIds))
      .map(row => [String(row.id), row as unknown as Pick<MessageRow, 'id' | 'role' | 'text' | 'topic_id'>]) : [])
    return items.map(item => {
      const parent = item.topicId ? parents.get(item.replyTo ?? item.topicId) : undefined
      return { ...item, directReplyCount: counts.get(item.id) ?? 0, ...(parent && { replyPreview: { messageId: parent.id, role: parent.role,
        text: previewSnippet(parent.text), ...(parent.topic_id !== null && { topicId: parent.topic_id }) } }) }
    })
  }

  private topicCount(conversationId: string): number {
    return this.db.prepare('SELECT COUNT(DISTINCT topic_id) AS count FROM agent_studio_message WHERE conversation_id = ? AND topic_id IS NOT NULL')
      .get(conversationId)?.count as number
  }

  /** 只收录有话题追问的根消息，按最新追问倒序分页；游标是上一页末尾话题的最新追问序号。 */
  topics(conversationId: string, before?: number): StudioPage<StudioTopicSummary> & { total: number } {
    this.assertReadable()
    const rows = this.db.prepare(`WITH t AS (SELECT topic_id AS id, MAX(sequence) AS last_seq, COUNT(*) AS reply_count
        FROM agent_studio_message WHERE conversation_id = ? AND topic_id IS NOT NULL GROUP BY topic_id)
      SELECT t.id, t.last_seq, t.reply_count, r.role AS root_role, r.text AS root_text, r.created_at AS root_created_at,
        l.id AS latest_id, l.role AS latest_role, l.text AS latest_text, l.created_at AS latest_created_at,
        EXISTS (SELECT 1 FROM agent_studio_message a WHERE a.conversation_id = ? AND a.topic_id = t.id AND a.status IN ('queued', 'running')) AS has_active,
        EXISTS (SELECT 1 FROM agent_studio_pending p LEFT JOIN agent_studio_message pm ON pm.id = p.message_id AND pm.conversation_id = p.conversation_id
          WHERE p.conversation_id = ? AND p.state = 'pending' AND (pm.topic_id = t.id OR (pm.id IS NULL AND p.topic_id = t.id))) AS has_pending
      FROM t JOIN agent_studio_message r ON r.id = t.id JOIN agent_studio_message l ON l.sequence = t.last_seq
      ${before === undefined ? '' : 'WHERE t.last_seq < ?'} ORDER BY t.last_seq DESC LIMIT ?`)
      .all(conversationId, conversationId, conversationId, ...(before === undefined ? [] : [before]), STUDIO_TOPIC_PAGE_SIZE + 1) as unknown as TopicRow[]
    const items = rows.slice(0, STUDIO_TOPIC_PAGE_SIZE).map(row => ({
      topicId: row.id, conversationId, replyCount: row.reply_count, lastActivityAt: row.latest_created_at,
      root: { id: row.id, role: row.root_role, text: previewSnippet(row.root_text), createdAt: row.root_created_at },
      latestReply: { id: row.latest_id, role: row.latest_role, text: previewSnippet(row.latest_text), createdAt: row.latest_created_at },
      hasActive: row.has_active === 1, hasPending: row.has_pending === 1,
    }))
    const boundary = rows.length > STUDIO_TOPIC_PAGE_SIZE ? rows[STUDIO_TOPIC_PAGE_SIZE - 1] : undefined
    return { items, ...(boundary !== undefined && { next: boundary.last_seq }), total: this.topicCount(conversationId) }
  }

  startMessage(id: string, sessionId: string, parallel = false): void {
    this.write(() => {
      requireId(sessionId, 'run session ID')
      const { changes } = this.db.prepare(`UPDATE agent_studio_message SET status = 'running', run_session_id = ?
        WHERE id = ? AND status = 'queued'`).run(sessionId, id)
      if (!changes) throw new StudioStoreError('MESSAGE_STATUS_CONFLICT', 'Studio message is not queued')
      if (this.unifiedSessions) this.db.prepare("UPDATE studio_project_forward SET status = 'running' WHERE project_message_id = ? AND status = 'registered'").run(id)
      // 并行 Session 只拥有这条在途输入，不替换 Assistant 的主 Session 指针或取得历史输入的权限。
      if (parallel) this.db.prepare('INSERT INTO agent_studio_parallel_turn VALUES (?, ?)').run(id, sessionId)
    })
  }

  /** 将确切的较新用户指令登记到被控制的原轮次，拒绝跨对话、重放和已知迟到的控制。 */
  recordRouteControl(targetId: string, requestId: string, kind: 'stop' | 'redirect'): boolean {
    return this.write(() => this.db.prepare(`INSERT INTO agent_studio_route_control (target_id, request_id, kind)
      SELECT t.id, s.id, ? FROM agent_studio_message t JOIN agent_studio_message s ON s.id = ?
      WHERE t.id = ? AND s.conversation_id = t.conversation_id AND s.role = 'user' AND t.role = 'user'
        AND s.sequence > t.sequence AND s.created_at >= t.created_at ON CONFLICT DO NOTHING`)
      .run(kind, requestId, targetId).changes === 1)
  }

  routeControlled(id: string): boolean {
    this.assertReadable()
    return !!this.db.prepare('SELECT 1 FROM agent_studio_route_control WHERE target_id = ?').get(id)
  }

  /** Bind native provenance once; recording it after completion is allowed, but changing it is not. */
  recordMessageSource(id: string, source: StudioSource): void {
    this.write(() => {
      this.validateSource(source)
      const current = this.db.prepare(`SELECT source_session_id, source_event_seq FROM agent_studio_message WHERE id = ? AND role = 'user'`).get(id)
      if (!current) throw new Error('Studio user message not found')
      if (current.source_session_id === source.sessionId && current.source_event_seq === source.eventSeq) return
      if (current.source_session_id !== null || this.messageBySource(source)) throw new Error('Studio message source already bound')
      this.db.prepare('UPDATE agent_studio_message SET source_session_id = ?, source_event_seq = ? WHERE id = ?')
        .run(source.sessionId, source.eventSeq, id)
    })
  }

  finishMessage(id: string, status: TerminalMessage, error?: string): void {
    this.write(() => {
      if (status !== 'completed' && status !== 'failed' && status !== 'interrupted') throw new Error('Invalid Studio terminal status')
      const { changes } = this.db.prepare(`UPDATE agent_studio_message SET status = ?, error = ? WHERE id = ? AND status IN ('queued', 'running')`)
        .run(status, error ?? null, id)
      if (!changes) throw new StudioStoreError('MESSAGE_STATUS_CONFLICT', 'Studio message is not live')
    })
  }

  /** 只结算仍在运行的轮次；中断状态、一次性回复和出箱同事务写入。已发终态/控制回复或由所有者改向/停止的不再提醒。 */
  interruptTurn(id: string, notify: boolean): void {
    this.write(() => {
      if (!this.db.prepare(`UPDATE agent_studio_message SET status = 'interrupted', error = 'The Studio turn was interrupted.'
        WHERE id = ? AND status = 'running'`).run(id).changes) return
      if (notify) this.notifyInterruptionInTx(id)
    })
  }

  private hasTerminalReply(id: string): boolean {
    // 未登记分段的旧版回复、宿主控制回执和确认通知都保留原有抑制行为。
    return !!this.db.prepare(`SELECT 1 FROM agent_studio_message m WHERE m.reply_to = ? AND m.role <> 'user'
      AND NOT EXISTS (SELECT 1 FROM agent_studio_reply_segment s WHERE s.message_id = m.id AND s.kind = 'progress') LIMIT 1`).get(id)
  }

  private notifyInterruptionInTx(id: string): void {
    if (this.routeControlled(id) || this.hasTerminalReply(id)) return
    // 直接项目对话只发这一条宿主中断通知，不镜像模型正文；转发输入另有原入口回执，不额外广播。
    const direct = this.db.prepare("SELECT 1 FROM agent_studio_message WHERE id = ? AND channel <> 'studio'").get(id)
    this.addReplyInTx(id, '本轮处理已中断，请核查状态或重试。', undefined, undefined, !!direct)
  }

  /** 已有进度不能充当失败结果；状态与失败通知同事务提交，重放不会重新通知。 */
  failTurn(id: string, text: string): void {
    this.write(() => {
      if (this.db.prepare(`UPDATE agent_studio_message SET status = 'failed', error = ?
        WHERE id = ? AND status IN ('queued', 'running')`).run(text, id).changes && !this.routeControlled(id) && !this.hasTerminalReply(id)) {
        this.addReplyInTx(id, text)
      }
    })
  }

  /** 以步号（无步号则用原生事件序号）和块下标认领正文，而非依赖重试可能改写的文本。
   * 同一原生事件可对应多个回复，因此逐段来源放在辅助表，不改 V2 主消息的唯一约束。 */
  publishSegments(requestId: string, stepKey: string, segments: readonly ReplySegment[], source?: StudioSource): void {
    if (!segments.length) return
    this.write(() => {
      if (source) this.validateSource(source)
      const parent = this.db.prepare('SELECT status FROM agent_studio_message WHERE id = ?').get(requestId)
      if (parent?.status !== 'running' || this.routeControlled(requestId)) return
      // 升级前的 V2 事件可能已经整条投递；重放不能再补一份分段版。
      if (source && this.messageBySource(source)) return
      const read = this.db.prepare(`SELECT s.message_id, s.kind, m.text FROM agent_studio_reply_segment s
        JOIN agent_studio_message m ON m.id = s.message_id WHERE s.request_id = ? AND s.step_key = ? AND s.segment_index = ?`)
      for (const { index, text, kind } of segments) {
        requireTime(index, 'segment index')
        let key = stepKey, prior = read.get(requestId, key, index)
        if (source && kind === 'final' && prior?.kind === 'progress' && prior.text !== text) {
          // 重试可能把「进度 → 思考」改成同一下标的单块最终答案；保留已投递进度，另认领本步唯一的终态修正。
          key += ':final'; prior = read.get(requestId, key, index)
        }
        if (prior) {
          // 已交付块不可撤回。重试改写同一位置时既不重发，也不给旧文本挂上不实的原生来源。
          if (source && prior.text === text) this.db.prepare(`UPDATE agent_studio_reply_segment SET kind = ?, source_session_id = ?, source_event_seq = ?
            WHERE message_id = ? AND source_event_seq IS NULL`).run(kind, source.sessionId, source.eventSeq, prior.message_id!)
          continue
        }
        const reply = this.addReplyInTx(requestId, text)
        this.db.prepare(`INSERT INTO agent_studio_reply_segment VALUES (?, ?, ?, ?, ?, ?, ?)`)
          .run(requestId, key, index, reply.id, kind, source?.sessionId ?? null, source?.eventSeq ?? null)
      }
    })
  }

  /** 原生前台结束后，只有仍归属这条请求的受管工作可保留并行 Session，直到实际清理。 */
  endParallelTurn(id: string): void {
    this.write(() => this.db.prepare('DELETE FROM agent_studio_parallel_turn WHERE request_id = ?').run(id))
  }

  /** Use the Studio input for addressing, not the Session that supplied the new native output. */
  addReply(requestMessageId: string, text: string, source?: StudioSource, artifacts?: StudioArtifact[], projectReceipt = false, outputTaskId?: string): StudioMessage {
    return this.write(() => this.addReplyInTx(requestMessageId, text, source, artifacts, projectReceipt, undefined, outputTaskId))
  }

  private addReplyInTx(requestMessageId: string, text: string, source?: StudioSource, artifacts?: StudioArtifact[], projectReceipt = false,
    delivery?: { skipFeishu: boolean; forwardOrigin: boolean }, outputTaskId?: string): StudioMessage {
    const request = this.messageRow(requestMessageId)
    if (request?.role !== 'user') throw new Error('Studio input message not found')
    if (source) {
      this.validateSource(source)
      const duplicate = this.messageBySource(source)
      if (duplicate) {
        if (duplicate.role === 'user' || duplicate.reply_to !== request.id) throw new Error('Studio reply source already belongs to another message')
        return this.view(duplicate)
      }
    }
    const id = randomUUID()
    const createdAt = Date.now()
    const assistant = request.conversation_id === ASSISTANT_CONVERSATION
    this.db.prepare(`INSERT INTO agent_studio_message (id, conversation_id, role, channel, text, created_at, topic_id, reply_to,
      source_session_id, source_event_seq, artifacts) VALUES (?, ?, ?, 'studio', ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, request.conversation_id, assistant ? 'assistant' : 'leader', text, createdAt, request.topic_id, request.id,
        source?.sessionId ?? null, source?.eventSeq ?? null, artifacts === undefined ? null : JSON.stringify(artifacts))
    if (outputTaskId) this.db.prepare('INSERT INTO agent_studio_delivery_task (message_id, output_task_id) VALUES (?, ?)').run(id, outputTaskId)
    if (outputTaskId && this.assets) this.db.prepare(`INSERT OR IGNORE INTO studio_delivered_asset
      SELECT ?, a.asset_id FROM studio_asset a JOIN studio_task t USING(task_id) WHERE a.task_id=? AND t.status='delivered' AND a.direction='output'`)
      .run(id, outputTaskId)
    const binding = (assistant || projectReceipt) && text.trim() ? this.binding() : undefined
    // 项目原对话不镜像；只有宿主生成的执行收据可以独立投递，不猜测原消息在飞书的坐标。
    if (!delivery?.skipFeishu && binding && createdAt >= binding.cutover) {
      if (!delivery?.forwardOrigin) this.enqueue(binding.generation, 'message', id, null, assistant ? request.id : undefined)
      // 转发回执随原请求的飞书坐标投递；Web 原请求没有本代出箱锚点时，只留在 Web。
      else if (request.channel === 'gui') {
        const anchor = this.db.prepare("SELECT 1 FROM agent_studio_feishu_outbox WHERE generation = ? AND kind = 'message' AND message_id = ?")
          .get(binding.generation, request.id)
        if (anchor) this.enqueue(binding.generation, 'message', id, null, request.id)
      } else if (request.feishu_generation === binding.generation) this.enqueue(binding.generation, 'message', id, null, request.id)
    }
    return this.view(this.messageRow(id)!)
  }

  /** 在调用方事务内写入一条独立的 Assistant 主动通知，并按当前飞书绑定入队投递。 */
  addAssistantNoticeInTx(text: string): StudioMessage {
    this.requirePendingTransaction()
    const id = randomUUID()
    const createdAt = Date.now()
    this.db.prepare(`INSERT INTO agent_studio_message (id, conversation_id, role, channel, text, created_at)
      VALUES (?, ?, 'assistant', 'studio', ?, ?)`).run(id, ASSISTANT_CONVERSATION, text, createdAt)
    const binding = text.trim() ? this.binding() : undefined
    if (binding && createdAt >= binding.cutover) this.enqueue(binding.generation, 'message', id, null)
    return decodeMessage(this.messageRow(id)!)
  }

  /** Recover only known facts: live turns stopped, old native prompts cannot grant consent, and claimed sends may have happened. */
  recover(): void {
    this.write(() => {
      const interrupted = this.db.prepare(`UPDATE agent_studio_message SET status = 'interrupted' WHERE status IN ('queued', 'running')
        RETURNING id, channel`).all()
      for (const row of interrupted) {
        // 转发到项目的系统输入仍由下面的原路通知处理；直接对话沿用运行中断的同一判定。
        if (row.channel !== 'studio') this.notifyInterruptionInTx(String(row.id))
      }
      this.db.exec(`DELETE FROM agent_studio_parallel_turn;
        UPDATE agent_studio_feishu_outbox SET state = 'unconfirmed' WHERE state = 'claimed'`)
      if (this.unifiedSessions) {
        const arms = this.db.prepare(`${FORWARD_SELECT} WHERE f.status IN ('registered', 'running') OR (f.status = 'delegated'
          AND EXISTS (SELECT 1 FROM studio_task t WHERE t.source_message_id = 'agent-studio-owner:' || f.project_message_id
            AND t.project_id = f.project_id AND t.status = 'interrupted'))`).all() as unknown as ForwardRow[]
        for (const row of arms) {
          const route = decodeForward(row)
          this.forwardNoticeInTx(route, 'host-ended', `项目「${route.projectName}」｜受理 ${route.forwardId}：宿主重启，未完成的工作已中断，未自动重跑。`, 'interrupted')
        }
      }
      const expired = this.db.prepare(`UPDATE agent_studio_pending SET state = 'expired', answer = NULL, answered_by = NULL
        WHERE state = 'pending' AND kind IN ('confirmation', 'question') RETURNING *`).all() as unknown as PendingRow[]
      for (const row of expired) {
        this.updateConfirmationNotice(this.decodePending(row))
        this.enqueuePendingUpdate(row.id)
      }
    })
  }

  /** A Session may be rediscovered, but it cannot be reassigned to a different conversation or role. */
  registerSession(record: StudioSessionRecord): void {
    this.write(() => {
      requireId(record.id, 'session ID')
      requireId(record.conversationId, 'conversation ID')
      requireTime(record.createdAt, 'session timestamp')
      const existing = this.sessionRow(record.id)
      if (existing) {
        if (existing.conversation_id !== record.conversationId || existing.role !== record.role) {
          throw new Error('Studio session already registered with a different conversation or role')
        }
        return
      }
      this.db.prepare('INSERT INTO agent_studio_session (id, conversation_id, role, created_at) VALUES (?, ?, ?, ?)')
        .run(record.id, record.conversationId, record.role, record.createdAt)
    })
  }

  session(id: string): StudioSessionRecord | undefined {
    this.assertReadable()
    if (this.unifiedSessions) return studioSession(this.db, id)
    const row = this.sessionRow(id)
    return row && decodeSession(row)
  }

  records(query?: string, before?: number): StudioPage<StudioSessionRecord> {
    this.assertReadable()
    if (this.unifiedSessions) return studioRecords(this.db, query, before)
    const match = query?.trim().toLowerCase() ?? ''
    const rows = this.db.prepare(`SELECT * FROM agent_studio_session WHERE
      (? = '' OR instr(lower(id), ?) > 0 OR instr(lower(conversation_id), ?) > 0 OR instr(lower(role), ?) > 0)
      ${before === undefined ? '' : 'AND sequence < ?'} ORDER BY sequence DESC LIMIT ?`)
      .all(match, match, match, match, ...(before === undefined ? [] : [before]), STUDIO_PAGE_SIZE + 1) as unknown as SessionRow[]
    return page(rows, decodeSession, row => row.sequence)
  }

  /** 同一待办重复创建时返回原记录，包括已保存的 Guard 风险说明。 */
  createPending(item: StudioPendingInput): StudioPending { return this.write(() => this.addPendingInTx(item)) }

  addPending(item: StudioPending): StudioPending { return this.createPending(item) }

  /** 加入调用方的事务，使 Web 待办、会话通知与飞书出箱共享提交点；守卫应在调用前独立提交撤权。 */
  addPendingInTx(item: StudioPending): StudioPending {
    this.requirePendingTransaction()
    requireId(item.id, 'pending item ID')
    requireId(item.conversationId, 'conversation ID')
    const existing = this.pendingRow(item.id)
    if (existing) {
      if (existing.conversation_id !== item.conversationId) throw new Error('Studio pending item already belongs to another conversation')
      if (existing.state === 'pending' && existing.kind === 'blocked' && item.conflict && !existing.conflict_json) {
        this.db.prepare(`UPDATE agent_studio_pending SET conflict_json=?, title=?, detail=?, options=?, mobile=?, accepts_text=0 WHERE id=?`)
          .run(JSON.stringify(item.conflict), item.title, item.detail, JSON.stringify(item.options), item.mobile, item.id)
        this.enqueuePendingUpdate(item.id)
        return this.decodePending(this.pendingRow(item.id)!)
      }
      return this.decodePending(existing)
    }
    requireTime(item.createdAt, 'pending item timestamp')
    this.db.prepare(`INSERT INTO agent_studio_pending (id, kind, conversation_id, topic_id, message_id, task_id, requester,
      title, detail, guard_summary, conflict_json, options, accepts_text, mobile, state, created_at, answer, answered_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(item.id, item.kind, item.conversationId, item.topicId ?? null, item.messageId ?? null, item.taskId ?? null, item.requester,
        item.title, item.detail, item.guardSummary || null, item.conflict ? JSON.stringify(item.conflict) : null, JSON.stringify(item.options), Number(item.acceptsText), item.mobile, item.state, item.createdAt,
        item.answer ?? null, item.answeredBy ?? null)
    if (item.kind === 'confirmation' && item.messageId) {
      const request = this.messageRow(item.messageId, item.conversationId)
      // 设置页没有用户消息，用待办本身作 Assistant 主时间线的稳定锚点；飞书只投一张确认卡。
      const standalone = item.id === item.messageId && item.conversationId === ASSISTANT_CONVERSATION && SELF_UPDATE_PENDING_ID.test(item.id)
      if (request?.role === 'user' || standalone) this.db.prepare(`INSERT INTO agent_studio_message
        (id, conversation_id, role, channel, text, created_at, topic_id, reply_to) VALUES (?, ?, ?, 'studio', ?, ?, ?, ?)`)
        .run(item.id, item.conversationId, item.conversationId === ASSISTANT_CONVERSATION ? 'assistant' : 'leader',
          confirmationNotice(item), item.createdAt, request?.topic_id ?? null, request?.id ?? null)
    }
    const binding = this.binding()
    if (binding && item.createdAt >= binding.cutover) {
      // 重要确认和实际阻塞必须在私聊主聊天可见，不依赖原话题或其投递回执。
      const parent = item.kind === 'question' && item.conversationId === ASSISTANT_CONVERSATION ? item.messageId ?? item.topicId : undefined
      this.enqueue(binding.generation, 'pending', null, item.id, parent)
    }
    return this.decodePending(this.pendingRow(item.id)!)
  }

  pendingItem(id: string): StudioPending | undefined {
    this.assertReadable()
    const row = this.pendingRow(id)
    return row && this.decodePending(row)
  }

  /** 文字确认必须找全当前候选，不能因为分页截断就把多个匹配误判成唯一。 */
  openConfirmations(): StudioPending[] {
    this.assertReadable()
    return (this.db.prepare(`SELECT * FROM agent_studio_pending WHERE state = 'pending' AND kind = 'confirmation'
      ORDER BY sequence DESC`).all() as unknown as PendingRow[]).map(this.decodePending)
  }

  recentDecisions(): StudioPending[] {
    this.assertReadable()
    return (this.db.prepare(`SELECT * FROM agent_studio_pending WHERE state <> 'pending' AND kind = 'confirmation'
      ORDER BY sequence DESC LIMIT ?`).all(STUDIO_PAGE_SIZE) as unknown as PendingRow[]).map(this.decodePending)
  }

  feishuOutboxBusy(): boolean {
    this.assertReadable()
    const binding = this.binding()
    return !!binding && !!this.db.prepare(`SELECT 1 FROM agent_studio_feishu_outbox
      WHERE generation = ? AND state IN ('queued', 'claimed') LIMIT 1`).get(binding.generation)
  }

  pendingCount(): number {
    this.assertReadable()
    return this.db.prepare("SELECT COUNT(*) AS count FROM agent_studio_pending WHERE (state = 'pending') = 1").get()?.count as number
  }

  /** Expose only active durable blockers for reconciliation against the owning domain ledger. */
  openBlockers(): StudioPending[] {
    this.assertReadable()
    const rows = this.db.prepare(`SELECT * FROM agent_studio_pending WHERE kind = 'blocked' AND (state = 'pending') = 1
      ORDER BY sequence DESC`).all() as unknown as PendingRow[]
    return rows.map(this.decodePending)
  }

  /** Pack priority in the low bit so a cursor can cross into history even if the boundary item was just settled. */
  pending(before?: number): StudioPage<StudioPending> {
    this.assertReadable()
    const rows = this.db.prepare(`SELECT * FROM agent_studio_pending
      ${before === undefined ? '' : "WHERE ((state = 'pending'), sequence) < (?, ?)"}
      ORDER BY (state = 'pending') DESC, sequence DESC LIMIT ?`)
      .all(...(before === undefined ? [] : [before % 2, Math.floor(before / 2)]), STUDIO_PAGE_SIZE + 1) as unknown as PendingRow[]
    return page(rows, this.decodePending, row => row.sequence * 2 + Number(row.state === 'pending'))
  }

  settlePending(id: string, status: PendingDecision, answer?: string, answeredBy?: StudioPending['answeredBy']): StudioPending | undefined {
    return this.write(() => this.settleTaskPendingInTx(id, status, answer, answeredBy))
  }

  /** 只在外层事务中结算；状态及 Web 通知、飞书更新要么一起生效，要么一起回滚。 */
  settleTaskPendingInTx(id: string, status: PendingDecision, answer?: string, answeredBy?: StudioPending['answeredBy']): StudioPending | undefined {
    this.requirePendingTransaction()
    if (status !== 'resolved' && status !== 'expired') throw new Error('Invalid Studio pending decision')
    const row = this.db.prepare(`UPDATE agent_studio_pending SET state = ?, answer = ?, answered_by = ?
      WHERE id = ? AND state = 'pending' RETURNING *`).get(status, answer ?? null, answeredBy ?? null, id) as unknown as PendingRow | undefined
    if (!row) return undefined
    const item = this.decodePending(row)
    this.updateConfirmationNotice(item)
    this.enqueuePendingUpdate(id)
    return item
  }

  /** 停止任务或项目换权时，旧守卫待办与任务授权同时过期。 */
  expireGuardInterceptionsInTx(taskId?: string): void {
    this.requirePendingTransaction()
    const rows = this.db.prepare(`SELECT id FROM agent_studio_pending WHERE state = 'pending'
      AND substr(id, 1, ?) = ? AND (? IS NULL OR task_id = ?)`)
      .all(GUARD_PENDING_PREFIX.length, GUARD_PENDING_PREFIX, taskId ?? null, taskId ?? null)
    for (const row of rows) this.settleTaskPendingInTx(String(row.id), 'expired')
  }

  /** 任务撤权时，初始写入确认与守卫确认同步失效。 */
  expireTaskConfirmationsInTx(taskId: string): void {
    this.requirePendingTransaction()
    const rows = this.db.prepare(`SELECT id FROM agent_studio_pending WHERE state = 'pending' AND kind = 'confirmation' AND task_id = ?`).all(taskId)
    for (const row of rows) this.settleTaskPendingInTx(String(row.id), 'expired')
  }

  private requirePendingTransaction(): void {
    this.assertActive()
    if (!this.db.isTransaction) throw new Error('Studio pending mutations require an active transaction')
  }

  private updateConfirmationNotice(item: StudioPending): void {
    if (item.kind === 'confirmation') this.db.prepare("UPDATE agent_studio_message SET text = ? WHERE id = ? AND channel = 'studio'")
      .run(confirmationNotice(item), item.id)
  }

  /** Reconnecting the same scope preserves its cutover. A changed or rebound scope starts a fresh delivery generation. */
  activateFeishu(scope: string, now: number): number {
    return this.write(() => {
      requireId(scope, 'Feishu scope')
      requireTime(now, 'Feishu cutover')
      const current = this.binding()
      if (current?.scope === scope) return current.cutover
      if (current) this.retireFeishuGeneration(current.generation)
      this.db.prepare(`INSERT INTO agent_studio_feishu_binding VALUES (1, ?, 1, ?) ON CONFLICT(singleton) DO UPDATE SET
        scope = excluded.scope, generation = agent_studio_feishu_binding.generation + 1, cutover = excluded.cutover`).run(scope, now)
      return now
    })
  }

  /** With Feishu disabled or a different scope configured, retire the active binding before accepting new work. */
  deactivateFeishu(scopeToKeep?: string): void {
    this.write(() => {
      const current = this.binding()
      if (!current || current.scope === scopeToKeep) return
      this.retireFeishuGeneration(current.generation)
      // Retain the generation counter while unbound so re-enabling the same scope cannot resurrect old mappings.
      this.db.exec('UPDATE agent_studio_feishu_binding SET scope = NULL WHERE singleton = 1')
    })
  }

  /** 状态只能查询当前绑定代的已登记入站消息，不能把机器人出站消息当成用户原文。 */
  feishuInput(scope: string, remoteId: string): StudioMessage | undefined {
    this.assertReadable()
    const binding = this.binding(scope)
    const id = binding && this.inboundId(binding.generation, remoteId)
    return id ? this.message(ASSISTANT_CONVERSATION, id) : undefined
  }

  feishuCutover(scope: string): number | undefined { this.assertReadable(); return this.binding(scope)?.cutover }

  feishuBindingGeneration(scope: string): number | undefined { this.assertReadable(); return this.binding(scope)?.generation }

  /** 每个真实贴出的 reaction 都需保存。相同回执幂等，不能用重送的 active 覆盖已经登记的清理意图。 */
  upsertFeishuReaction(input: NewFeishuReaction): boolean {
    return this.write(() => {
      const { bindingGeneration, studioMessageId, remoteMessageId, reactionId, emoji } = input
      requireId(reactionId, 'reaction ID'); requireId(emoji, 'reaction emoji')
      if (this.binding()?.generation !== bindingGeneration || this.feishuMessageRow(bindingGeneration, remoteMessageId)?.id !== studioMessageId) return false
      this.db.prepare(`INSERT INTO agent_studio_feishu_reaction VALUES (?, ?, ?, ?, ?, 'active', 0, ?)
        ON CONFLICT(binding_generation, remote_message_id, reaction_id) DO NOTHING`)
        .run(bindingGeneration, studioMessageId, remoteMessageId, reactionId, emoji, Date.now())
      return !!this.db.prepare(`SELECT 1 FROM agent_studio_feishu_reaction WHERE binding_generation = ? AND remote_message_id = ?
        AND reaction_id = ? AND studio_message_id = ? AND emoji = ?`).get(bindingGeneration, remoteMessageId, reactionId, studioMessageId, emoji)
    }, false)
  }

  markFeishuReactionPendingDelete(key: FeishuReactionKey): boolean {
    return this.write(() => !!this.db.prepare(`UPDATE agent_studio_feishu_reaction SET state = 'pending_delete', updated_at = ?
      WHERE binding_generation = ? AND remote_message_id = ? AND reaction_id = ? AND state = 'active'`)
      .run(Date.now(), key.bindingGeneration, key.remoteMessageId, key.reactionId).changes, false)
  }

  recordFeishuReactionAttempt(key: FeishuReactionKey): boolean {
    return this.write(() => !!this.db.prepare(`UPDATE agent_studio_feishu_reaction SET attempts = attempts + 1, updated_at = ?
      WHERE binding_generation = ? AND remote_message_id = ? AND reaction_id = ? AND state = 'pending_delete'`)
      .run(Date.now(), key.bindingGeneration, key.remoteMessageId, key.reactionId).changes, false)
  }

  removeFeishuReaction(key: FeishuReactionKey): boolean {
    return this.write(() => !!this.db.prepare(`DELETE FROM agent_studio_feishu_reaction WHERE binding_generation = ?
      AND remote_message_id = ? AND reaction_id = ? AND state = 'pending_delete'`).run(key.bindingGeneration, key.remoteMessageId, key.reactionId).changes, false)
  }

  private listFeishuReactions(generation: number, state: StudioFeishuReaction['state']): StudioFeishuReaction[] {
    this.assertReadable()
    return this.db.prepare(`SELECT binding_generation AS bindingGeneration, studio_message_id AS studioMessageId,
      remote_message_id AS remoteMessageId, reaction_id AS reactionId, emoji, state, attempts, updated_at AS updatedAt
      FROM agent_studio_feishu_reaction WHERE binding_generation = ? AND state = ? ORDER BY updated_at, rowid`)
      .all(generation, state) as unknown as StudioFeishuReaction[]
  }

  listActiveFeishuReactions(generation: number): StudioFeishuReaction[] { return this.listFeishuReactions(generation, 'active') }
  listPendingDeleteFeishuReactions(generation: number): StudioFeishuReaction[] { return this.listFeishuReactions(generation, 'pending_delete') }

  /** 收到每片的确切回执即登记，索引从 0 开始；Studio 消息和绑定代由出箱认领决定，而非调用方指定。 */
  recordFeishuDeliveryPart(deliveryId: string, partIndex: number, remoteId: string): boolean {
    return this.write(() => {
      requireTime(partIndex, 'delivery part index'); requireId(remoteId, 'Feishu remote ID')
      const row = this.db.prepare('SELECT * FROM agent_studio_feishu_outbox WHERE id = ?').get(deliveryId) as unknown as DeliveryRow | undefined
      if (!row?.message_id || this.binding()?.generation !== row.generation) return false
      const prior = this.db.prepare(`SELECT remote_id FROM agent_studio_feishu_delivery_part WHERE delivery_id = ? AND part_index = ?`).get(deliveryId, partIndex)
      if (prior) return prior.remote_id === remoteId
      if (row.state !== 'claimed' && (row.state !== 'sent' || (partIndex === 0 && row.remote_id !== remoteId))) return false
      const main = this.sentRemote(row.generation, remoteId)
      if ((main && (main.id !== deliveryId || partIndex !== 0)) || this.inboundId(row.generation, remoteId) || this.deliveryPart(row.generation, remoteId)) return false
      this.db.prepare('INSERT INTO agent_studio_feishu_delivery_part VALUES (?, ?, ?, ?)').run(deliveryId, row.message_id, partIndex, remoteId)
      return true
    }, false)
  }

  /** 查当前绑定代的入站、出箱主回执及已确认分片；未绑定、旧代及未确认坐标均不可作回复锚点。 */
  findMessageByFeishuRemoteId(remoteId: string, scope?: string): StudioMessage | undefined {
    this.assertReadable()
    const binding = this.binding(scope), row = binding && this.feishuMessageRow(binding.generation, remoteId)
    return row && this.view(row)
  }

  feishuMessage(scope: string, remoteId: string): StudioMessage | undefined {
    return this.findMessageByFeishuRemoteId(remoteId, scope)
  }

  feishuThread(scope: string, threadId: string): StudioMessage | undefined {
    this.assertReadable()
    const binding = this.binding(scope)
    const root = binding && this.threadRoot(binding.generation, threadId)
    return root && this.view(root)
  }

  feishuQuestion(scope: string, remoteId: string): StudioPending | undefined {
    this.assertReadable()
    const binding = this.binding(scope)
    const delivery = binding && this.sentRemote(binding.generation, remoteId)
    const item = delivery?.kind === 'pending' && delivery.pending_id ? this.pendingRow(delivery.pending_id) : undefined
    return item && this.decodePending(item)
  }

  /** Claim one send before handing it to the asynchronous transport. Leave dependent writes waiting for an in-flight anchor. */
  nextFeishu(scope: string): StudioFeishuDelivery | undefined {
    return this.write(() => {
      const binding = this.binding(scope)
      if (!binding) return undefined
      const candidate = this.db.prepare(`SELECT d.*,
          COALESCE(CASE WHEN parent.feishu_generation = d.generation THEN parent.feishu_id END,
            parent_send.remote_id, first_part.remote_id, parent_card.remote_id) AS parent_remote,
          card.remote_id AS card_remote
        FROM agent_studio_feishu_outbox d
        LEFT JOIN agent_studio_message parent ON parent.id = d.parent_message_id
        LEFT JOIN agent_studio_feishu_outbox parent_send ON parent_send.message_id = parent.id AND parent_send.generation = d.generation
        LEFT JOIN agent_studio_feishu_delivery_part first_part ON first_part.delivery_id = parent_send.id AND first_part.part_index = 0
        LEFT JOIN agent_studio_feishu_outbox parent_card ON parent_card.pending_id = parent.id AND parent_card.generation = d.generation AND parent_card.kind = 'pending'
        LEFT JOIN agent_studio_feishu_outbox card ON d.kind = 'pending-update' AND card.pending_id = d.pending_id
          AND card.kind = 'pending' AND card.generation = d.generation
        WHERE d.generation = ? AND d.state = 'queued'
          AND COALESCE(parent_send.state, '') NOT IN ('queued', 'claimed') AND COALESCE(parent_card.state, '') NOT IN ('queued', 'claimed')
          AND COALESCE(card.state, '') NOT IN ('queued', 'claimed')
        ORDER BY d.sequence LIMIT 1`)
      while (true) {
        const row = candidate.get(binding.generation) as unknown as CandidateRow | undefined
        if (!row) return undefined
        if ((row.parent_message_id !== null && row.parent_remote === null) || (row.kind === 'pending-update' && row.card_remote === null)) {
          // No known route to the intended thread or card. Never flatten the message or guess a remote ID.
          this.db.prepare("UPDATE agent_studio_feishu_outbox SET state = 'unconfirmed' WHERE id = ?").run(row.id)
          continue
        }
        let delivery: StudioFeishuDelivery
        if (row.kind === 'message') {
          const message = this.messageRow(row.message_id!)!
          let text = message.quote_text === null ? message.text : `引用：${message.quote_text}\n\n${message.text}`
          // 项目交付在 Web 与正文共用一个消息 ID；飞书仍只允许发送宿主状态和证据，不能镜像项目原文。
          if (message.conversation_id !== ASSISTANT_CONVERSATION && message.channel === 'studio' && message.output_task_id) {
            const task = this.db.prepare('SELECT display_code, title, status FROM studio_task WHERE task_id = ?').get(message.output_task_id)
            text = task ? `${task.display_code} · ${task.title}（${studioTaskStatusLabel[task.status as keyof typeof studioTaskStatusLabel]}）` : '项目任务状态已更新。'
          }
          const outputs = this.deliveredAssets(message.id)
          delivery = { id: row.id, kind: row.kind, text, ...(outputs.length > 0 && { outputs }), ...this.deliveryFields(message),
            channel: message.channel === 'gui' ? 'gui' : 'studio',
            ...(row.parent_remote !== null && { parentId: row.parent_remote, ...(message.topic_id === null ? { inThread: false } : {}) }) }
        } else {
          const pending = this.decodePending(this.pendingRow(row.pending_id!)!)
          delivery = { id: row.id, kind: row.kind, pending, ...(row.parent_remote !== null && { parentId: row.parent_remote }),
            ...(row.card_remote !== null && { cardMessageId: row.card_remote }) }
        }
        this.db.prepare("UPDATE agent_studio_feishu_outbox SET state = 'claimed' WHERE id = ?").run(row.id)
        return delivery
      }
    }, false)
  }

  /** Missing or conflicting receipts remain unconfirmed. A late receipt cannot revive an invalidated claim. */
  finishFeishu(id: string, remoteId?: string): boolean {
    return this.write(() => {
      const delivery = this.db.prepare('SELECT * FROM agent_studio_feishu_outbox WHERE id = ?').get(id) as unknown as DeliveryRow | undefined
      if (!delivery) throw new Error('Studio Feishu delivery not found')
      if (delivery.state === 'queued') throw new Error('Studio Feishu delivery has not been claimed')
      if (delivery.state !== 'claimed') return false
      const binding = this.binding()
      let verified = false
      if (remoteId && remoteId.isWellFormed() && !remoteId.includes('\0') && binding?.generation === delivery.generation) {
        const existing = this.sentRemote(delivery.generation, remoteId)
        const part = this.deliveryPart(delivery.generation, remoteId)
        const first = this.db.prepare('SELECT remote_id FROM agent_studio_feishu_delivery_part WHERE delivery_id = ? AND part_index = 0').get(id)
        verified = delivery.kind === 'pending-update'
          ? existing?.kind === 'pending' && existing.pending_id === delivery.pending_id
          : !existing && !this.inboundId(delivery.generation, remoteId) && (!first || first.remote_id === remoteId)
            && (!part || (part.delivery_id === id && part.part_index === 0))
      }
      this.db.prepare('UPDATE agent_studio_feishu_outbox SET state = ?, remote_id = ? WHERE id = ?')
        .run(verified ? 'sent' : 'unconfirmed', verified ? remoteId! : null, id)
      return verified
    })
  }

  // Helpers below are used only after the public operation has checked the active-run fence.
  private messageRow(id: string, conversationId?: string): MessageRow | undefined {
    return (conversationId === undefined
      ? this.db.prepare(`${MESSAGES} WHERE m.id = ?`).get(id)
      : this.db.prepare(`${MESSAGES} WHERE m.id = ? AND m.conversation_id = ?`).get(id, conversationId)) as unknown as MessageRow | undefined
  }

  private validateSource(source: StudioSource): void {
    requireId(source.sessionId, 'source session ID')
    requireTime(source.eventSeq, 'source event sequence')
  }

  private messageBySource(source: StudioSource): MessageRow | undefined {
    return this.db.prepare(`${MESSAGES} WHERE m.source_session_id = ? AND m.source_event_seq = ?`)
      .get(source.sessionId, source.eventSeq) as unknown as MessageRow | undefined
  }

  private sessionRow(id: string): SessionRow | undefined {
    return this.db.prepare('SELECT * FROM agent_studio_session WHERE id = ?').get(id) as unknown as SessionRow | undefined
  }

  private pendingRow(id: string): PendingRow | undefined {
    return this.db.prepare('SELECT * FROM agent_studio_pending WHERE id = ?').get(id) as unknown as PendingRow | undefined
  }

  private binding(scope?: string): BindingRow | undefined {
    const row = this.db.prepare('SELECT scope, generation, cutover FROM agent_studio_feishu_binding WHERE singleton = 1 AND scope IS NOT NULL')
      .get() as unknown as BindingRow | undefined
    return scope === undefined || row?.scope === scope ? row : undefined
  }

  private retireFeishuGeneration(generation: number): void {
    this.db.prepare(`UPDATE agent_studio_feishu_outbox SET state = 'unconfirmed'
      WHERE generation = ? AND state IN ('queued', 'claimed')`).run(generation)
  }

  private sentRemote(generation: number, remoteId: string): DeliveryRow | undefined {
    return this.db.prepare(`SELECT * FROM agent_studio_feishu_outbox WHERE generation = ? AND remote_id = ? AND state = 'sent' AND kind <> 'pending-update'`)
      .get(generation, remoteId) as unknown as DeliveryRow | undefined
  }

  private inboundId(generation: number, remoteId: string): string | undefined {
    return this.db.prepare(`SELECT id FROM agent_studio_message WHERE channel = 'feishu' AND feishu_generation = ? AND feishu_id = ?`)
      .get(generation, remoteId)?.id as string | undefined
  }

  private deliveryPart(generation: number, remoteId: string) {
    return this.db.prepare(`SELECT p.delivery_id, p.part_index, p.studio_message_id FROM agent_studio_feishu_delivery_part p
      JOIN agent_studio_feishu_outbox d ON d.id = p.delivery_id WHERE p.remote_id = ? AND d.generation = ?`)
      .get(remoteId, generation) as { delivery_id: string; part_index: number; studio_message_id: string } | undefined
  }

  private feishuMessageRow(generation: number, remoteId: string): MessageRow | undefined {
    const id = this.inboundId(generation, remoteId) ?? this.sentRemote(generation, remoteId)?.message_id ?? this.deliveryPart(generation, remoteId)?.studio_message_id
    return id ? this.messageRow(id) : undefined
  }

  processingFeishu(scope: string, remoteId: string): boolean {
    this.assertReadable()
    const generation = this.binding(scope)?.generation
    const row = generation === undefined ? undefined : this.feishuMessageRow(generation, remoteId)
    return row?.role === 'user' && (row.status === 'queued' || row.status === 'running')
  }

  private threadRoot(generation: number, threadId: string): MessageRow | undefined {
    // A Feishu root may be given as a message ID or as an opaque thread ID observed on an inbound turn.
    const match = this.db.prepare(`SELECT id, topic_id FROM agent_studio_message WHERE feishu_generation = ? AND feishu_thread_id = ?
      ORDER BY sequence LIMIT 1`).get(generation, threadId)
    const message = match ?? this.feishuMessageRow(generation, threadId)
    const id = message?.topic_id ?? message?.id
    return typeof id === 'string' ? this.messageRow(id, ASSISTANT_CONVERSATION) : undefined
  }

  private enqueue(generation: number, kind: StudioFeishuDelivery['kind'], messageId: string | null, pendingId: string | null, parentId?: string): void {
    this.db.prepare(`INSERT INTO agent_studio_feishu_outbox (id, generation, kind, message_id, pending_id, parent_message_id, state)
      VALUES (?, ?, ?, ?, ?, ?, 'queued')`).run(randomUUID(), generation, kind, messageId, pendingId, parentId ?? null)
  }

  private enqueuePendingUpdate(id: string): void {
    const binding = this.binding()
    if (!binding) return
    const notice = this.db.prepare(`SELECT 1 FROM agent_studio_feishu_outbox WHERE kind = 'pending' AND pending_id = ?
      AND generation = ? AND state IN ('claimed', 'sent')`).get(id, binding.generation)
    // A queued initial card renders current state when claimed. A patch needs a confirmed ID, or an in-flight card that can still supply one.
    if (notice) this.enqueue(binding.generation, 'pending-update', null, id)
  }
}

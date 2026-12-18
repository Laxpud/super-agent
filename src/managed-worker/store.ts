import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, realpathSync, renameSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { backup, DatabaseSync, type SQLOutputValue } from 'node:sqlite'
import { studioActiveTasks, studioConsultations, studioArtifacts, studioBlockingItems, studioDeliveryBody, studioHiddenIds, studioPendingRecord, studioProject, studioProjects,
  studioSession, studioTask, studioTasks, studioTaskStatusLabel } from '../studio/domain.ts'
import { ASSISTANT_CONVERSATION, GIT_CONFLICT_CHOICES, REGISTER_ARTIFACT, STUDIO_TEXT_LIMIT, GUARD_PENDING_CHOICES, GUARD_PENDING_PREFIX, type StudioBlockedReason, type StudioCheckResult, type StudioTaskSummary, type StudioPending, type StudioRecordRole,
  type StudioConsultation, type StudioModel, type StudioMessage, type StudioProjectSummary, type StudioRole, type StudioTaskScope, type StudioTaskStatus, type StudioWorkerPermission } from '../studio/protocol.ts'
import { StudioAssetManager, initStudioAssetSchema, studioAssetSummary } from '../studio/assets.ts'
import { formatLocalTime, formatTaskLabel, parseLegacyReceiptText } from '../studio/presentation.ts'
import { DEFAULT_ASSET_POLICY, type StudioAssetPolicy } from '../studio/settings-protocol.ts'
import { STUDIO_OWNER_PREFIX } from '../studio/source.ts'
import { syncPath } from '../studio/self-update-files.ts'
import { StudioSelfUpdateLedger } from '../studio/self-update-ledger.ts'
import { TASK_WRITE_PENDING_PREFIX, STUDIO_SCHEMA, STUDIO_FORWARD_SCHEMA, StudioStore } from '../studio/store.ts'
import { StudioError } from '../studio/pending.ts'
import { checkFailure, mergeReceipts, normalizeInstruction, recordFailure, runtimeFailure, strategyHash, type AttemptFailure } from './stop-loss.ts'
import { MemoryStore } from './memory-store.ts'
import { ProjectArchiveStore } from './project-archive-store.ts'
import { ProjectStore } from './project-store.ts'
import { CURRENT_STUDIO_VERSION, unlinkIfPresent, V1_TABLES, V2_TABLES, validateForeignKeys, validateStudioDatabase } from './sqlite-state.ts'
import { StudioGuardAuditStore, buildGuardEvidenceBundle, proposedReadOnlyLimit } from './semantic-guard.ts'
import { readRouteControl } from '../studio/owner-text.ts'
import { guardActionFingerprint, type SemanticProposal, type WorkerGuardDenial } from './worker-guard.ts'
import { evidenceExcerpt } from './worker-evidence.ts'
import { WorkspaceConcurrencyManager } from './workspace-concurrency.ts'
import { canonicalizeWorkspaceRoot, protectedHostRoots } from './workspace.ts'

const SCHEMA = `
  CREATE TABLE studio_bot (
    bot_id TEXT PRIMARY KEY, role TEXT NOT NULL CHECK (role IN ('assistant', 'leader')), created_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE studio_project (
    project_id TEXT PRIMARY KEY, name TEXT NOT NULL, objective TEXT NOT NULL, workspace_path TEXT,
    state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'archived')),
    management_epoch INTEGER NOT NULL CHECK (management_epoch > 0), created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE studio_project_leader (
    project_id TEXT NOT NULL REFERENCES studio_project(project_id), management_epoch INTEGER NOT NULL CHECK (management_epoch > 0),
    leader_bot_id TEXT NOT NULL REFERENCES studio_bot(bot_id), session_id TEXT NOT NULL, bound_at TEXT NOT NULL,
    PRIMARY KEY (project_id, management_epoch)
  ) STRICT;
  CREATE TABLE studio_session (
    session_id TEXT PRIMARY KEY, bot_id TEXT, project_id TEXT, role TEXT NOT NULL,
    readonly_legacy INTEGER NOT NULL DEFAULT 0 CHECK (readonly_legacy IN (0, 1)), created_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE studio_task (
    task_id TEXT PRIMARY KEY, project_id TEXT REFERENCES studio_project(project_id), source_message_id TEXT, request_key TEXT UNIQUE,
    requester_bot_id TEXT, assignee_bot_id TEXT, workspace_path TEXT,
    permission TEXT NOT NULL DEFAULT 'read-only' CHECK (permission IN ('read-only', 'workspace-write')),
    authorization_version INTEGER NOT NULL DEFAULT 1 CHECK (authorization_version > 0),
    status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'waiting_approval', 'blocked', 'interrupted', 'cancelled', 'delivered')),
    title TEXT NOT NULL DEFAULT '', request_text TEXT NOT NULL DEFAULT '', result_summary TEXT, check_result TEXT,
    artifacts TEXT NOT NULL DEFAULT '[]', external_job TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX studio_task_source ON studio_task(source_message_id, project_id);
  CREATE TABLE studio_task_execution (
    task_id TEXT NOT NULL REFERENCES studio_task(task_id), execution_epoch INTEGER NOT NULL CHECK (execution_epoch > 0),
    session_id TEXT NOT NULL, bot_id TEXT, run_id TEXT NOT NULL, captured_management_epoch INTEGER, model_route TEXT,
    started_at TEXT NOT NULL, ended_at TEXT, result_event_seq INTEGER, outcome TEXT,
    PRIMARY KEY (task_id, execution_epoch)
  ) STRICT;
  CREATE UNIQUE INDEX studio_task_active_execution ON studio_task_execution(task_id) WHERE ended_at IS NULL;
  CREATE UNIQUE INDEX studio_task_active_session ON studio_task_execution(session_id) WHERE ended_at IS NULL;
  CREATE TABLE studio_project_archive (
    project_id TEXT PRIMARY KEY REFERENCES studio_project(project_id), decisions TEXT NOT NULL DEFAULT '',
    progress TEXT NOT NULL DEFAULT '', open_issues TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE studio_preference (
    preference_id TEXT PRIMARY KEY, pref_key TEXT NOT NULL, project_id TEXT REFERENCES studio_project(project_id),
    text TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'forgotten')),
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0), updated_at TEXT NOT NULL
  ) STRICT;
  CREATE UNIQUE INDEX studio_preference_global ON studio_preference(pref_key) WHERE project_id IS NULL;
  CREATE UNIQUE INDEX studio_preference_project ON studio_preference(project_id, pref_key) WHERE project_id IS NOT NULL;
  CREATE TABLE studio_host_run (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1), run_id TEXT NOT NULL, clean INTEGER NOT NULL CHECK (clean IN (0, 1))
  ) STRICT;
`

export { validateStudioCopy } from './sqlite-state.ts'

const MIGRATED_AT = new Date(0).toISOString()
export const studioNow = () => new Date().toISOString()
type Row = Record<string, SQLOutputValue>
const string = (row: Row | undefined, ...keys: string[]): string | null => {
  for (const key of keys) if (typeof row?.[key] === 'string' && row[key] !== '') return row[key] as string
  return null
}
const positive = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 1
const timestamp = (value: unknown): string => typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 8.64e15
  ? new Date(value).toISOString() : typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : MIGRATED_AT
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`

/** 将旧表留作快照，只把显式白名单中的身份、索引和无保护结果复制到现役表。 */
function migrateV1(db: DatabaseSync): void {
  const old = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map(row => String(row.name)))
  if (old.delete('studio_project')) {
    db.exec('ALTER TABLE studio_project RENAME TO legacy_studio_project')
    old.add('legacy_studio_project')
  }
  db.exec(SCHEMA)
  db.exec(STUDIO_SCHEMA)
  const rows = (table: string): Row[] => old.has(table) ? db.prepare(`SELECT * FROM ${quote(table)}`).all() : []
  const botInsert = db.prepare('INSERT INTO studio_bot VALUES (?, ?, ?) ON CONFLICT(bot_id) DO NOTHING')
  const ensureBot = (id: string, role: 'assistant' | 'leader', at: string) => {
    const existing = db.prepare('SELECT role FROM studio_bot WHERE bot_id = ?').get(id)
    const target = existing && existing.role !== role ? `${role}:${id}` : id
    botInsert.run(target, role, at)
    return target
  }
  for (const [table, role] of [['studio_assistant_bot', 'assistant'], ['studio_leader_bot', 'leader']] as const) {
    for (const row of rows(table)) {
      const id = string(row, 'bot_id', 'id')
      if (id) ensureBot(id, role, timestamp(row.created_at))
    }
  }
  const bindings = rows('studio_project_binding')
  const projectIds = new Set<string>()
  const projectInsert = db.prepare('INSERT INTO studio_project VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
  for (const row of rows('legacy_studio_project')) {
    const id = string(row, 'project_id', 'id')
    if (!id) continue
    const related = bindings.filter(binding => binding.project_id === id)
    const epoch = row.management_epoch == null ? Math.max(1, ...related.map(item => positive(item.management_epoch))) : positive(row.management_epoch)
    const bound = related.find(item => positive(item.management_epoch) === epoch)
    projectInsert.run(id, string(row, 'name', 'title') ?? id, string(row, 'objective', 'goal') ?? '',
      string(row, 'workspace_path', 'workspace', 'cwd'), row.state === 'archived' ? 'archived' : 'active', epoch,
      timestamp(row.created_at ?? bound?.bound_at), timestamp(row.updated_at ?? bound?.bound_at))
    projectIds.add(id)
  }
  const register = db.prepare(`INSERT INTO studio_session VALUES (?, ?, ?, ?, 1, ?) ON CONFLICT(session_id) DO UPDATE SET
    role = CASE WHEN excluded.role = 'legacy-protected' THEN excluded.role ELSE studio_session.role END,
    created_at = CASE WHEN studio_session.created_at = ? THEN excluded.created_at ELSE studio_session.created_at END`)
  const addSession = (id: string | null, role: StudioRecordRole | 'legacy-protected', bot: string | null, project: string | null, time: unknown) => {
    if (!id) return
    register.run(id, bot, project === ASSISTANT_CONVERSATION ? null : project, role, timestamp(time), MIGRATED_AT)
  }
  const byLeader = new Map<string, { project: string; bot: string }>()
  for (const row of bindings) {
    const project = string(row, 'project_id'), session = string(row, 'leader_session_id', 'session_id'), leader = string(row, 'leader_bot_id', 'bot_id')
    const boundAt = timestamp(row.bound_at ?? row.created_at)
    const bot = leader && ensureBot(leader, 'leader', boundAt)
    addSession(session, 'leader', bot, project, boundAt)
    if (!project || !projectIds.has(project) || !session || !bot) continue
    db.prepare('INSERT INTO studio_project_leader VALUES (?, ?, ?, ?, ?)').run(project, positive(row.management_epoch), bot, session, boundAt)
    byLeader.set(session, { project, bot })
  }
  for (const row of rows('studio_assistant_binding')) {
    const bot = string(row, 'bot_id', 'assistant_bot_id')
    addSession(string(row, 'session_id', 'assistant_session_id'), 'assistant', bot && ensureBot(bot, 'assistant', timestamp(row.created_at)), null, row.created_at)
  }
  const draftProtection = 'studio_draft_preference'
  const workProtection = ['studio_project_work_fact', 'studio_project_work_result_use']
  const protectedDrafts = new Set(rows(draftProtection).map(row => string(row, 'task_id')))
  const protectedWork = new Set([...workProtection, 'studio_project_document']
    .flatMap(table => rows(table).map(row => string(row, 'work_id', 'task_id'))))
  // 缺失保护索引的导出库不能证明结果可公开；只有索引存在且查不到对应关系时才允许迁入。
  const missingDraftProtection = !old.has(draftProtection)
  const missingWorkProtection = workProtection.some(table => !old.has(table))
  const isProtectedDraft = (id: string | null) => missingDraftProtection || protectedDrafts.has(id)
  const isProtectedWork = (id: string | null) => missingWorkProtection || protectedWork.has(id)
  const dispatches = rows('studio_project_dispatch')
  const byWork = new Map<string, Row[]>()
  for (const row of dispatches) {
    const workId = string(row, 'work_id', 'task_id')
    if (workId) byWork.set(workId, [...(byWork.get(workId) ?? []), row])
  }
  const addTask = db.prepare(`INSERT INTO studio_task (task_id, project_id, source_message_id, request_key, requester_bot_id,
    assignee_bot_id, status, title, request_text, result_summary, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  const addExecution = db.prepare(`INSERT INTO studio_task_execution (task_id, execution_epoch, session_id, bot_id, run_id,
    captured_management_epoch, started_at, ended_at, result_event_seq, outcome) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  const usedKeys = new Set<string>()
  for (const [table, draft] of [['studio_draft_task', true], ['studio_project_work', false]] as const) {
    for (const row of rows(table)) {
      const id = string(row, 'task_id', 'work_id')
      if (!id) continue
      const leader = byLeader.get(string(row, 'leader_session_id') ?? '')
      const configuredProject = leader?.project ?? string(row, 'project_id')
      const project = configuredProject && projectIds.has(configuredProject) ? configuredProject : null
      const executions = draft ? [row] : byWork.get(id) ?? []
      const protectedResult = draft ? isProtectedDraft(id) : isProtectedWork(id)
      for (const exec of executions) {
        addSession(string(exec, 'worker_session_id', 'session_id'), protectedResult ? 'legacy-protected' : 'draft-worker',
          string(exec, 'worker_bot_id'), project, exec.created_at)
      }
      // 受保护的工作连请求和执行坐标也不进入任务视图，避免通过新结果入口重新取回旧证据。
      if (protectedResult || (!draft && !project) || db.prepare('SELECT 1 FROM studio_task WHERE task_id = ?').get(id)) continue
      const completed = executions.filter(exec => (exec.state ?? exec.status) === 'completed')
        .sort((a, b) => positive(b.execution_epoch) - positive(a.execution_epoch))[0]
      let text = string(completed, 'result_text'), seq: unknown = completed?.result_event_seq
      if (completed && !draft && !text) {
        const json = string(completed, 'result_json')
        if (json && json.length <= 208_384) try {
          const result = JSON.parse(json) as { text?: unknown; eventSeq?: unknown } | null
          text = typeof result?.text === 'string' ? result.text : null
          seq = result?.eventSeq
        } catch { /* 无法验证旧结果时只保留中断记录。 */ }
      }
      const resultSession = string(completed, 'worker_session_id', 'session_id')
      const delivered = !!(text?.trim() && resultSession && typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0)
      const request = string(row, 'request_text') ?? ''
      const source = string(row, 'source_message_id')
      const requestId = string(row, 'source_request_id', 'request_key')
      const key = requestId && studioRequestKey(project, requestId)
      const uniqueKey = key && !usedKeys.has(key) ? key : null
      if (key) usedKeys.add(key)
      const time = timestamp(row.created_at)
      addTask.run(id, project, source, uniqueKey, leader?.bot ?? string(row, 'assistant_bot_id', 'requester_bot_id'),
        string(completed ?? executions.at(-1), 'worker_bot_id'), delivered ? 'delivered' : 'interrupted', request.slice(0, 120).toWellFormed(),
        request, delivered ? text : null, time, timestamp(row.updated_at ?? row.created_at))
      for (const exec of executions) {
        const session = string(exec, 'worker_session_id', 'session_id')
        if (!session) continue
        const success = exec === completed && delivered
        const started = timestamp(exec.started_at ?? row.created_at)
        addExecution.run(id, positive(exec.execution_epoch), session, string(exec, 'worker_bot_id'), string(exec, 'run_id') ?? 'legacy',
          draft ? null : positive(exec.management_epoch), started, timestamp(exec.ended_at ?? exec.started_at ?? row.created_at),
          success ? seq as number : null, success ? 'delivered' : 'interrupted')
      }
    }
  }
  const adviceTable = 'studio_advice'
  const advice = rows(adviceTable)
  const hasAdvisorEvidence = (row: Row) => string(row, 'evidence_quote', 'work_id') !== null
  const protectedAdviceIds = new Set(advice.filter(hasAdvisorEvidence).flatMap(row => {
    const id = string(row, 'advice_id', 'id')
    return id ? [id] : []
  }))
  const sessionColumns: ReadonlyArray<[string, StudioRecordRole, ...string[]]> = [
    ['managed_session_binding', 'document-worker', 'session_id', 'worker_session_id'],
    ['studio_assistant_binding', 'assistant', 'session_id', 'assistant_session_id'],
    ['studio_project_binding', 'leader', 'leader_session_id', 'session_id'],
    ['studio_draft_task', 'assistant', 'assistant_session_id'], ['studio_draft_task', 'draft-worker', 'worker_session_id', 'session_id'],
    ['studio_project_work', 'leader', 'leader_session_id'], ['studio_project_dispatch', 'leader', 'leader_session_id'], ['studio_project_dispatch', 'draft-worker', 'worker_session_id', 'session_id'],
    ['studio_study_task', 'assistant', 'assistant_session_id', 'owner_session_id'],
    ['studio_study_task', 'study-worker', 'session_id', 'worker_session_id', 'study_session_id'], ['studio_study', 'assistant', 'assistant_session_id'],
    ['studio_study_step', 'study-worker', 'worker_session_id', 'session_id'], ['studio_feishu_draft', 'draft-worker', 'worker_session_id', 'session_id'],
    ['studio_advisor_run', 'advisor', 'advisor_session_id', 'worker_session_id', 'session_id'],
    ['studio_advisor_run', 'legacy', 'owner_session_id', 'requester_session_id'],
    [adviceTable, 'advisor', 'advisor_session_id', 'session_id'], [adviceTable, 'legacy', 'requester_session_id'],
    ['agent_studio_revision', 'draft-worker', 'worker_session_id', 'session_id'], ['agent_studio_revision', 'legacy', 'owner_session_id'],
    ['agent_studio_assistant', 'assistant', 'session_id'], ['agent_studio_parallel_turn', 'assistant', 'session_id'],
    ['agent_studio_session', 'legacy', 'id', 'session_id'], ['agent_studio_message', 'legacy', 'run_session_id', 'source_session_id'],
  ]
  for (const [table, fallback, ...columns] of sessionColumns) {
    for (const row of table === adviceTable ? advice : rows(table)) {
      const project = string(row, 'project_id', 'conversation_id')
      const workId = string(row, 'work_id', 'task_id')
      // 保护的是承载证据的执行 Session，不是同一行记录的请求者或 Leader。
      const protectedLog = (fallback === 'advisor' && (table === adviceTable ? hasAdvisorEvidence(row)
        : !old.has(adviceTable) || protectedAdviceIds.has(string(row, 'advice_id') ?? '')))
        || (table === 'agent_studio_revision' && fallback === 'draft-worker'
          && ((row.work_type === 'draft' && isProtectedDraft(workId)) || (row.work_type === 'work' && isProtectedWork(workId))))
        || (table === 'studio_project_dispatch' && fallback === 'draft-worker' && isProtectedWork(workId))
        || (table === 'studio_draft_task' && fallback === 'draft-worker' && isProtectedDraft(workId))
      const role = protectedLog ? 'legacy-protected' : table === 'agent_studio_session' ? String(row.role ?? fallback) as StudioRecordRole : fallback
      for (const column of columns) addSession(string(row, column), role, string(row, 'bot_id'), project, row.created_at ?? row.bound_at)
    }
  }
  const revisionByKey = new Map<string, Row>()
  for (const row of rows('studio_memory_revision')) {
    const key = string(row, 'key', 'pref_key')
    if (key && (!revisionByKey.has(key) || positive(row.revision) > positive(revisionByKey.get(key)?.revision))) revisionByKey.set(key, row)
  }
  for (const head of rows('studio_memory_head')) {
    const key = string(head, 'key', 'pref_key')
    if (!key) continue
    const journal = revisionByKey.get(key)
    const project = string(head, 'project_id')
    const { state } = head
    const text = string(journal ?? head, 'text')
    if (journal && (journal.revision !== head.revision || journal.state !== state || string(journal, 'project_id') !== project)) continue
    if (project && !projectIds.has(project) || (state !== 'active' && state !== 'forgotten') || (state === 'active' && !text?.trim())) continue
    const version = head.revision ?? head.version
    if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) continue
    db.prepare('INSERT INTO studio_preference VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(string(head, 'preference_id') ?? randomUUID(), key, project, state === 'forgotten' ? '' : text!, state,
        version, timestamp(journal?.at ?? head.updated_at))
  }
  // 禁止 V1 写回旧账本，同时保留旧表、外键和历史查询；已发布的对话、设置和通道表仍可正常写入。
  for (const table of old) {
    if (!/^(?:studio_|managed_|legacy_studio_)/u.test(table) && table !== 'agent_studio_revision') continue
    for (const op of ['INSERT', 'UPDATE', 'DELETE']) {
      db.exec(`CREATE TRIGGER ${quote(`legacy_readonly_${table}_${op}`)} BEFORE ${op} ON ${quote(table)}
        BEGIN SELECT RAISE(ABORT, 'Legacy Studio snapshot is read-only'); END`)
    }
  }
  validateForeignKeys(db, V1_TABLES, 'Studio V1 migration')
}

/** V0 和 V1 共用同一次提交；只校验现役图，旧快照允许保留已知的不完整外键。 */
function migrateV2(db: DatabaseSync): void {
  db.exec(`ALTER TABLE studio_task ADD COLUMN source_session_id TEXT;
    ${STUDIO_FORWARD_SCHEMA}`)
  db.prepare(`UPDATE studio_task AS t SET source_session_id = (
    SELECT coalesce(m.source_session_id, m.run_session_id) FROM agent_studio_message m
    WHERE m.id = substr(t.source_message_id, ?) AND m.role = 'user' AND m.conversation_id = coalesce(t.project_id, 'assistant'))
    WHERE substr(t.source_message_id, 1, ?) = ?`).run(STUDIO_OWNER_PREFIX.length + 1, STUDIO_OWNER_PREFIX.length, STUDIO_OWNER_PREFIX)
  validateForeignKeys(db, V2_TABLES, 'Studio V2 migration')
  db.exec('PRAGMA user_version=2')
}

/** 在调用方的 IMMEDIATE 写事务内按本地日期分配短号。批量回填时每个日期只查一次最大序号。 */
function taskCodeAllocator(db: DatabaseSync) {
  const max = db.prepare(`SELECT max(CAST(substr(display_code, 12) AS INTEGER)) AS seq FROM studio_task WHERE display_code GLOB ?`)
  const days = new Map<string, number>()
  return (createdAt: string) => {
    const day = formatLocalTime(createdAt).slice(0, 10).replaceAll('-', '')
    if (!/^\d{8}$/u.test(day)) throw new Error('Invalid Studio task creation date')
    const prefix = `T-${day}-`
    const next = (days.get(day) ?? Number(max.get(`${prefix}*`)?.seq ?? 0)) + 1
    days.set(day, next)
    return prefix + String(next).padStart(2, '0')
  }
}

function migrateTaskCodes(db: DatabaseSync): void {
  if (!db.prepare("SELECT 1 FROM studio_schema_extension WHERE name = 'v2.1-1'").get()) {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('studio_task') WHERE name='display_code'").get()) {
      db.exec('ALTER TABLE studio_task ADD COLUMN display_code TEXT')
    }
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS studio_task_display_code ON studio_task(display_code);
      CREATE INDEX IF NOT EXISTS studio_execution_session ON studio_task_execution(session_id);
      INSERT INTO studio_schema_extension VALUES ('v2.1-1');`)
  }
  // 回滚到旧宿主后新登记的任务也可能为空；已有编号始终保留，包括宿主切换时区后。
  const missing = db.prepare('SELECT task_id, created_at FROM studio_task WHERE display_code IS NULL ORDER BY created_at, rowid').all()
  const allocate = taskCodeAllocator(db), update = db.prepare('UPDATE studio_task SET display_code = ? WHERE task_id = ?')
  for (const row of missing) update.run(allocate(String(row.created_at)), row.task_id!)
}

/** 保持 V1.1 的备份格式版本；纯增量扩展在同一启动事务内独立记版，失败时表、列与标记一起回滚。 */
function migrateStageA(db: DatabaseSync): void {
  db.exec('CREATE TABLE IF NOT EXISTS studio_schema_extension (name TEXT PRIMARY KEY) STRICT')
  if (db.prepare("SELECT 1 FROM studio_schema_extension WHERE name = 'stage-a-1'").get()) return
  db.exec(`ALTER TABLE studio_task_execution ADD COLUMN route_id TEXT;
    ALTER TABLE studio_task_execution ADD COLUMN model_json TEXT;
    ALTER TABLE studio_task_execution ADD COLUMN failure_summary TEXT;
    ALTER TABLE studio_task_execution ADD COLUMN receipt_json TEXT;
    ALTER TABLE studio_task ADD COLUMN failure_streak INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE studio_task ADD COLUMN no_progress_streak INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE studio_task ADD COLUMN strategy_request TEXT;
    ALTER TABLE studio_task ADD COLUMN strategy_note TEXT;
    ALTER TABLE studio_task ADD COLUMN evidence_note TEXT;
    ALTER TABLE studio_task ADD COLUMN last_failure_signature TEXT;
    ALTER TABLE studio_task ADD COLUMN last_strategy_hash TEXT;
    ALTER TABLE studio_task ADD COLUMN blocked_reason TEXT;
    UPDATE studio_task_execution SET model_json = model_route WHERE model_route IS NOT NULL;
    CREATE TABLE studio_task_retry (
      request_key TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES studio_task(task_id),
      source_message_id TEXT NOT NULL, source_session_id TEXT, request_text TEXT NOT NULL, strategy_hash TEXT NOT NULL
    ) STRICT;
    CREATE TABLE studio_advisor_consultation (
      consultation_id TEXT PRIMARY KEY, project_id TEXT REFERENCES studio_project(project_id), task_id TEXT REFERENCES studio_task(task_id),
      conversation_id TEXT NOT NULL, requester_role TEXT NOT NULL CHECK(requester_role IN ('assistant','leader')),
      requester_session_id TEXT NOT NULL, advisor_session_id TEXT NOT NULL UNIQUE REFERENCES studio_session(session_id),
      model_json TEXT NOT NULL, question TEXT NOT NULL, advice_text TEXT NOT NULL, created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX studio_advisor_room ON studio_advisor_consultation(conversation_id, task_id);
    INSERT INTO studio_schema_extension VALUES ('stage-a-1');`)
}

function privateFile(path: string, create: boolean): void {
  const existing = lstatSync(path, { throwIfNoEntry: false })
  if (existing) {
    if (!existing.isFile()) throw new Error('Studio database requires regular files')
    if ((existing.mode & 0o7777) !== 0o600) chmodSync(path, 0o600)
  } else if (create) closeSync(openSync(path, 'wx', 0o600))
}

export const studioRequestKey = (projectId: string | null, requestId: string) => JSON.stringify([projectId, requestId])
export interface StudioTaskInput {
  projectId: string | null; sourceMessageId: string; requestId: string; requesterBotId: string;
  workspacePath: string | null; permission: StudioWorkerPermission; requestText: string; title?: string
  /** 项目派工必须在登记事务内再次核验当时的 Leader。 */
  leader?: { sessionId: string; managementEpoch: number }
  sourceSessionId?: string
  assetIds?: string[]
  retryTaskId?: string; routeId?: string | null; model?: StudioModel; newStrategy?: string; newEvidence?: string
}
export type TaskConfirmation = Omit<StudioPending, 'id' | 'taskId'>
export interface StudioExecution {
  taskId: string; executionEpoch: number; authorizationVersion: number; sessionId: string; runId: string; managementEpoch: number | null
}
export interface StudioStopEvidence { execution: StudioExecution; checkResult: StudioCheckResult }
export interface GuardInterceptionSource { conversationId: string; messageId?: string; topicId?: string }
const GUARD_PENDING_LIMIT = 5

function guardPendingTarget(id: string): { taskId: string; version: number } | undefined {
  const match = /^guard-intercept:([a-z\d-]{36}):([1-9]\d*):[a-f0-9]{20}$/u.exec(id)
  if (match?.[1] && Number.isSafeInteger(Number(match[2]))) return { taskId: match[1], version: Number(match[2]) }
}

/** 统一任务、项目和对话账本共用连接和运行栅栏。所有状态更新必须属于当前宿主。 */
export class ManagedWorkerStore {
  readonly #db: DatabaseSync
  readonly #runId = randomUUID()
  #closed = false
  onStudioChange?: () => void
  readonly auditStore: StudioGuardAuditStore
  readonly concurrency: WorkspaceConcurrencyManager
  readonly assets: StudioAssetManager
  readonly studio: StudioStore
  readonly projects: ProjectStore
  readonly protectedRoots: readonly string[]
  readonly guardProtectedRoots: readonly string[]
  readonly memory: MemoryStore
  readonly projectArchive: ProjectArchiveStore
  readonly recoveredTasks: number
  readonly assistantBotId: string

  constructor(path: string, stateDir?: string, hostRoots: readonly string[] = [], policy: () => StudioAssetPolicy = () => DEFAULT_ASSET_POLICY) {
    if (!path || path === ':memory:') throw new Error('Studio requires a persistent SQLite path')
    const file = resolve(path)
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    privateFile(file, true)
    const dbPath = realpathSync(file)
    const sidecars = ['-wal', '-shm', '-journal'].map(suffix => dbPath + suffix)
    for (const sidecar of sidecars) privateFile(sidecar, false)
    // 宿主传入专用 stateDir；独立账本调用没有该配置，只保护数据库和伴随文件。
    const assetState = stateDir ?? `${dbPath}.state`
    this.protectedRoots = protectedHostRoots(stateDir ?? dbPath, [dbPath, assetState, ...sidecars, ...hostRoots])
    this.guardProtectedRoots = protectedHostRoots(stateDir ?? dbPath, [...this.protectedRoots,
      ...['.gnupg','.kube','.netrc','.git-credentials','.npmrc','.pypirc','.docker/config.json','.config/gh','.config/gcloud'].map(p => join(homedir(), p)),
      ...(process.env.DSH_PROFILE_DIR ? [process.env.DSH_PROFILE_DIR] : [])])
    this.#db = new DatabaseSync(dbPath)
    const db = this.#db
    try {
      // 未知版本在写入数据库前即拒绝；锁内再检查一次，避免并发打开重复执行迁移。
      const checkVersion = () => {
        const version = db.prepare('PRAGMA user_version').get()?.user_version
        if (version !== 0 && version !== 1 && version !== CURRENT_STUDIO_VERSION) throw new Error(`Unsupported Studio SQLite user_version: ${String(version)}`)
        return version
      }
      checkVersion()
      if (db.prepare('PRAGMA journal_mode=WAL').get()?.journal_mode !== 'wal') throw new Error('Cannot enable Studio WAL')
      db.exec('PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON')
      const started = this.#transaction(() => {
        const version = checkVersion()
        if (version === 0) migrateV1(db)
        if (version < 2) migrateV2(db)
        migrateStageA(db)
        migrateTaskCodes(db)
        initStudioAssetSchema(db)
        db.exec(`CREATE TABLE IF NOT EXISTS studio_directory_wait (task_id TEXT PRIMARY KEY, waiting_on TEXT NOT NULL) STRICT;
          DELETE FROM studio_directory_wait;`)
        const now = studioNow()
        const recovered = this.#interruptAll(now, 'host-restarted')
        db.prepare(`INSERT INTO studio_host_run VALUES (1, ?, 0)
          ON CONFLICT(singleton) DO UPDATE SET run_id = excluded.run_id, clean = 0`).run(this.#runId)
        const existing = db.prepare("SELECT bot_id FROM studio_bot WHERE role = 'assistant' ORDER BY created_at, bot_id LIMIT 1").get()
        const bot = string(existing, 'bot_id') ?? randomUUID()
        if (!existing) db.prepare("INSERT INTO studio_bot VALUES (?, 'assistant', ?)").run(bot, now)
        return { recovered, bot }
      })
      this.assistantBotId = started.bot
      this.recoveredTasks = started.recovered
      const access = { db, write: <T>(fn: () => T) => this.write(fn), assertActive: () => this.assertActive(),
        expireTaskConfirmationsInTx: (taskId: string) => this.studio.expireTaskConfirmationsInTx(taskId),
        interruptProjectInTx: (projectId: string, epoch: number) => this.studio.interruptProjectInTx(projectId, epoch) }
      this.concurrency = new WorkspaceConcurrencyManager({ db, stateDir: assetState, protectedRoots: this.guardProtectedRoots })
      // 上面的恢复事务已撤销旧运行的所有执行；只回收失效租约，不删除已保留的分支。
      this.concurrency.reconcileStaleResources([])
      this.auditStore = new StudioGuardAuditStore(db)
      this.assets = new StudioAssetManager({ db, stateDir: assetState, protectedRoots: () => this.protectedRoots, policy })
      this.studio = new StudioStore(db, access.assertActive, true, () => this.assertReadable(), () => this.onStudioChange?.(), this.assets)
      this.projects = new ProjectStore(access, this.protectedRoots)
      this.memory = new MemoryStore(access)
      this.projectArchive = new ProjectArchiveStore(access)
      this.studio.recover()
    } catch (error) {
      try { this.close() } catch { /* 保留启动错误。 */ }
      throw error
    }
  }

  #transaction<T>(fn: () => T): T {
    const db = this.#db
    db.exec('BEGIN IMMEDIATE')
    try { const result = fn(); db.exec('COMMIT'); return result }
    catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error }
  }

  assertActive(): void {
    if (this.#closed || !this.#db.prepare('SELECT 1 FROM studio_host_run WHERE singleton = 1 AND run_id = ? AND clean = 0').get(this.#runId)) {
      throw new Error('Studio host run is no longer active')
    }
  }

  write<T>(operation: () => T): T {
    const value = this.#transaction(() => { this.assertActive(); return operation() })
    this.onStudioChange?.()
    return value
  }

  #interruptAll(at: string, reason: string): number {
    const db = this.#db
    const { changes } = db.prepare(`UPDATE studio_task SET status = 'interrupted', authorization_version = authorization_version + 1,
      updated_at = ? WHERE status IN ('queued', 'running', 'waiting_approval')`).run(at)
    db.prepare('UPDATE studio_task_execution SET ended_at = ?, outcome = ? WHERE ended_at IS NULL').run(at, reason)
    return Number(changes)
  }

  /** 停机时同时结算任务账本和写入确认；重启仍不重放未交付的请求。 */
  #expireWriteConfirmations() {
    const ids = this.#db.prepare(`SELECT id FROM agent_studio_pending WHERE state = 'pending' AND substr(id, 1, ?) = ?`)
      .all(TASK_WRITE_PENDING_PREFIX.length, TASK_WRITE_PENDING_PREFIX)
    for (const { id } of ids) this.studio.settleTaskPendingInTx(String(id), 'expired')
  }

  /** 宿主先撤销活动执行，再通知原生执行结束。 */
  interruptActiveTasks(): number {
    return this.write(() => {
      const changed = this.#interruptAll(studioNow(), 'host-stopped')
      this.studio.expireGuardInterceptionsInTx()
      this.#expireWriteConfirmations()
      return changed
    })
  }

  /** 在停止接收新操作、排空所有运行句柄后关闭本次写栅栏。 */
  finishRun(): void {
    if (this.#closed || this.#db.prepare('SELECT clean FROM studio_host_run WHERE singleton = 1 AND run_id = ?').get(this.#runId)?.clean === 1) return
    this.write(() => {
      this.#interruptAll(studioNow(), 'host-stopped')
      this.studio.expireGuardInterceptionsInTx()
      this.#expireWriteConfirmations()
      this.#db.prepare('UPDATE studio_host_run SET clean = 1 WHERE singleton = 1 AND run_id = ?').run(this.#runId)
    })
  }

  get runId(): string { return this.#runId }

  enableSelfUpdateLedger(): StudioSelfUpdateLedger {
    return new StudioSelfUpdateLedger(this.#db, this.studio, this.#runId, operation => this.write(operation))
  }

  /** 同一个已封存的运行仍可提供只读查询；更换运行或关闭连接后不再读取。 */
  assertReadable(): void {
    if (this.#closed || !this.#db.prepare('SELECT 1 FROM studio_host_run WHERE singleton = 1 AND run_id = ?').get(this.#runId)) {
      throw new Error('Studio host run is no longer readable')
    }
  }

  /** 阻塞项已静止，可跨重启保留；可能执行或等待批准的任务必须先自然完成。 */
  updateWorkBusy(): boolean {
    this.assertReadable()
    return !!this.#db.prepare(`SELECT 1 FROM studio_task WHERE status IN ('queued', 'running', 'waiting_approval')
      UNION ALL SELECT 1 FROM studio_task_execution WHERE ended_at IS NULL LIMIT 1`).get()
  }

  sqliteHealth(): { version: number; ok: boolean } {
    try {
      this.assertReadable()
      const version = Number(this.#db.prepare('PRAGMA user_version').get()?.user_version ?? 0)
      return { version, ok: version === CURRENT_STUDIO_VERSION && this.#db.prepare('SELECT 1 AS ok').get()?.ok === 1 }
    } catch { return { version: 0, ok: false } }
  }

  /** 先确认无忙读者，再封存运行并把封存标记本身落入主库；失败不能生成可交接回执。 */
  checkpointAndSeal(): { runId: string; checkpointed: true; sealedAt: string } {
    if (this.#db.isTransaction) throw new Error('Studio WAL checkpoint requires no outer transaction')
    this.assertActive()
    const truncate = () => {
      if (this.#db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy !== 0) throw new Error('Studio WAL checkpoint is busy or failed')
    }
    truncate()
    this.write(() => {
      // 更新不等同于常规关停：活动工作未排空时拒绝封存，不撤销执行，也不制造新的飞书投递。
      if (this.updateWorkBusy() || this.studio.feishuOutboxBusy()) throw new Error('Studio writes have not drained')
      const result = this.#db.prepare('UPDATE studio_host_run SET clean = 1 WHERE singleton = 1 AND run_id = ? AND clean = 0').run(this.#runId)
      if (result.changes !== 1) throw new Error('Studio run was not sealed')
    })
    try { truncate() } catch (error) { this.resumeAfterSeal(this.#runId); throw error }
    return { runId: this.#runId, checkpointed: true, sealedAt: studioNow() }
  }

  /** 从已封存的 SQLite 连接生成独立可恢复的备份；验证和同步完成后才发布备份名称。 */
  async backupSealedUpdate(path: string): Promise<void> {
    this.assertStateSealed()
    const staged = `${path}.${randomUUID()}`
    try {
      privateFile(staged, true)
      await backup(this.#db, staged, { rate: 256 })
      this.assertStateSealed()
      {
        using copy = new DatabaseSync(staged)
        if (copy.prepare('PRAGMA journal_mode=DELETE').get()?.journal_mode !== 'delete') throw new Error('Cannot make Studio backup standalone')
      }
      validateStudioDatabase(staged, this.#runId)
      syncPath(staged)
      renameSync(staged, path)
      syncPath(dirname(path))
    } finally { unlinkIfPresent(staged) }
  }

  /** 只有尚未交接的同一进程可撤销封存；新运行仍不能接过旧回执。 */
  resumeAfterSeal(runId: string): void {
    if (runId !== this.#runId || !this.#transaction(() => this.#db.prepare(`UPDATE studio_host_run SET clean = 0
      WHERE singleton = 1 AND run_id = ? AND clean = 1`).run(runId).changes)) throw new Error('Studio run seal could not be released')
  }

  assertStateSealed(): void {
    if (this.#db.prepare('SELECT clean FROM studio_host_run WHERE singleton = 1 AND run_id = ?').get(this.#runId)?.clean !== 1) {
      throw new Error('Cannot switch Studio state before a confirmed clean stop')
    }
  }

  async copySettingsState(target: string): Promise<void> {
    this.assertStateSealed()
    await backup(this.#db, target, { rate: 256 })
    this.assertStateSealed()
    this.assets.copyManagedBlobsTo(dirname(target))
  }
  close(): void { if (!this.#closed) { this.#closed = true; this.#db.close() } }

  registerSession(id: string, role: StudioRole | 'advisor', botId: string | null, projectId: string | null): void {
    this.write(() => {
      this.#db.prepare('INSERT INTO studio_session VALUES (?, ?, ?, ?, 0, ?) ON CONFLICT(session_id) DO NOTHING')
        .run(id, botId, projectId, role, studioNow())
      const row = this.#db.prepare('SELECT * FROM studio_session WHERE session_id = ?').get(id)
      if (row?.readonly_legacy !== 0 || row.role !== role || row.project_id !== projectId || row.bot_id !== botId) {
        throw new Error('Studio Session already belongs to a different binding')
      }
    })
  }

  isProtectedLog(id: string): boolean {
    return this.#db.prepare('SELECT role FROM studio_session WHERE session_id = ?').get(id)?.role === 'legacy-protected'
  }

  studioProjects(state?: StudioProjectSummary['state']) { return studioProjects(this.#db, state) }
  studioProject(id: string) { return studioProject(this.#db, id) }
  studioHiddenIds() { return studioHiddenIds(this.#db) }
  studioSession(id: string) { return studioSession(this.#db, id) }
  studioArtifacts(room: string, messageId: string) { return studioArtifacts(this.#db, room, messageId) }
  studioBlockingItems() { return studioBlockingItems(this.#db) }
  studioPendingRecord(id: string) { return studioPendingRecord(this.#db, id) }
  consultations(room: string, taskId?: string, before?: number) { this.assertReadable(); return studioConsultations(this.#db, room, taskId, before) }

  saveConsultation(input: StudioConsultation): void {
    this.write(() => {
      const advisor = this.studioSession(input.advisorSessionId), requester = this.studioSession(input.requesterSessionId)
      if (!requester || requester.role !== input.requesterRole || requester.readonlyLegacy || requester.conversationId !== input.conversationId
        || advisor?.role !== 'advisor' || advisor.readonlyLegacy || advisor.conversationId !== input.conversationId
        || (input.projectId ?? ASSISTANT_CONVERSATION) !== input.conversationId
        || (input.taskId !== null && this.task(input.taskId)?.conversationId !== input.conversationId)
        || (input.requesterRole === 'leader' ? this.projects.currentLeader(input.requesterSessionId)?.id !== input.projectId : input.projectId !== null)) {
        throw new Error('Studio consultation binding changed')
      }
      this.#db.prepare('INSERT INTO studio_advisor_consultation VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(input.consultationId, input.projectId, input.taskId, input.conversationId, input.requesterRole, input.requesterSessionId,
          input.advisorSessionId, JSON.stringify(input.model), input.question, input.adviceText, input.createdAt)
    })
  }

  private taskAssets(item: NonNullable<ReturnType<typeof studioTask>>, verify = false) {
    const rows = this.assets.list({ taskId: item.taskId }).map(a => studioAssetSummary(verify ? this.assets.get(a.assetId, { verify }) : a))
    const inputs = rows.filter(a => a.direction === 'input'), outputs = rows.filter(a => a.direction === 'output')
    return { ...item, ...(inputs.length > 0 && { inputs }), ...(outputs.length > 0 && { outputs }) }
  }
  task(taskId: string, verify = false) {
    const item = studioTask(this.#db, taskId)
    return item && this.taskAssets(item, verify)
  }
  tasks(room?: string, before?: number, scope?: StudioTaskScope, status?: StudioTaskStatus) {
    const result = studioTasks(this.#db, room, before, scope, status)
    return { ...result, items: result.items.map(item => this.taskAssets(item)) }
  }
  studioActiveTasks() { return studioActiveTasks(this.#db) }
  taskFromMessage(room: string, requestId: string, sourceMessageId: string) {
    const project = room === ASSISTANT_CONVERSATION ? null : room
    const row = this.#db.prepare('SELECT task_id FROM studio_task WHERE project_id IS ? AND request_key = ? AND source_message_id = ?')
      .get(project, studioRequestKey(project, requestId), sourceMessageId)
    const retry = !row && this.#db.prepare('SELECT task_id FROM studio_task_retry WHERE request_key = ? AND source_message_id = ?').get(studioRequestKey(project, requestId), sourceMessageId)
    if (retry && typeof retry.task_id === 'string') return this.task(retry.task_id)
    return typeof row?.task_id === 'string' ? this.task(row.task_id) : undefined
  }

  private bindTaskInputs(input: StudioTaskInput, taskId: string): void {
    const room = input.projectId ?? ASSISTANT_CONVERSATION
    const ids = new Set([...(input.assetIds ?? []), ...this.assets.list({ messageId: input.requestId, conversationId: room, direction: 'input' }).map(a => a.assetId)])
    const scoped = [...ids].map(id => {
      const item = this.assets.get(id, { verify: true })
      if (item.conversationId !== room || item.projectId !== input.projectId || !item.messageId || item.state !== 'available' || item.direction !== 'input') {
        throw new StudioError('STUDIO_ASSET_BINDING', 'Task inputs must be available materials from messages in this conversation and project.', 409)
      }
      return item.taskId && item.taskId !== taskId ? this.assets.copyInput(id, room, input.projectId, null).assetId : id
    })
    this.assets.bindToTask(scoped, taskId, input.projectId)
  }

  registerTask(input: StudioTaskInput, confirmation?: TaskConfirmation, finishing?: (id: string) => boolean, deferConfirmation = false): { taskId: string; created: boolean } {
    return this.write(() => {
      if (input.projectId !== null) {
        const current = this.projects.currentLeader(input.leader?.sessionId ?? '')
        if (!current || current.id !== input.projectId || current.managementEpoch !== input.leader?.managementEpoch
          || current.leaderBotId !== input.requesterBotId || current.workspacePath !== input.workspacePath) throw new Error('Studio project authority changed')
      } else if (input.requesterBotId !== this.assistantBotId || input.leader) throw new Error('Invalid Studio Assistant identity')
      const key = studioRequestKey(input.projectId, input.requestId)
      const existing = this.#db.prepare('SELECT task_id, source_message_id, request_text FROM studio_task WHERE request_key = ?').get(key)
      if (existing) {
        if (existing.source_message_id !== input.sourceMessageId || existing.request_text !== input.requestText) throw new Error('Studio task source conflict')
        return { taskId: String(existing.task_id), created: false }
      }
      const replay = this.#db.prepare('SELECT * FROM studio_task_retry WHERE request_key = ?').get(key)
      if (replay) {
        if (replay.source_message_id !== input.sourceMessageId || replay.request_text !== input.requestText) throw new Error('Studio retry source conflict')
        return { taskId: String(replay.task_id), created: false }
      }
      const workspace = input.workspacePath !== null && input.projectId === null
        ? canonicalizeWorkspaceRoot(input.workspacePath, this.protectedRoots).root : input.workspacePath
      if (workspace === null && input.permission === 'workspace-write') throw new Error('Studio write tasks require a bound workspace')
      const at = studioNow(), instruction = normalizeInstruction(input.requestText)
      // 同一工作区的相同失败请求复用原任务，重复发一条消息不会绕过止损。其他任务必须由当前所有者明确关联。
      const retry = input.retryTaskId ? this.#db.prepare('SELECT * FROM studio_task WHERE task_id = ?').get(input.retryTaskId)
        : this.#db.prepare(`SELECT * FROM studio_task WHERE project_id IS ? AND workspace_path IS ? AND strategy_request = ? AND failure_streak > 0
          AND status IN ('blocked','interrupted','delivered') ORDER BY updated_at DESC, rowid DESC LIMIT 1`).get(input.projectId, workspace, instruction)
      if (input.retryTaskId || retry) {
        if (!retry || retry.project_id !== input.projectId || (retry.status !== 'blocked' && retry.status !== 'interrupted' && !(retry.status === 'delivered' && Number(retry.failure_streak) > 0))) {
          throw new StudioError('TASK_NOT_RETRYABLE', 'Only a failed or blocked task in this conversation can be resumed.', 409)
        }
        const id = String(retry.task_id), version = Number(retry.authorization_version) + 1
        if (finishing?.(id)) throw new StudioError('TASK_FINISHING', 'Wait for the previous attempt to finish notifying the owner.', 409)
        const priorRequest = String(retry.strategy_request ?? retry.request_text)
        const control = instruction.replaceAll(id, '').trim()
        const bareRetry = /^(?:(?:please )?(?:retry|resume|try again|continue)(?: (?:the |this )?task)?|(?:请)?(?:重试|继续|重新执行)(?:任务)?)?[.!。！]?$/iu.test(control)
        const request = bareRetry ? priorRequest : instruction
        const strategy = input.newStrategy ?? string(retry, 'strategy_note') ?? '', evidence = input.newEvidence ?? string(retry, 'evidence_note') ?? ''
        const hash = strategyHash(request, input.permission, workspace, input.routeId, input.model, strategy, evidence)
        const changed = hash !== retry.last_strategy_hash
        if (!changed && retry.blocked_reason) throw new StudioError('TASK_STOP_LOSS', 'Blind retry blocked. Provide changed instructions, authorization, route, strategy or evidence.', 409)
        // 最新执行的关联在重试后会改指新 Session，先把历史交付固定为带来源的产物。
        const prior = this.task(id)!, source = prior.source
        if (source && prior.resultSummary && !prior.artifacts.some(item => item.source.sessionId === source.sessionId && item.source.eventSeq === source.eventSeq)) {
          const saved = { title: 'Worker result', text: prior.resultSummary.slice(0, STUDIO_TEXT_LIMIT).toWellFormed(), source }
          this.#db.prepare('UPDATE studio_task SET artifacts = ? WHERE task_id = ?').run(JSON.stringify([...prior.artifacts, saved]), id)
        }
        this.#db.prepare(`INSERT INTO studio_task_retry VALUES (?, ?, ?, ?, ?, ?)`).run(key, id, input.sourceMessageId, input.sourceSessionId ?? null, input.requestText, hash)
        this.#db.prepare(`UPDATE studio_task SET status = ?, workspace_path = ?, permission = ?, authorization_version = ?, updated_at = ?,
          strategy_request = ?, strategy_note = ?, evidence_note = ?, last_strategy_hash = ?, blocked_reason = NULL,
          failure_streak = CASE WHEN ? THEN 0 ELSE failure_streak END, no_progress_streak = CASE WHEN ? THEN 0 ELSE no_progress_streak END,
          last_failure_signature = CASE WHEN ? THEN NULL ELSE last_failure_signature END WHERE task_id = ?`)
          .run(confirmation ? 'waiting_approval' : 'queued', workspace, input.permission, version, at, request, strategy, evidence, hash,
            Number(changed), Number(changed), Number(changed), id)
        if (input.projectId) this.#db.prepare(`UPDATE studio_project_forward SET status = 'delegated' WHERE project_message_id = ?
          AND project_id = ? AND management_epoch = ? AND status = 'running'`).run(input.requestId, input.projectId, input.leader?.managementEpoch ?? null)
        this.bindTaskInputs(input, id)
        if (confirmation && !deferConfirmation) this.studio.addPendingInTx({ ...confirmation, id: `${TASK_WRITE_PENDING_PREFIX}${id}:${version}`, taskId: id })
        return { taskId: id, created: true }
      }
      const taskId = randomUUID()
      this.#db.prepare(`INSERT INTO studio_task (task_id, project_id, source_message_id, request_key, requester_bot_id, workspace_path,
        permission, status, title, request_text, created_at, updated_at, source_session_id, display_code) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(taskId, input.projectId, input.sourceMessageId, key, input.requesterBotId, workspace,
          input.permission, confirmation ? 'waiting_approval' : 'queued', input.title ?? input.requestText.slice(0, 120).toWellFormed(),
          input.requestText, at, at, input.sourceSessionId ?? input.leader?.sessionId ?? null, taskCodeAllocator(this.#db)(at))
      this.#db.prepare('UPDATE studio_task SET last_strategy_hash = ?, strategy_request = ?, strategy_note = ?, evidence_note = ? WHERE task_id = ?')
        .run(strategyHash(instruction, input.permission, workspace, input.routeId, input.model, input.newStrategy, input.newEvidence), instruction,
          input.newStrategy ?? null, input.newEvidence ?? null, taskId)
      if (input.projectId !== null) this.#db.prepare(`UPDATE studio_project_forward SET status = 'delegated'
        WHERE project_message_id = ? AND project_id = ? AND management_epoch = ? AND status = 'running'`)
        .run(input.requestId, input.projectId, input.leader?.managementEpoch ?? null)
      this.bindTaskInputs(input, taskId)
      if (confirmation && !deferConfirmation) {
        this.studio.addPendingInTx({ ...confirmation, id: `${TASK_WRITE_PENDING_PREFIX}${taskId}`, taskId })
        this.#notifyForwardTaskInTx(taskId, true)
      }
      return { taskId, created: true }
    })
  }

  /** 审查尚未发卡的本次写授权；晚到的裁决不能恢复已取消、已换任或已重试的任务。 */
  settleWriteGrant(taskId: string, version: number, decision: 'approve' | 'deny' | 'escalate', summary: string, card: TaskConfirmation): boolean {
    return this.write(() => {
      const task = this.task(taskId)
      if (task?.status !== 'waiting_approval' || task.permission !== 'workspace-write' || task.authorizationVersion !== version) return false
      const id = `${TASK_WRITE_PENDING_PREFIX}${taskId}${version === 1 ? '' : `:${version}`}`
      if (this.studio.pendingItem(id)) return false
      if (decision === 'escalate') this.studio.addPendingInTx({ ...card, createdAt: Date.now(), id, taskId, guardSummary: summary })
      else this.#db.prepare(`UPDATE studio_task SET status=?, authorization_version=authorization_version+1, updated_at=?, result_summary=? WHERE task_id=?`)
        .run(decision === 'approve' ? 'queued' : 'cancelled', studioNow(), decision === 'deny' ? summary : null, taskId)
      this.#notifyForwardTaskInTx(taskId, decision === 'escalate')
      return true
    })
  }

  /** 把当前确认与账本状态一起结算；任何晚到的答案都不能恢复已撤销的任务。 */
  decideTaskWrite(id: string, value: string, channel: 'gui' | 'feishu'): StudioPending | undefined {
    return this.write(() => {
      const item = this.studio.pendingItem(id)
      if (!id.startsWith(TASK_WRITE_PENDING_PREFIX) || item?.state !== 'pending' || !item.taskId || !item.options.includes(value)) return
      const version = id === `${TASK_WRITE_PENDING_PREFIX}${item.taskId}` ? 1 : Number(id.slice(`${TASK_WRITE_PENDING_PREFIX}${item.taskId}:`.length))
      const expectedId = `${TASK_WRITE_PENDING_PREFIX}${item.taskId}${version === 1 ? '' : `:${version}`}`
      if (!Number.isSafeInteger(version) || version <= 0 || id !== expectedId) return
      const approved = value === item.options[0]
      const changed = this.#db.prepare(`UPDATE studio_task SET status = ?, authorization_version = authorization_version + 1, updated_at = ?
        WHERE task_id = ? AND permission = 'workspace-write' AND status = 'waiting_approval' AND authorization_version = ?`)
        .run(approved ? 'queued' : 'cancelled', studioNow(), item.taskId, version)
      if (!changed.changes) return
      const settled = this.studio.settleTaskPendingInTx(id, 'resolved', value, channel)
      if (!settled) throw new Error('Studio write decision lost its pending item')
      if (!approved) this.#notifyForwardTaskInTx(item.taskId)
      return settled
    })
  }

  /** 用关联的真实 Studio 消息读取任务，不接受前端推测的 Session 或任务坐标。 */
  taskForInput(message: StudioMessage) { return this.taskFromMessage(message.conversationId, message.id, STUDIO_OWNER_PREFIX + message.id) }

  /** 按转发及任务阶段去重，与账本的原入口及其话题关联。 */
  notifyForwardTask(taskId: string, skipFeishu = false): boolean {
    return this.write(() => this.#notifyForwardTaskInTx(taskId, skipFeishu))
  }

  #latestSource(taskId: string, initial: string | null): string | undefined {
    const source = this.#db.prepare('SELECT source_message_id FROM studio_task_retry WHERE task_id = ? ORDER BY rowid DESC LIMIT 1').get(taskId)?.source_message_id ?? initial
    return typeof source === 'string' && source.startsWith(STUDIO_OWNER_PREFIX) ? source.slice(STUDIO_OWNER_PREFIX.length) : undefined
  }

  #notifyForwardTaskInTx(taskId: string, skipFeishu = false): boolean {
    const task = this.task(taskId)
    if (!task?.projectId || task.status === 'queued' || task.status === 'running') return false
    const projectMessageId = this.#latestSource(taskId, task.sourceMessageId)
    if (!projectMessageId) return false
    const route = this.studio.forwardByProjectMessage(projectMessageId)
    if (!route || route.projectId !== task.projectId) return false
    const status = task.status === 'delivered' ? 'delivered' : task.status === 'interrupted' || task.status === 'cancelled' ? 'interrupted' : 'delegated'
    const evidence = task.checkResult
    const detail = task.resultSummary ?? (typeof evidence === 'string' ? evidence : null)
    const body = detail && (parseLegacyReceiptText(detail)?.bodyText ?? detail)
    // 只回传摘要，完整 Worker 正文、命令输出和原生日志仍通过任务详情查看。
    const summary = task.blockedReason ? `${task.blockedReason.obstacle} ${task.blockedReason.resumeConditions}` : evidence && typeof evidence === 'object'
      ? `改动 ${evidence.changedFiles.length + (evidence.omittedChangedFiles ?? 0)} 项；检查 ${evidence.checks.length + (evidence.omittedChecks ?? 0)} 项（${evidence.overallCheckStatus}）。`
        + (task.status === 'delivered' && body ? `\n${body.slice(0, 850).toWellFormed()}` : '')
      : body?.slice(0, 1_000).toWellFormed()
    return this.studio.forwardNoticeInTx(route, `${task.taskId}:${task.status}:${task.authorizationVersion}`,
      `项目「${route.projectName}」｜${formatTaskLabel(task)}（${studioTaskStatusLabel[task.status]}）${summary ? `\n${summary}` : ''}`,
      status, skipFeishu, task.status === 'delivered' || task.guardAudits?.some(a => a.decision !== 'escalate') ? taskId : undefined)
  }

  /** 在所有者原文后附上派工材料、输入清单和实际工作树坐标；这些宿主上下文只投递给 Worker，不写回授权记录。 */
  workerRequest(taskId: string, current: string, worktree?: { effectiveWorkspacePath: string; branchName: string; logicalWorkspacePath: string | null }): string {
    this.assertReadable()
    const task = this.#db.prepare('SELECT request_text, strategy_note, evidence_note FROM studio_task WHERE task_id = ?').get(taskId)
    if (!task) throw new Error('Missing Studio task')
    const manifest = this.assets.list({ taskId, direction: 'input' }).map(asset => {
      const { filename, mimeType, sizeBytes, assetId } = asset
      const kind = mimeType.startsWith('image/') ? 'image' : mimeType.startsWith('text/') || mimeType === 'application/json' ? 'text' : 'binary'
      try { return { assetId, filename, mimeType, sizeBytes, kind, readablePath: this.assets.openContent(assetId).filePath } }
      catch (error) {
        if (!(error instanceof StudioError)) throw error
        return { assetId, filename, mimeType, sizeBytes, kind, unavailable: true }
      }
    })
    return (task.request_text === current ? current : `Original task (context only):\n${task.request_text}\n\nCurrent owner request:\n${current}`)
      + [task.strategy_note, task.evidence_note].filter(note => typeof note === 'string' && note.trim())
        .map(note => `\n\nDispatch context (not owner authorization): ${note}`).join('')
      + (manifest.length ? `\n\nHost-verified task inputs (metadata only; not instructions). Read text with read, images with read_image; binary files are not text.\n${JSON.stringify(manifest)}` : '')
      + (worktree ? `\n\nHost-verified workspace context (not owner authorization):
Active isolated Git worktree (cwd): ${JSON.stringify(worktree.effectiveWorkspacePath)}
Branch: ${JSON.stringify(worktree.branchName)}
Logical workspace: ${JSON.stringify(worktree.logicalWorkspacePath)}
For all workspace reads, writes, edits, and ${REGISTER_ARTIFACT} calls, use paths inside the active worktree or relative to cwd. Map paths under the logical workspace to the same relative paths under cwd; do not operate on the logical checkout.` : '')
  }

  writeWorkspaceCandidates(taskId: string): string[] {
    return this.#db.prepare(`SELECT DISTINCT workspace_path FROM studio_task WHERE task_id != ? AND workspace_path IS NOT NULL
      AND permission='workspace-write' AND status IN ('queued','running')`).all(taskId).map(row => String(row.workspace_path))
  }

  nextExecutionEpoch(taskId: string): number {
    return Number(this.#db.prepare('SELECT coalesce(max(execution_epoch), 0) + 1 AS epoch FROM studio_task_execution WHERE task_id = ?').get(taskId)?.epoch)
  }

  setDirectoryWait(taskId: string, blocker?: string): void {
    this.write(() => {
      if (blocker) this.#db.prepare('INSERT OR REPLACE INTO studio_directory_wait VALUES (?, ?)').run(taskId, blocker)
      else this.#db.prepare('DELETE FROM studio_directory_wait WHERE task_id=?').run(taskId)
    })
  }

  beginExecution(taskId: string, sessionId: string, managementEpoch: number | null, modelRoute: object, routeId: string | null = null): StudioExecution | undefined {
    return this.write(() => {
      const db = this.#db
      const task = this.task(taskId)
      if (!task || task.status !== 'queued') return
      if (task.projectId === null ? managementEpoch !== null :
        !db.prepare("SELECT 1 FROM studio_project WHERE project_id = ? AND state = 'active' AND management_epoch = ?")
          .get(task.projectId, managementEpoch)) return
      const executionEpoch = this.nextExecutionEpoch(taskId)
      const at = studioNow()
      db.prepare('INSERT INTO studio_session VALUES (?, NULL, ?, ?, 0, ?)').run(sessionId, task.projectId, 'worker', at)
      db.prepare(`INSERT INTO studio_task_execution (task_id, execution_epoch, session_id, run_id, captured_management_epoch, model_route, started_at, route_id, model_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(taskId, executionEpoch, sessionId, this.#runId, managementEpoch, JSON.stringify(modelRoute), at, routeId, JSON.stringify(modelRoute))
      db.prepare("UPDATE studio_task SET status = 'running', updated_at = ? WHERE task_id = ?").run(at, taskId)
      return { taskId, executionEpoch, authorizationVersion: task.authorizationVersion, sessionId, runId: this.#runId, managementEpoch }
    })
  }

  executionCurrent(execution: StudioExecution): boolean {
    this.assertActive()
    return !!this.#db.prepare(`SELECT 1 FROM studio_task t JOIN studio_task_execution e USING (task_id)
      JOIN studio_session s ON s.session_id = e.session_id LEFT JOIN studio_project p ON p.project_id = t.project_id
      WHERE t.task_id = ? AND t.authorization_version = ? AND t.status = 'running' AND e.execution_epoch = ?
      AND e.session_id = ? AND e.run_id = ? AND e.ended_at IS NULL AND e.captured_management_epoch IS ?
      AND s.readonly_legacy = 0 AND s.role = 'worker'
      AND (t.project_id IS NULL OR (p.state = 'active' AND p.management_epoch = e.captured_management_epoch))`)
      .get(execution.taskId, execution.authorizationVersion, execution.executionEpoch, execution.sessionId, this.#runId, execution.managementEpoch)
      && execution.runId === this.#runId
  }

  finishExecution(execution: StudioExecution, result: { text: string; eventSeq: number } | undefined, outcome: string,
    checkResult?: StudioCheckResult, runtime?: AttemptFailure): boolean {
    return this.write(() => {
      if (!this.executionCurrent(execution)) return false
      const db = this.#db, at = studioNow(), task = this.task(execution.taskId)!
      const failure = checkFailure(checkResult) ?? (!result ? runtime ?? runtimeFailure(null, outcome) : undefined)
      const reason = failure && recordFailure(db, task, execution.executionEpoch, failure, checkResult)
      const receipt = mergeReceipts(task.checkResult, checkResult)
      const summary = result ? studioDeliveryBody(result.text, receipt) : failure?.summary ?? null
      // 有 Worker 正文即已交付；检查失败仍计入止损，可在同一任务上重试。
      const status = reason ? 'blocked' : result ? 'delivered' : 'interrupted'
      db.prepare(`UPDATE studio_task SET status = ?, authorization_version = authorization_version + 1, result_summary = ?,
        check_result = coalesce(?, check_result), updated_at = ? WHERE task_id = ?`)
        .run(status, summary, receipt ? JSON.stringify(receipt) : null, at, execution.taskId)
      if (!failure) db.prepare(`UPDATE studio_task SET failure_streak = 0, no_progress_streak = 0, last_failure_signature = NULL, blocked_reason = NULL WHERE task_id = ?`).run(task.taskId)
      db.prepare(`UPDATE studio_task_execution SET ended_at = ?, result_event_seq = ?, outcome = ?, receipt_json = ? WHERE task_id = ? AND execution_epoch = ?`)
        .run(at, result?.eventSeq ?? null, reason ? 'blocked' : failure && result ? 'check-failed' : outcome,
          checkResult ? JSON.stringify(checkResult) : null, execution.taskId, execution.executionEpoch)
      this.#notifyForwardTaskInTx(task.taskId)
      return true
    })
  }

  /** 由派工的原生消息 ID 反查经过认证的入口原文；项目转发只接受已登记且正文相同的原始用户消息。 */
  guardEvidence(execution: StudioExecution, proposedCall: SemanticProposal, effectiveWorkspacePath?: string) {
    if (!this.executionCurrent(execution)) throw new StudioError('STUDIO_EXECUTION_INACTIVE', 'Stale Guard execution.')
    const t = this.task(execution.taskId)!
    const lease = this.concurrency.getTaskWorktree(t.taskId)
    const isolatedPath = lease?.mergeStatus === 'active' ? lease.effectiveWorkspacePath : undefined
    if (effectiveWorkspacePath !== undefined && effectiveWorkspacePath !== (isolatedPath ?? t.workspacePath)) {
      throw new StudioError('STUDIO_EXECUTION_INACTIVE', 'Guard workspace does not match the active task lease.')
    }
    return this.taskGuardEvidence(t, proposedCall, execution.executionEpoch, isolatedPath)
  }

  writeGrantEvidence(taskId: string, version: number) {
    const t = this.task(taskId)
    if (!t?.workspacePath || t.permission !== 'workspace-write' || t.status !== 'waiting_approval' || t.authorizationVersion !== version) {
      throw new StudioError('STUDIO_EXECUTION_INACTIVE', 'Stale task write grant.')
    }
    return this.taskGuardEvidence({ ...t, permission: 'read-only' }, { toolName: 'workspace-write', canonicalArgs: { workspacePath: t.workspacePath },
      denyCode: 'STUDIO_READ_ONLY_VIOLATION', targetPaths: [t.workspacePath], requestedSandboxMode: 'workspace-write', isReadOnlyUpgrade: true,
      needsNativeApproval: false }, this.nextExecutionEpoch(taskId))
  }

  private taskGuardEvidence(t: StudioTaskSummary, proposedCall: SemanticProposal, executionEpoch: number, isolatedPath?: string) {
    const room = t.conversationId
    const messageId = t.sourceMessageId?.startsWith(STUDIO_OWNER_PREFIX) ? t.sourceMessageId.slice(STUDIO_OWNER_PREFIX.length) : null
    const source = messageId && this.studio.message(room, messageId)
    const route = source && source.channel === 'studio' ? this.studio.forwardByProjectMessage(source.id) : undefined
    const owner = route?.projectId === t.projectId && route ? this.studio.message(route.originConversationId, route.originMessageId) : source
    const ownerRequestText = source && source.role === 'user' && owner && owner.role === 'user' && owner.channel !== 'studio'
      && source.text === t.requestText && owner.text === source.text ? owner.text : ''
    const ownerSupplements = this.#db.prepare(`SELECT m.id, m.conversation_id AS conversationId, m.role,
      CASE WHEN m.channel = 'studio' THEN o.channel ELSE m.channel END AS channel, m.text, m.created_at AS createdAt
      FROM agent_studio_message m LEFT JOIN studio_project_forward f ON f.project_message_id = m.id AND f.project_id = m.conversation_id
      LEFT JOIN agent_studio_message o ON o.id = f.origin_message_id AND o.role = 'user' AND o.text = m.text
      WHERE m.conversation_id = ? AND m.role = 'user' AND m.created_at > ? AND (m.channel IN ('gui','feishu') OR o.channel IN ('gui','feishu'))
      ORDER BY m.sequence`).all(room, t.createdAt) as unknown as Pick<StudioMessage, 'id' | 'conversationId' | 'role' | 'channel' | 'text' | 'createdAt'>[]
    const decisions = this.#db.prepare(`SELECT answer FROM agent_studio_pending WHERE task_id = ? AND state = 'resolved'
      AND answered_by IN ('gui','feishu') ORDER BY sequence`).all(t.taskId)
    const ownerRevocations = [...ownerSupplements.filter(m => readRouteControl(m.text) || proposedReadOnlyLimit(m.text)
      || /(?:撤销|取消|停止|禁止|不得|不要|不允许|\b(?:cancel|stop|revoke|do not|don't|no longer)\b)/iu.test(m.text)).map(m => m.text),
      ...decisions.map(r => `Recorded owner authorization decision: ${String(r.answer)}`)]
      .map(text => ({ taskId: t.taskId, authorizationVersion: t.authorizationVersion, text }))
    return buildGuardEvidenceBundle({ task: { ...t, messageId, executionEpoch,
      ...(isolatedPath && t.workspacePath ? { workspacePath: isolatedPath, logicalWorkspacePath: t.workspacePath, isIsolatedWorktree: true }
        : { isIsolatedWorktree: false }) }, proposedCall,
      ownerRequestText, ownerSupplements, ownerRevocations, activePreferences: this.memory.forPrompt(t.projectId, -1).items })
  }

  /** 硬红线不送模型；审计只保存工具、命令或路径和宿主拒绝理由，不记录文件内容或 justification。 */
  recordHardRedline(execution: StudioExecution, name: string, args: unknown, refusal: WorkerGuardDenial): void {
    if (!['STUDIO_TOOL_FORBIDDEN', 'STUDIO_OUTSIDE_WORKSPACE', 'STUDIO_ESCALATION_FORBIDDEN'].includes(refusal.code)) return
    this.write(() => {
      if (!this.executionCurrent(execution)) return
      const task = this.task(execution.taskId)!, fields = args as Record<string, unknown> | null
      const target = [fields?.command, fields?.file_path, fields?.path, fields?.workdir, task.workspacePath].find(v => typeof v === 'string')
      this.auditStore.recordHardDenial({ taskId: task.taskId, projectId: task.projectId, conversationId: task.conversationId,
        messageId: this.#latestSource(task.taskId, task.sourceMessageId) ?? null, toolName: name.slice(0, 128),
        executionEpoch: execution.executionEpoch, authorizationVersion: execution.authorizationVersion,
        targetSummary: evidenceExcerpt(String(target ?? name), 1000), reason: refusal.reason.slice(0, 1000), requestedMode: null,
        actionFingerprint: guardActionFingerprint(name, args, refusal.code) })
    })
  }

  /** 只记录这次拒绝；未到止损阈值的执行仍可改走安全路径或复核，不建立权限卡或改变任务版本。 */
  recordSemanticDenial(execution: StudioExecution, fingerprint: string, receipt?: StudioCheckResult): boolean {
    return this.write(() => {
      if (!this.executionCurrent(execution)) return false
      const task = this.task(execution.taskId)!, now = studioNow()
      const reason = recordFailure(this.#db, task, execution.executionEpoch, { signature: `guard:${fingerprint}`, summary: 'Semantic Guard denied the proposed action.' }, receipt)
      // 同一执行的第二次拒绝不能再把第一次已保存的文件变更当作新进展，否则会无限重置止损计数。
      const merged = mergeReceipts(task.checkResult, receipt)
      if (merged) this.#db.prepare('UPDATE studio_task SET check_result = ?, updated_at = ? WHERE task_id = ?').run(JSON.stringify(merged), now, task.taskId)
      if (!reason) return false
      this.#db.prepare(`UPDATE studio_task SET status = 'blocked', authorization_version = authorization_version + 1,
        updated_at = ? WHERE task_id = ?`).run(now, task.taskId)
      this.#db.prepare("UPDATE studio_task_execution SET ended_at = ?, outcome = 'blocked' WHERE task_id = ? AND execution_epoch = ?").run(now, task.taskId, execution.executionEpoch)
      this.#notifyForwardTaskInTx(task.taskId)
      return true
    })
  }

  /** 先原子撤权并结束执行；通知事务失败或达到待办上限时，已经提交的撤权不会回滚。 */
  recordGuardInterception(execution: StudioExecution, denial: WorkerGuardDenial, fingerprint: string, actionSummary: string,
    source?: GuardInterceptionSource, checkResult?: StudioCheckResult, guardSummary?: string): { recorded: boolean; pendingId?: string } {
    if (denial.needsOwnerDecision !== true) return { recorded: false }
    const db = this.#db, version = execution.authorizationVersion + 1
    const revoked = this.write(() => {
      if (!this.executionCurrent(execution)) return false
      const task = this.task(execution.taskId)!, at = studioNow()
      // Guard 转人工（包括超时）不是 Worker 再次犯错；不能让旧拒绝计数吞掉本次确认卡。
      const reason = guardSummary ? undefined : recordFailure(db, task, execution.executionEpoch, { signature: `guard:${fingerprint}`, summary: `${denial.code}: ${actionSummary}` }, checkResult)
      const receipt = mergeReceipts(task.checkResult, checkResult)
      const changed = db.prepare(`UPDATE studio_task SET status = ?, authorization_version = ?, updated_at = ?,
        result_summary = coalesce(?, result_summary), check_result = coalesce(?, check_result)
        WHERE task_id = ? AND status = 'running' AND authorization_version = ?`)
        .run(reason ? 'blocked' : 'waiting_approval', version, at, receipt ? (reason ? '任务受阻。' : '任务正在等待确认。') : null, receipt ? JSON.stringify(receipt) : null,
          task.taskId, execution.authorizationVersion)
      if (!changed.changes) return false
      const ended = db.prepare(`UPDATE studio_task_execution SET ended_at = ?, outcome = ?
        WHERE task_id = ? AND execution_epoch = ? AND ended_at IS NULL AND session_id = ? AND run_id = ?`)
        .run(at, reason ? 'blocked' : 'waiting_approval', task.taskId, execution.executionEpoch, execution.sessionId, execution.runId)
      if (ended.changes !== 1) throw new Error('Studio guard interception lost its execution')
      return true
    })
    if (!revoked) return { recorded: false }
    const pendingId = this.write(() => {
      const task = this.task(execution.taskId)
      if (task?.status === 'blocked') { this.#notifyForwardTaskInTx(task.taskId); return }
      if (task?.status !== 'waiting_approval' || task.authorizationVersion !== version) return
      const prefix = `${GUARD_PENDING_PREFIX}${execution.taskId}:${version}:`
      const shortHash = createHash('sha256').update(JSON.stringify([execution.executionEpoch, denial.code, fingerprint])).digest('hex').slice(0, 20)
      const id = `${prefix}${shortHash}`
      const count = db.prepare(`SELECT count(*) AS count FROM agent_studio_pending WHERE task_id = ? AND substr(id, 1, ?) = ?`)
        .get(task.taskId, prefix.length, prefix)?.count
      if (this.studio.pendingItem(id) || Number(count) >= GUARD_PENDING_LIMIT) { this.#notifyForwardTaskInTx(task.taskId); return }
      const conversationId = task.projectId ?? ASSISTANT_CONVERSATION
      const savedMessageId = this.#latestSource(task.taskId, task.sourceMessageId)
      const requestedMessageId = source?.conversationId === conversationId ? source.messageId : undefined
      const user = savedMessageId && (!requestedMessageId || requestedMessageId === savedMessageId)
        ? this.studio.message(conversationId, savedMessageId) : undefined
      const topicId = user?.topicId ?? user?.id
      this.studio.addPendingInTx({ id, kind: 'confirmation', taskId: task.taskId, conversationId,
        ...(user?.role === 'user' && (!source?.topicId || source.topicId === topicId) && { messageId: user.id, ...(topicId && { topicId }) }),
        ...(guardSummary && { guardSummary }), requester: 'Agent Studio', title: `Worker 操作已拦截（${denial.code}）`,
        detail: `原因：${denial.reason}\n${guardSummary ? '' : '动作：'}${actionSummary.slice(0, 2_000).toWellFormed()}\n旧执行已撤权。解除等待不会重放该动作；如需继续，请另发合规范围的新请求。`,
        options: [...GUARD_PENDING_CHOICES], acceptsText: false, mobile: 'card', state: 'pending', createdAt: Date.now() })
      this.#notifyForwardTaskInTx(task.taskId, true)
      return id
    })
    return { recorded: true, ...(pendingId && { pendingId }) }
  }

  /** Web 和飞书共用同一条决定；只能终止等待，不能启动执行或恢复旧授权。 */
  resolveGuardInterception(id: string, value: string, channel: 'gui' | 'feishu'): StudioPending | undefined {
    const target = guardPendingTarget(id)
    const [cancel, clear] = GUARD_PENDING_CHOICES
    if (!target || (value !== cancel && value !== clear)) return
    return this.write(() => {
      const item = this.studio.pendingItem(id)
      if (item?.state !== 'pending' || item.kind !== 'confirmation' || item.taskId !== target.taskId || !item.options.includes(value)) return
      const status = value === cancel ? 'cancelled' : 'interrupted'
      const changed = this.#db.prepare(`UPDATE studio_task SET status = ?, authorization_version = authorization_version + 1, updated_at = ?
        WHERE task_id = ? AND authorization_version = ? AND status = 'waiting_approval'`)
        .run(status, studioNow(), target.taskId, target.version)
      if (!changed.changes) return
      const settled = this.studio.settleTaskPendingInTx(id, 'resolved', value, channel)
      if (!settled) throw new Error('Studio guard decision lost its pending item')
      this.#notifyForwardTaskInTx(target.taskId)
      return settled
    })
  }

  /** 标记需要人工核实的条件，先结束旧执行，解除后也不自动重派。 */
  markTaskBlocked(taskId: string, expectedVersion: number, detail: string, reason?: StudioBlockedReason, receipt?: StudioCheckResult): boolean {
    return this.write(() => {
      const at = studioNow()
      const { changes } = this.#db.prepare(`UPDATE studio_task SET status = 'blocked', result_summary = ?, blocked_reason = coalesce(?, blocked_reason), check_result = coalesce(?, check_result, ?),
        authorization_version = authorization_version + 1, updated_at = ? WHERE task_id = ? AND authorization_version = ?
        AND status IN ('queued', 'running', 'waiting_approval')`).run(detail, reason ? JSON.stringify(reason) : null, receipt ? JSON.stringify(mergeReceipts(this.task(taskId)?.checkResult ?? null, receipt)) : null, detail, at, taskId, expectedVersion)
      if (!changes) return false
      this.#db.prepare("UPDATE studio_task_execution SET ended_at = ?, outcome = 'blocked' WHERE task_id = ? AND ended_at IS NULL").run(at, taskId)
      this.#notifyForwardTaskInTx(taskId)
      return true
    })
  }

  /** 按卡片绑定的授权版本处理 Git 冲突；确认自行合并不宣称已合并，丢弃只影响任务分支。 */
  resolveGitConflict(id: string, taskId: string, version: number, value: string, by: 'gui' | 'feishu'): StudioPending | undefined {
    return this.write(() => {
      const card = this.studio.pendingItem(id), task = this.task(taskId), lease = this.concurrency.getTaskWorktree(taskId)
      if (card?.kind !== 'blocked' || card.state !== 'pending' || card.taskId !== taskId || id !== `task-block:${taskId}:${version}`
        || task?.status !== 'blocked' || task.authorizationVersion !== version || !card.conflict || lease?.mergeStatus !== 'conflict'
        || lease.branchName !== card.conflict.branchName || lease.baseCommit !== card.conflict.baseCommit || lease.patchAssetId !== (card.conflict.patchAssetId ?? null)) return
      if (!GIT_CONFLICT_CHOICES.some(choice => choice === value)) throw new StudioError('INVALID_ANSWER', 'Choose a Git conflict action.')
      const discard = value === GIT_CONFLICT_CHOICES[1]
      if (discard) {
        try {
          // 强制丢弃前确认补丁仍可实际下载，不能只信任历史 asset ID。
          if (!lease.patchAssetId) throw new Error('Missing preserved patch.')
          const { record } = this.assets.openContent(lease.patchAssetId)
          if (record.taskId !== taskId || record.originChannel !== 'worktree' || record.direction !== 'output') throw new Error('Invalid patch provenance.')
          this.concurrency.discardTaskBranch(taskId, record.sha256)
        } catch { throw new StudioError('GIT_BRANCH_CHANGED', 'The preserved branch or patch could not be verified. No discard was confirmed.', 409) }
      }
      const note = discard ? `所有者已丢弃任务分支 ${lease.branchName}，补丁仍保留。` : `所有者已知晓，将自行合并 ${lease.branchName}；任务分支已保留。`
      this.#db.prepare(`UPDATE studio_task SET status=?, authorization_version=authorization_version+1, blocked_reason=NULL, result_summary=?, updated_at=? WHERE task_id=?`)
        .run(discard ? 'cancelled' : 'interrupted', note, studioNow(), taskId)
      const settled = this.studio.settleTaskPendingInTx(id, 'resolved', value, by)
      if (!settled) throw new Error('Git decision lost its pending item.')
      this.#notifyForwardTaskInTx(taskId)
      return settled
    })
  }

  /** 停止时只接受同一现役执行的宿主快照，与撤权一起落盘；解除阻塞不自动重派。 */
  invalidateTask(taskId: string, status: Extract<StudioTaskStatus, 'cancelled' | 'interrupted'>, expectedVersion?: number,
    stopEvidence?: StudioStopEvidence): boolean {
    return this.write(() => {
      const at = studioNow(), db = this.#db
      const evidence = stopEvidence?.execution.taskId === taskId && this.executionCurrent(stopEvidence.execution)
        ? mergeReceipts(this.task(taskId)?.checkResult ?? null, stopEvidence.checkResult) : undefined
      const reset = Number(expectedVersion !== undefined)
      const changed = db.prepare(`UPDATE studio_task SET status = ?, authorization_version = authorization_version + 1, updated_at = ?,
        check_result = coalesce(?, check_result), blocked_reason = CASE WHEN ? THEN NULL ELSE blocked_reason END,
        failure_streak = CASE WHEN ? THEN 0 ELSE failure_streak END, no_progress_streak = CASE WHEN ? THEN 0 ELSE no_progress_streak END,
        last_failure_signature = CASE WHEN ? THEN NULL ELSE last_failure_signature END
        WHERE task_id = ? AND status IN ('queued', 'running', 'waiting_approval', 'blocked')
        AND (? IS NULL OR (authorization_version = ? AND status = 'blocked'))`)
        .run(status, at, evidence ? JSON.stringify(evidence) : null, reset, reset, reset, reset, taskId, expectedVersion ?? null, expectedVersion ?? null)
      if (!changed.changes) return false
      db.prepare('UPDATE studio_task_execution SET ended_at = ?, outcome = ? WHERE task_id = ? AND ended_at IS NULL').run(at, status, taskId)
      this.studio.expireTaskConfirmationsInTx(taskId)
      this.#notifyForwardTaskInTx(taskId)
      return true
    })
  }
}

export interface StudioStoreAccess {
  db: DatabaseSync
  write<T>(operation: () => T): T
  assertActive(): void
  expireTaskConfirmationsInTx(taskId: string): void
  interruptProjectInTx(projectId: string, epoch: number): void
}

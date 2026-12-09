/** 只读投影不授予 Bot、会话或任务执行权限。 */
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { z } from 'zod'
import { ASSISTANT_CONVERSATION, GIT_CONFLICT_CHOICES, isStudioInternalSession, STUDIO_ACTIVE_TASK_STATUSES, STUDIO_PAGE_SIZE, STUDIO_TEXT_LIMIT, type StudioArtifact, type StudioConsultation, type StudioCheckResult, type StudioPage,
  type StudioTaskConcurrencySummary, type StudioGuardAuditSummary, type StudioPending, type StudioProjectSummary, type StudioRecordRole, type StudioSessionRecord, type StudioTaskScope, type StudioTaskStatus, type StudioTaskSummary } from './protocol.ts'

const at = (value: unknown) => typeof value === 'string' ? Date.parse(value) || 0 : 0
const nullable = (value: unknown) => typeof value === 'string' ? value : null
type Row = Record<string, SQLOutputValue>

export interface StudioProjectRoute extends StudioProjectSummary {
  leaderSessionId?: string
  leaderBotId?: string
  /** 旧库保留 Leader Bot 和分配历史，原会话只供查阅。 */
  readonlyLegacy?: boolean
}

function projectRow(row: Row): StudioProjectSummary {
  return { id: String(row.project_id), name: String(row.name), objective: String(row.objective), workspacePath: nullable(row.workspace_path),
    state: row.state === 'archived' ? 'archived' : 'active', managementEpoch: Number(row.management_epoch) }
}

export function studioProjects(db: DatabaseSync, state: StudioProjectSummary['state'] = 'active'): StudioProjectSummary[] {
  return db.prepare("SELECT * FROM studio_project WHERE state = ? ORDER BY name COLLATE NOCASE, project_id").all(state).map(projectRow)
}

export function studioProject(db: DatabaseSync, id: string): StudioProjectRoute | undefined {
  const row = db.prepare(`SELECT p.*, b.session_id, b.leader_bot_id, s.readonly_legacy FROM studio_project p
    LEFT JOIN studio_project_leader b ON b.project_id = p.project_id AND b.management_epoch = CASE WHEN p.state = 'active' THEN p.management_epoch
      ELSE (SELECT max(x.management_epoch) FROM studio_project_leader x WHERE x.project_id = p.project_id AND x.management_epoch < p.management_epoch) END
    LEFT JOIN studio_session s ON s.session_id = b.session_id WHERE p.project_id = ?`).get(id)
  if (row) return { ...projectRow(row), ...(typeof row.leader_bot_id === 'string' ? { leaderBotId: row.leader_bot_id } : {}),
    ...(row.state === 'active' && typeof row.session_id === 'string' ? { leaderSessionId: row.session_id } : {}),
    ...(row.readonly_legacy === 1 ? { readonlyLegacy: true } : {}) }
}

/** Workspace 已用同一规则隐藏保留格式的 ID；轮询只补充不符合该格式的受管 Session。 */
export function studioHiddenIds(db: DatabaseSync): string[] {
  const hidden: string[] = []
  const sessions = db.prepare('SELECT session_id AS id FROM studio_session UNION SELECT id FROM agent_studio_session ORDER BY id')
  for (const row of sessions.iterate()) {
    const id = String(row.id)
    if (!isStudioInternalSession(id)) hidden.push(id)
  }
  return hidden
}

export function studioRecordRole(value: unknown): StudioRecordRole {
  switch (value) {
    case 'assistant': case 'leader': case 'worker': case 'document-worker': case 'draft-worker':
    case 'study-worker': case 'advisor': case 'subagent': return value
    default: return 'legacy'
  }
}

function sessionRow(row: Row): StudioSessionRecord {
  return { id: String(row.session_id), conversationId: nullable(row.project_id) ?? ASSISTANT_CONVERSATION,
    role: studioRecordRole(row.role), createdAt: at(row.created_at), ...(row.readonly_legacy === 1 ? { readonlyLegacy: true } : {}) }
}

export function studioSession(db: DatabaseSync, id: string): StudioSessionRecord | undefined {
  const row = db.prepare('SELECT * FROM studio_session WHERE session_id = ?').get(id)
  return row && sessionRow(row)
}

function page<T>(rows: Row[], decode: (row: Row) => T): StudioPage<T> {
  const items = rows.slice(0, STUDIO_PAGE_SIZE)
  return { items: items.map(decode), ...(rows.length > items.length ? { next: Number(items.at(-1)?.cursor) } : {}) }
}

export function studioRecords(db: DatabaseSync, query?: string, before?: number): StudioPage<StudioSessionRecord> {
  const term = query?.trim().toLowerCase() ?? ''
  return page(db.prepare(`SELECT rowid AS cursor, * FROM studio_session WHERE (?1 = '' OR instr(lower(session_id), ?1) > 0
    OR instr(lower(coalesce(project_id, 'assistant')), ?1) > 0 OR instr(lower(role), ?1) > 0)
    AND (?2 IS NULL OR rowid < ?2) ORDER BY rowid DESC LIMIT ${STUDIO_PAGE_SIZE + 1}`).all({ '1': term, '2': before ?? null }), sessionRow)
}

const TASK_SELECT = `SELECT t.rowid AS cursor, t.*, p.name AS project_name, e.session_id, e.result_event_seq, e.route_id, e.model_json FROM studio_task t
  LEFT JOIN studio_project p ON p.project_id = t.project_id
  LEFT JOIN studio_task_execution e ON e.task_id = t.task_id AND e.execution_epoch = (
    SELECT max(last.execution_epoch) FROM studio_task_execution last WHERE last.task_id = t.task_id)`

function json(value: unknown, fallback: unknown): unknown {
  if (typeof value === 'string') try { return JSON.parse(value) as unknown } catch { /* 扩展数据不影响基础任务读取。 */ }
  return fallback
}

const savedModel = z.strictObject({ provider: z.string(), model: z.string(), reasoningEffort: z.string().exactOptional() })
const blockedReason = z.strictObject({ obstacle: z.string(), attemptedPaths: z.array(z.string()), resumeConditions: z.string() })
export function studioConsultations(db: DatabaseSync, room: string, taskId?: string, before?: number): StudioPage<StudioConsultation> {
  return page(db.prepare(`SELECT rowid AS cursor, * FROM studio_advisor_consultation WHERE conversation_id = ? AND (? IS NULL OR task_id = ?)
    AND (? IS NULL OR rowid < ?) ORDER BY rowid DESC LIMIT ${STUDIO_PAGE_SIZE + 1}`).all(room, taskId ?? null, taskId ?? null, before ?? null, before ?? null),
  row => ({ consultationId: String(row.consultation_id), conversationId: room, projectId: nullable(row.project_id), taskId: nullable(row.task_id),
    requesterRole: row.requester_role as StudioConsultation['requesterRole'], requesterSessionId: String(row.requester_session_id),
    advisorSessionId: String(row.advisor_session_id), model: savedModel.parse(json(row.model_json, null)), question: String(row.question),
    adviceText: String(row.advice_text), createdAt: Number(row.created_at) }))
}

const checkSchema = z.object({ version: z.literal(1),
  changedFiles: z.array(z.object({ path: z.string(), action: z.enum(['write', 'edit']) })),
  checks: z.array(z.object({ command: z.string(), workdir: z.string(), exitCode: z.int().nullable(), signal: z.string().nullable(),
    timedOut: z.boolean(), aborted: z.boolean(), status: z.enum(['passed', 'failed']), output: z.string() })),
  overallCheckStatus: z.enum(['passed', 'failed', 'not_run']),
  // 无省略时完全省去字段；宿主和 Web 都只接受正的安全整数。
  omittedChecks: z.int().positive().exactOptional(), omittedChangedFiles: z.int().positive().exactOptional(),
}) satisfies z.ZodType<StudioCheckResult>

/** 新版收据和旧文本共用 TEXT 列；未知格式不阻止读取已登记的任务。 */
function taskCheckResult(value: unknown): StudioTaskSummary['checkResult'] {
  if (typeof value !== 'string') return null
  const parsed = checkSchema.safeParse(json(value, null))
  return parsed.success ? parsed.data : value
}

const excerpt = (text: string, limit: number) => text.length > limit ? `${text.slice(0, limit - 1).toWellFormed()}…` : text

function outputLines(outputs: StudioTaskSummary['outputs']): string[] {
  if (!outputs?.length) return []
  return ['交付文件（在 Web Studio 查看/下载）：', ...outputs.slice(0, 16).map(a => `- ${excerpt(JSON.stringify(a.filename), 256)} · ${a.sizeBytes} B · ${a.storageMode}`),
    ...(outputs.length > 16 ? [`- 另有 ${outputs.length - 16} 个文件。`] : [])]
}

/** 交付先给出宿主事实，再区分 Worker 原文。跨端摘要截取有限条目；任务 API 保留结构化明细。 */
export function studioDeliverySummary(task: Pick<StudioTaskSummary, 'workspacePath' | 'permission' | 'outputs' | 'concurrency'>, evidence: StudioCheckResult,
  workerText?: string): string {
  const omittedFiles = (evidence.omittedChangedFiles ?? 0) + Math.max(0, evidence.changedFiles.length - 16)
  const omittedChecks = (evidence.omittedChecks ?? 0) + Math.max(0, evidence.checks.length - 8)
  const host = [
    `宿主执行收据｜工作区：${excerpt(JSON.stringify(task.workspacePath), 4_096)}｜权限：${task.permission}`,
    `检查总体状态：${evidence.overallCheckStatus}`,
    ...(task.concurrency?.mergeStatus === 'kept_branch' ? [`保留分支：${task.concurrency.branchName}（基线 ${task.concurrency.baseCommit}）。审阅补丁后可合并：git merge -- refs/heads/${task.concurrency.branchName}`] : []),
    ...outputLines(task.outputs),
    '已观测的文件工具改动（相对于工作区）：',
    ...(evidence.changedFiles.length ? evidence.changedFiles.slice(0, 16).map(file => `- ${file.action} ${excerpt(JSON.stringify(file.path), 512)}`) : ['- 无']),
    ...(omittedFiles ? [`- 另有 ${omittedFiles} 项未在摘要中列出。`] : []),
    '宿主命令收据：',
    ...(evidence.checks.length ? evidence.checks.slice(0, 8).map(check => {
      const flags = [check.signal && `信号 ${check.signal}`, check.timedOut && '超时', check.aborted && '已中止'].filter(Boolean)
      return `- ${check.status}｜退出码 ${check.exitCode ?? '未知'}${flags.length ? `｜${flags.join('、')}` : ''}｜${check.command}`
        + `\n  workdir: ${excerpt(JSON.stringify(check.workdir), 512)}${check.output ? `\n  输出：${excerpt(check.output, 600)}` : ''}`
    }) : ['- 未运行']),
    ...(omittedChecks ? [`- 另有 ${omittedChecks} 项检查未在摘要中列出；总体状态计算包含所有已观测检查。`] : []),
  ].join('\n')
  const label = '\n\nWorker 正文（不作为宿主证据）：\n'
  return workerText ? host + label + excerpt(workerText, Math.min(10_000, STUDIO_TEXT_LIMIT - host.length - label.length)) : host
}

/** 从统一账本显示状态与已保存的交付，兼容没有收据的历史任务。 */
export function studioTaskText(task: StudioTaskSummary): string {
  const detail = task.resultSummary ?? (typeof task.checkResult === 'object' && task.checkResult
    ? studioDeliverySummary(task, task.checkResult) : task.checkResult)
  const stop = task.blockedReason
  const attempts = task.failureStreak ? `\n连续失败：${task.failureStreak}` : ''
  const block = stop ? `\n障碍：${stop.obstacle}\n${stop.attemptedPaths.join('\n')}\n恢复条件：${stop.resumeConditions}` : ''
  const outputs = detail?.includes('交付文件（在 Web Studio 查看/下载）：') ? '' : outputLines(task.outputs).join('\n')
  return `${task.taskId}: ${task.status}${attempts}${block}${outputs ? `\n${outputs}` : ''}${detail ? `\n\n${detail}` : ''}`
}

function taskRow(row: Row): StudioTaskSummary {
  const summary = nullable(row.result_summary)
  const source = typeof row.session_id === 'string' && typeof row.result_event_seq === 'number'
    ? { sessionId: row.session_id, eventSeq: row.result_event_seq } : undefined
  const saved = json(row.artifacts, [])
  const artifacts = Array.isArray(saved) ? saved.filter((item: unknown): item is StudioArtifact => {
    const artifact = item as Partial<StudioArtifact> | null
    return typeof artifact?.title === 'string' && typeof artifact.text === 'string' && typeof artifact.source?.sessionId === 'string'
      && Number.isSafeInteger(artifact.source.eventSeq)
  }) : []
  return { taskId: String(row.task_id), projectId: nullable(row.project_id), projectName: nullable(row.project_name),
    conversationId: nullable(row.project_id) ?? ASSISTANT_CONVERSATION, sourceSessionId: nullable(row.source_session_id),
    routeId: nullable(row.route_id), model: savedModel.safeParse(json(row.model_json, null)).data ?? null,
    blockedReason: blockedReason.safeParse(json(row.blocked_reason, null)).data ?? null, failureStreak: Number(row.failure_streak ?? 0),
    workerSessionId: nullable(row.session_id), sourceMessageId: nullable(row.source_message_id),
    requesterBotId: nullable(row.requester_bot_id), assigneeBotId: nullable(row.assignee_bot_id), workspacePath: nullable(row.workspace_path),
    permission: row.permission as StudioTaskSummary['permission'], authorizationVersion: Number(row.authorization_version),
    status: row.status as StudioTaskSummary['status'], title: String(row.title), requestText: String(row.request_text),
    resultSummary: summary, checkResult: taskCheckResult(row.check_result), artifacts, externalJob: json(row.external_job, null),
    createdAt: at(row.created_at), updatedAt: at(row.updated_at), ...(source ? { source } : {}) }
}

/** 按本页任务一次读取公开收据字段；旧宿主未安装 Guard 表时，读投影不创建表，也不补造空收据。 */
export function studioGuardAudits(db: DatabaseSync, taskIds: readonly string[], approvalsOnly = false): Map<string, StudioGuardAuditSummary[]> {
  const byTask = new Map<string, StudioGuardAuditSummary[]>()
  if (!taskIds.length || !db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'studio_guard_audit'").get()) return byTask
  const origin = db.prepare("SELECT 1 FROM pragma_table_info('studio_guard_audit') WHERE name='audit_source'").get() ? 'audit_source' : "'semantic'"
  const rows = db.prepare(`SELECT ${origin} AS source, audit_id, task_id, tool_name, target_summary, requested_mode, decision, risk_level, summary, reason,
    authorized_by_quote, is_review, review_attempt, created_at FROM studio_guard_audit WHERE task_id IN (SELECT value FROM json_each(?))
    ${approvalsOnly ? "AND decision = 'approve'" : ''} ORDER BY created_at ASC, rowid ASC`).iterate(JSON.stringify(taskIds))
  for (const row of rows) {
    const taskId = String(row.task_id), items = byTask.get(taskId) ?? []
    items.push({ source: row.source === 'hard-redline' ? 'hard-redline' : 'semantic', auditId: String(row.audit_id), taskId, toolName: String(row.tool_name), targetSummary: String(row.target_summary),
      requestedMode: nullable(row.requested_mode), decision: row.decision as StudioGuardAuditSummary['decision'],
      riskLevel: row.risk_level as StudioGuardAuditSummary['riskLevel'], summary: String(row.summary), reason: String(row.reason),
      authorizedByQuote: nullable(row.authorized_by_quote), isReview: row.is_review === 1, reviewAttempt: Number(row.review_attempt), createdAt: Number(row.created_at) })
    byTask.set(taskId, items)
  }
  return byTask
}

/** 只查询本页的资源收据；旧数据库可只读打开，未使用隔离的任务不产生空字段。 */
function attachTaskReceipts(db: DatabaseSync, tasks: StudioTaskSummary[]): void {
  if (!tasks.length) return
  const ids = JSON.stringify(tasks.map(t => t.taskId)), byId = new Map(tasks.map(t => [t.taskId, t]))
  const has = (name: string) => db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name)
  if (has('studio_task_worktree')) for (const row of db.prepare(`SELECT task_id, branch_name, base_commit, target_branch, merge_mode,
    merge_status, merge_commit, conflict_reason, conflict_files_json, patch_asset_id FROM studio_task_worktree
    WHERE task_id IN (SELECT value FROM json_each(?))`).iterate(ids)) {
    const files = json(row.conflict_files_json, null)
    byId.get(String(row.task_id))!.concurrency = { mode: 'git-worktree', branchName: String(row.branch_name), baseCommit: String(row.base_commit),
      targetBranch: nullable(row.target_branch), mergeMode: row.merge_mode as NonNullable<StudioTaskConcurrencySummary['mergeMode']>,
      mergeStatus: row.merge_status as NonNullable<StudioTaskConcurrencySummary['mergeStatus']>, ...(typeof row.merge_commit === 'string' && { mergeCommit: String(row.merge_commit) }),
      ...(typeof row.conflict_reason === 'string' && { conflictReason: String(row.conflict_reason) }), ...(Array.isArray(files) && { conflictFiles: files }),
      ...(typeof row.patch_asset_id === 'string' && { ...(typeof row.patch_asset_id === 'string' && { patchAssetId: row.patch_asset_id }) }) }
  }
  if (has('studio_workspace_lock')) for (const row of db.prepare(`SELECT task_id FROM studio_workspace_lock WHERE resource_kind='dir'
    AND task_id IN (SELECT value FROM json_each(?))`).iterate(ids)) {
    const task = byId.get(String(row.task_id))!
    if (task.status === 'running') task.concurrency = { mode: 'dir-lock' }
  }
  if (has('studio_directory_wait')) for (const row of db.prepare(`SELECT task_id, waiting_on FROM studio_directory_wait
    WHERE task_id IN (SELECT value FROM json_each(?))`).iterate(ids)) {
    const task = byId.get(String(row.task_id))!
    if (task.status === 'queued') task.concurrency = { mode: 'dir-lock', waitingOnTaskId: String(row.waiting_on) }
  }
  const byTask = studioGuardAudits(db, tasks.map(task => task.taskId))
  for (const task of tasks) {
    const audits = byTask.get(task.taskId)
    if (audits) task.guardAudits = audits
  }
}

export function studioTask(db: DatabaseSync, id: string): StudioTaskSummary | undefined {
  const row = db.prepare(`${TASK_SELECT} WHERE t.task_id = ?`).get(id)
  if (!row) return
  const task = taskRow(row)
  attachTaskReceipts(db, [task])
  return task
}

const activeStatuses = `(${STUDIO_ACTIVE_TASK_STATUSES.map(status => `'${status}'`).join(', ')})`
export function studioTasks(db: DatabaseSync, room?: string, before?: number, scope: StudioTaskScope = 'all', status?: StudioTaskStatus): StudioPage<StudioTaskSummary> {
  const scoped = scope === 'all' ? '' : `AND t.status ${scope === 'terminal' ? 'NOT ' : ''}IN ${activeStatuses}`
  const result = page(db.prepare(`${TASK_SELECT} WHERE (? = 0 OR t.project_id IS ?) AND (? IS NULL OR t.rowid < ?)
    AND (? IS NULL OR t.status = ?) ${scoped} ORDER BY t.rowid DESC LIMIT ${STUDIO_PAGE_SIZE + 1}`)
    .all(Number(room !== undefined), room === ASSISTANT_CONVERSATION ? null : room ?? null, before ?? null, before ?? null, status ?? null, status ?? null), taskRow)
  attachTaskReceipts(db, result.items)
  return result
}

export const studioTaskStatusLabel: Record<StudioTaskStatus, string> = {
  queued: '排队中', running: '执行中', waiting_approval: '等待确认', blocked: '受阻', interrupted: '已中断', cancelled: '已取消', delivered: '已交付',
}

/** 直接读取全部在途任务的摘要所需字段，不受历史任务列表分页的影响。 */
export function studioActiveTasks(db: DatabaseSync): Array<Pick<StudioTaskSummary, 'taskId' | 'title' | 'status'>> {
  return db.prepare(`SELECT task_id, title, status FROM studio_task
    WHERE status IN ${activeStatuses} ORDER BY rowid DESC`).all()
    .map(row => ({ taskId: String(row.task_id), title: String(row.title), status: row.status as StudioTaskSummary['status'] }))
}

/** 这里只读取已经交付的当前任务输出，不读取旧工作表，也不把内部日志当成结果转发。 */
export function studioArtifacts(db: DatabaseSync, room: string, messageId: string): StudioArtifact[] {
  return db.prepare(`${TASK_SELECT} WHERE t.project_id IS ? AND t.source_message_id = ? AND t.status = 'delivered'`)
    .all(room === ASSISTANT_CONVERSATION ? null : room, messageId).map(taskRow).flatMap(task => [
      ...(task.resultSummary && task.source ? [{ title: 'Worker result', text: task.resultSummary.slice(0, STUDIO_TEXT_LIMIT).toWellFormed(), source: task.source }] : []),
      ...task.artifacts,
    ])
}

const BLOCK_PREFIX = 'task-block:'
export function studioBlockingItems(db: DatabaseSync): StudioPending[] {
  const rows = db.prepare(`SELECT t.*, w.branch_name, w.base_commit, w.conflict_reason, w.conflict_files_json, w.patch_asset_id
    FROM studio_task t LEFT JOIN studio_task_worktree w ON w.task_id=t.task_id AND w.merge_status='conflict'
    WHERE t.status='blocked' ORDER BY t.rowid DESC`).all()
  return rows.map(row => {
    const common = { id: `${BLOCK_PREFIX}${row.task_id}:${row.authorization_version}`, kind: 'blocked' as const, taskId: String(row.task_id),
      conversationId: nullable(row.project_id) ?? ASSISTANT_CONVERSATION, requester: 'Agent Studio', state: 'pending' as const, createdAt: at(row.updated_at) }
    if (row.conflict_reason) {
      const files = json(row.conflict_files_json, []), conflict = { reason: String(row.conflict_reason), branchName: String(row.branch_name),
        baseCommit: String(row.base_commit), conflictFiles: Array.isArray(files) ? files.map(String) : [], ...(typeof row.patch_asset_id === 'string' && { patchAssetId: row.patch_asset_id }) }
      const label = conflict.reason === 'dirty_overlap' ? '主工作区存在未提交改动冲突' : conflict.reason === 'merge_conflict' ? 'Git 合并冲突' : 'Git 目标分支已变更'
      return { ...common, conflict, title: `${label}（${conflict.patchAssetId ? '已保留分支与补丁' : '已保留分支'}）`, detail: `冲突文件：${conflict.conflictFiles.map(f => JSON.stringify(f)).join('、') || '无具体文件'}\n保留分支：${conflict.branchName}\n基线提交：${conflict.baseCommit}\n${conflict.patchAssetId ? '补丁已保存为任务产物' : '未找到补丁产物，不能安全丢弃分支'}，主工作区未受影响。`,
        options: [...GIT_CONFLICT_CHOICES], acceptsText: false, mobile: 'card' }
    }
    return { ...common, title: String(row.title || 'Studio task is blocked'),
      detail: blockedReason.safeParse(json(row.blocked_reason, null)).success ? studioTaskText(taskRow(row)) : nullable(row.check_result) ?? 'Confirm the blocking condition has been resolved. Clearing does not rerun the task.',
      options: [], acceptsText: true, mobile: 'unsupported' }
  })
}

export function studioBlockTarget(id: string): { taskId: string; version: number } | undefined {
  const match = /^task-block:([^:]+):([1-9]\d*)$/u.exec(id)
  if (match?.[1] && Number.isSafeInteger(Number(match[2]))) return { taskId: match[1], version: Number(match[2]) }
}

export function studioPendingRecord(db: DatabaseSync, pendingId: string): string | undefined {
  const target = studioBlockTarget(pendingId)
  if (!target) return
  const row = db.prepare(`SELECT e.session_id FROM studio_task t JOIN studio_task_execution e USING (task_id)
    WHERE t.task_id = ? AND t.authorization_version = ? AND t.status = 'blocked' ORDER BY e.execution_epoch DESC LIMIT 1`)
    .get(target.taskId, target.version)
  return typeof row?.session_id === 'string' ? row.session_id : undefined
}

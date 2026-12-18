import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { devNull, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, onTestFinished, vi } from 'vitest'
import { validateStudioCopy } from '../src/managed-worker/sqlite-state.ts'
import { ManagedWorkerStore } from '../src/managed-worker/store.ts'
import { classifyWorkspaceResource } from '../src/managed-worker/workspace-concurrency.ts'
import { WorkspaceDispatch } from '../src/managed-worker/workspace-dispatch.ts'
import { studioDeliveryBody, studioTaskText } from '../src/studio/domain.ts'
import { formatGuardApprovalTitle, formatGuardInterception, formatReceiptOneLiner, formatSessionRecord, formatUpdateConfirmation,
  parseLegacyReceiptText, summarizeGuardInterceptions } from '../src/studio/presentation.ts'
import type { StudioCommandCheck, StudioDeliveryReceiptSummary, StudioGuardAuditSummary } from '../src/studio/protocol.ts'
import { RELEASE_ASSETS } from '../src/studio/build-info.ts'
import { verifyRelease } from '../src/studio/self-update-files.ts'
import { updateRecordView } from '../src/studio/self-update-ledger.ts'

const model = { provider: 'fixture', model: 'worker' }
function fixture() {
  const temp = realpathSync(tmpdir()), root = mkdtempSync(join(temp, 'studio-v21-')), state = join(root, 'state'), path = join(state, 'ledger.sqlite')
  let store = new ManagedWorkerStore(path, state)
  const sql = new DatabaseSync(path)
  onTestFinished(() => {
    vi.useRealTimers()
    sql.close(); store.close()
    if (dirname(root) !== temp || realpathSync(root) !== root) throw new Error('Unsafe fixture cleanup')
    rmSync(root, { recursive: true })
  })
  const register = (title = 'Check report') => {
    const requestId = randomUUID()
    const { taskId } = store.registerTask({ projectId: null, requestId, sourceMessageId: requestId, requesterBotId: store.assistantBotId,
      workspacePath: null, permission: 'read-only', requestText: title })
    return store.task(taskId)!
  }
  return { root, sql, register, get store() { return store }, restart() { store.close(); store = new ManagedWorkerStore(path, state) } }
}

it('allocates numeric daily sequences in local time and resolves codes without replacing UUIDs', () => {
  const f = fixture()
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(2026, 11, 10, 23, 59))
  const first = f.register()
  expect(first.displayCode).toBe('T-20261210-01')
  expect(f.store.task(first.displayCode.toLowerCase())).toEqual(first)
  expect(f.store.task(first.taskId.toUpperCase())).toEqual(first)
  for (let n = 2; n <= 101; n++) expect(f.register().displayCode).toBe(`T-20261210-${String(n).padStart(2, '0')}`)
  vi.setSystemTime(new Date(2026, 11, 11, 0, 1))
  expect(f.register().displayCode).toBe('T-20261211-01')
  expect(f.store.markTaskBlocked(first.taskId, 1, 'Missing report')).toBe(true)
  const pending = f.store.studio.addPending(f.store.studioBlockingItems()[0]!)
  expect(pending).toMatchObject({ taskDisplayCode: first.displayCode, taskId: first.taskId })
  const text = studioTaskText(f.store.task(first.taskId)!)
  expect(text).toContain('T-20261210-01 · Check report（受阻）'); expect(text).not.toContain(first.taskId)
})

it('backfills older V2 copies in created_at and rowid order, retaining assigned codes across edits and restarts', () => {
  const f = fixture(), tasks = [f.register(), f.register(), f.register(), f.register()]
  f.store.close()
  f.sql.exec(`DELETE FROM studio_schema_extension WHERE name='v2.1-1'; DROP INDEX studio_task_display_code;
    DROP INDEX studio_execution_session; ALTER TABLE studio_task DROP COLUMN display_code`)
  const edit = f.sql.prepare('UPDATE studio_task SET created_at=? WHERE task_id=?')
  for (const [i, task] of tasks.entries()) edit.run(new Date(2026, 11, i === 3 ? 11 : 10, i === 0 ? 22 : 1).toISOString(), task.taskId)
  validateStudioCopy(f.sql)
  for (let i = 0; i < 2; i++) {
    f.restart(); validateStudioCopy(f.sql)
    expect(f.sql.prepare('PRAGMA user_version').get()).toEqual({ user_version: 2 })
    expect(tasks.map(t => f.store.task(t.taskId)!.displayCode)).toEqual(['T-20261210-03', 'T-20261210-01', 'T-20261210-02', 'T-20261211-01'])
    f.sql.exec("UPDATE studio_task SET title='Renamed', created_at='2027-01-01T12:00:00Z'")
  }
  expect(() => f.sql.exec("UPDATE studio_task SET display_code='T-20261210-01'")).toThrow(/unique/iu)
  f.sql.exec('DROP INDEX studio_task_display_code')
  expect(() => validateStudioCopy(f.sql)).toThrow(/display code index/u)
})

it('joins project, worker and advisor records, searches every human and technical coordinate, and marks retired Leaders', () => {
  const { store } = fixture(), leader = 'agent-studio-leader', id = `agent-studio-${randomUUID()}`
  const project = store.projects.create({ name: 'Blue River', objective: 'Test', leaderSessionId: leader })
  const { taskId } = store.registerTask({ projectId: project.id, requestId: 'a', sourceMessageId: 'a', requesterBotId: project.leaderBotId!,
    workspacePath: null, permission: 'read-only', requestText: 'Draft report', leader: { sessionId: leader, managementEpoch: 1 } })
  store.beginExecution(taskId, id, 1, model)
  const { displayCode } = store.task(taskId)!, worker = store.studio.session(id)!
  expect(worker).toMatchObject({ id, taskDisplayCode: displayCode, taskTitle: 'Draft report', projectName: 'Blue River' })
  for (const query of [id, taskId, 'worker', 'blue river', 'draft report', displayCode.toLowerCase()]) expect(store.studio.records(query).items).toContainEqual(worker)
  expect(formatSessionRecord(worker).title).toBe(`Worker · Blue River · ${displayCode} Draft report`)
  store.registerSession('advisor', 'advisor', null, project.id)
  store.saveConsultation({ taskId, projectId: project.id, requesterSessionId: leader, requesterRole: 'leader', conversationId: project.id,
    consultationId: 'consult', advisorSessionId: 'advisor', question: 'Review?', adviceText: 'OK', model, createdAt: Date.now() })
  expect(formatSessionRecord(store.studio.session('advisor')!).subtitle).toBe(displayCode)
  store.projects.replaceLeader(project.id, 1, 'new-leader')
  expect(store.studio.session(leader)?.readonlyLegacy).toBe(true)
  const createdAt = new Date(2026, 11, 10, 15, 40).getTime()
  expect(formatSessionRecord({ id, conversationId: 'assistant', role: 'worker', createdAt }).title).toBe('Worker · Assistant · 2026-12-10 15:40')
  expect(formatSessionRecord({ id, conversationId: 'assistant', role: 'assistant', createdAt }).title).toBe('Assistant · 2026-12-10 15:40')
})

it('names isolated branches and patches by code and retries, and safely discards a legacy conflict', async () => {
  const { root, store, register, sql } = fixture(), repo = join(root, 'repo'); mkdirSync(repo)
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@test', ...args],
    { encoding: 'utf8', env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1' } }).trim()
  git('init', '-b', 'main'); writeFileSync(join(repo, 'file'), 'base'); git('add', '.'); git('commit', '-m', 'Base')
  const task = register(), { taskId, displayCode } = task, resource = classifyWorkspaceResource(repo)
  const dispatch = new WorkspaceDispatch(store, 'keep-branch'), signal = new AbortController().signal
  for (const suffix of ['', '-r2']) {
    const lease = store.concurrency.prepareGitWorktree({ taskId, resource, mergeMode: 'keep-branch' })
    expect(lease.branchName).toBe(`studio/${displayCode}${suffix}`)
    writeFileSync(join(lease.worktreePath, 'file'), 'worker')
    await dispatch.finalize(task, lease, signal, () => {})
    expect(store.assets.get(store.concurrency.getTaskWorktree(taskId)!.patchAssetId!).filename).toBe(`${displayCode}${suffix}.patch`)
  }
  const lease = store.concurrency.prepareGitWorktree({ taskId, resource, mergeMode: 'auto-merge' })
  const legacy = `studio/task-${taskId.slice(0, 16)}-e3`
  git('-C', lease.worktreePath, 'branch', '-m', legacy)
  sql.prepare('UPDATE studio_task_worktree SET branch_name=? WHERE task_id=?').run(legacy, taskId)
  writeFileSync(join(lease.worktreePath, 'file'), 'legacy'); writeFileSync(join(repo, 'file'), 'owner')
  const result = await dispatch.finalize(task, lease, signal, () => {})
  expect(result).toMatchObject({ status: 'conflict', branchName: legacy })
  expect(studioTaskText(store.task(taskId)!)).toContain('存在合并冲突')
  store.concurrency.discardTaskBranch(taskId)
  expect(git('branch', '--list', legacy)).toBe('')
  expect(git('branch', '--list', `studio/${displayCode}`)).toBe(`studio/${displayCode}`)
})

it('shows local versions and first-line subjects but verifies complete fingerprints even when their prefixes match', () => {
  const { root } = fixture(), release = join(root, 'release'); mkdirSync(release)
  for (const name of RELEASE_ASSETS) {
    if (name.includes('.')) writeFileSync(join(release, name), '')
    else mkdirSync(join(release, name))
  }
  mkdirSync(join(release, 'studio-web/lib'))
  for (const path of ['lib/managed-worker.js', 'lib/self-update-runner.js', 'studio-web/index.js']) writeFileSync(join(release, path), '')
  writeFileSync(join(release, 'studio-web/lib/client.js'), '/* agent-studio-build:target */\n')
  const candidateFingerprint = verifyRelease(release, 'target'), baselineFingerprint = candidateFingerprint.slice(0, -1) + (candidateFingerprint.endsWith('0') ? '1' : '0')
  expect(() => verifyRelease(release, 'target', baselineFingerprint)).toThrow(/fingerprint changed/u)
  const now = new Date(2026, 11, 10, 15, 40).getTime()
  const record = updateRecordView({ updateId: randomUUID(), kind: 'update', phase: 'awaiting_confirmation', createdAt: now, updatedAt: now,
    baselineBuildId: 'base', candidateBuildId: 'target', baselineFingerprint, candidateFingerprint, baselineCommit: '1234567', baselineBuiltAt: now,
    sourceHead: 'a'.repeat(40), candidateSubject: 'First line\nSecond line', expiresAt: now + 60_000, logRef: 'precheck.log' })
  expect(formatUpdateConfirmation(record)).toBe('当前版本：1234567（2026-12-10 15:40）\n目标版本：aaaaaaa · First line\n批准后将排空并重启本服务。有效期至 2026-12-10 15:41。')
  expect(record).toMatchObject({ baselineFingerprint, candidateFingerprint, sourceHead: 'a'.repeat(40) })
  expect(formatUpdateConfirmation({ ...record, baselineCommit: undefined })).toContain(`当前版本：${baselineFingerprint.slice(0, 8)}（`)
})

const denial: StudioGuardAuditSummary = { auditId: 'audit', taskId: 'task', source: 'semantic', decision: 'deny', riskLevel: 'high',
  toolName: 'bash', targetSummary: 'cat protected', requestedMode: null, summary: 'STUDIO_TOOL_FORBIDDEN: 未授权读取该文件',
  reason: '需先明确指定目标文件', authorizedByQuote: null, isReview: false, reviewAttempt: 0, createdAt: 1 }

it.each([
  ['Protected host location in shell proposal.', '已禁止访问受保护的宿主数据或本机凭据'],
  ['Forbidden DSH credentials in ~/.ssh', '已禁止访问受保护的宿主数据或本机凭据'],
  ['Access to stateDir or SQLite', '已禁止访问受保护的宿主数据或本机凭据'],
  ['The path is outside the authorized workspace or in a protected host location.', '目标路径超出了本次任务允许的工作区范围'],
  ['Symlink escape', '目标路径超出了本次任务允许的工作区范围'],
  ['Assigned inputs are read-only.', '当前任务仅允许只读操作，未授权写入或删除'],
  ['Detached shell jobs cannot be authorized.', '系统不允许后台常驻命令或受限工具'],
  ['Forbidden tool', '系统不允许后台常驻命令或受限工具'],
])('translates hard denial but keeps technical evidence: %s', (detail, expected) => {
  const reason = `Studio tool denied (STUDIO_TOOL_FORBIDDEN): ${detail}`
  const formatted = formatGuardInterception({ ...denial, source: 'hard-redline', summary: 'Host security boundary denied the action.', reason })
  expect(formatted).toMatchObject({ title: '系统禁止此操作', severity: 'error', summary: expected,
    technicalCode: 'STUDIO_TOOL_FORBIDDEN', reason, toolName: denial.toolName, targetSummary: denial.targetSummary })
  for (const value of [reason, denial.toolName, denial.targetSummary]) expect(formatted.technicalDetail).toContain(value)
})

it('prefers concise Chinese Guard explanations and upgrades mixed denials to a red header', () => {
  const hard = { ...denial, source: 'hard-redline' as const, targetSummary: 'managed-worker.sqlite' }
  expect(formatGuardInterception(denial)).toMatchObject({ title: 'Guard 未批准', severity: 'warn', summary: '未授权读取该文件' })
  expect(formatGuardInterception({ ...denial, summary: 'Access denied' }).summary).toBe(denial.reason)
  expect(summarizeGuardInterceptions([denial])).toMatchObject({ title: 'Guard 未批准', severity: 'warn', template: 'orange' })
  expect(summarizeGuardInterceptions([denial, hard])).toEqual({ title: '系统禁止此操作', severity: 'error', template: 'red', subtitle: '已拦截 2 项操作' })
  expect(summarizeGuardInterceptions([hard]).subtitle).toBe('已拦截 1 项受保护路径访问')
  expect(formatGuardApprovalTitle(3)).toBe('Guard 已自动放行 3 项操作')
})

const passed: StudioCommandCheck = { command: 'npm test', workdir: '/repo', status: 'passed', exitCode: 0,
  output: 'ok', timedOut: false, aborted: false, signal: null }
const failed = { ...passed, status: 'failed' as const, exitCode: 7, output: 'failed' }

it('counts receipt evidence without treating every omitted or successful check as failed', () => {
  const receipt: StudioDeliveryReceiptSummary = { taskId: 'task', taskDisplayCode: 'T-20261210-01', workspacePath: '/repo',
    permission: 'read-only', changedFiles: [], checks: [], overallCheckStatus: 'not_run' }
  const write = { ...receipt, permission: 'workspace-write' as const }
  const edited = { ...write, changedFiles: [{ action: 'edit' as const, path: 'report.md' }] }
  expect(formatReceiptOneLiner(receipt)).toBe('执行收据 · 只读 · 未改文件')
  expect(formatReceiptOneLiner({ ...receipt, checks: [passed], overallCheckStatus: 'passed' })).toBe('执行收据 · 只读 · 未改文件 · 1 项检查通过')
  expect(formatReceiptOneLiner(write)).toBe('执行收据 · 未改文件')
  expect(formatReceiptOneLiner({ ...edited, omittedChangedFiles: 1, checks: [passed], overallCheckStatus: 'passed' })).toBe('执行收据 · 已改 2 个文件 · 1 项检查通过')
  expect(formatReceiptOneLiner({ ...edited, checks: [passed, failed], overallCheckStatus: 'failed' })).toBe('执行收据 · 已改 1 个文件 · 1 项检查失败')
  expect(formatReceiptOneLiner({ ...write, checks: [failed], overallCheckStatus: 'failed' })).toBe('执行收据 · 未改文件 · 1 项检查失败')
  expect(formatReceiptOneLiner({ ...write, checks: [passed], omittedChecks: 2, overallCheckStatus: 'failed' })).toBe('执行收据 · 未改文件 · 3 项检查中有失败')
  expect(formatReceiptOneLiner({ ...write, checks: [passed], omittedChecks: 2, overallCheckStatus: 'passed' })).toBe('执行收据 · 未改文件 · 3 项检查通过')
  expect(formatReceiptOneLiner({ ...write, legacySummary: 'old' })).toBe('执行收据 · 历史记录')
  expect(studioDeliveryBody('', { ...receipt, version: 1 })).toContain('任务已完成，详见下方执行收据')
  expect(studioDeliveryBody('  ', { ...receipt, version: 1, checks: [failed], overallCheckStatus: 'failed' })).toContain('存在未通过的检查')
})

it('projects the same receipt and original denial only onto the linked Worker delivery and Feishu outbox claim', () => {
  const { store, register, sql } = fixture(), { taskId, displayCode, sourceMessageId } = register()
  const scope = 'offline', studio = store.studio
  studio.activateFeishu(scope, 0)
  const input = studio.addUser({ channel: 'feishu', requestId: 'remote', feishu: { scope, id: 'remote' }, conversationId: 'assistant', text: 'Check', createdAt: 1 }).message
  const execution = store.beginExecution(taskId, `agent-studio-${randomUUID()}`, null, model)!
  const reason = 'Studio tool denied (STUDIO_TOOL_FORBIDDEN): Protected host location in shell proposal.'
  store.recordHardRedline(execution, 'bash', { command: 'cat managed-worker.sqlite' }, { code: 'STUDIO_TOOL_FORBIDDEN', reason, needsOwnerDecision: false })
  const result = { version: 1 as const, changedFiles: [], checks: [failed], overallCheckStatus: 'failed' as const, omittedChecks: 2 }
  const text = 'Worker claim: all checks passed.'
  expect(store.finishExecution(execution, { text, eventSeq: 1 }, 'delivered', result)).toBe(true)
  const [artifact] = store.studioArtifacts('assistant', sourceMessageId!)
  const message = studio.addReply(input.id, artifact!.text, artifact!.source, [artifact!], false, taskId)
  expect(message.text).toBe(text)
  expect(message.text).not.toMatch(/宿主执行收据｜|Worker 正文（不作为宿主证据）/u)
  expect(message.receipt).toEqual({ taskId, taskDisplayCode: displayCode, workspacePath: null, permission: 'read-only',
    changedFiles: [], checks: [failed], overallCheckStatus: 'failed', omittedChecks: 2 })
  expect(message.guardInterceptions).toMatchObject([{ reason, source: 'hard-redline', toolName: 'bash', targetSummary: 'cat managed-worker.sqlite' }])
  expect(studio.messages('assistant').items).toContainEqual(message)
  const claim = studio.nextFeishu(scope)!
  expect(claim).toMatchObject({ text, receipt: message.receipt, guardInterceptions: message.guardInterceptions })
  studio.finishFeishu(claim.id, 'sent')
  const other = studio.addReply(input.id, 'Unrelated')
  for (const item of [input, other, studio.nextFeishu(scope)!]) {
    expect(item.receipt).toBeUndefined(); expect(item.guardInterceptions).toBeUndefined()
  }
  expect(JSON.parse(String(sql.prepare('SELECT check_result FROM studio_task WHERE task_id=?').get(taskId)?.check_result))).toEqual(result)
  expect(sql.prepare('SELECT reason FROM studio_guard_audit WHERE task_id=?').get(taskId)?.reason).toBe(reason)
})

it('splits only the first legacy separator without rewriting historical messages or plain-text evidence', () => {
  const f = fixture(), { taskId } = f.register()
  const legacyReceiptHeader = '宿主执行收据｜工作区："/tmp"｜权限：read-only\n检查总体状态：not_run'
  const separator = '\n\nWorker 正文（不作为宿主证据）：\n', bodyText = `  old\n${separator}still body  \n`
  const text = legacyReceiptHeader + separator + bodyText
  expect(parseLegacyReceiptText(text)).toEqual({ legacyReceiptHeader, bodyText })
  expect(parseLegacyReceiptText(legacyReceiptHeader)).toEqual({ legacyReceiptHeader, bodyText: '' })
  expect(parseLegacyReceiptText(`quoted: ${text}`)).toBeUndefined()
  const input = f.store.studio.addUser({ requestId: randomUUID(), conversationId: 'assistant', channel: 'gui', text: 'task', createdAt: 1 }).message
  f.sql.prepare('UPDATE studio_task SET check_result=? WHERE task_id=?').run('old text\n', taskId)
  const old = f.store.studio.addReply(input.id, text, undefined, undefined, false, taskId)
  f.restart()
  expect(f.store.studio.message('assistant', old.id)).toMatchObject({ text, receipt: { legacySummary: 'old text\n' } })
  expect(f.sql.prepare('SELECT text FROM agent_studio_message WHERE id=?').get(old.id)?.text).toBe(text)
})

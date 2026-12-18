import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Context } from '@deepseek-ai/cordis'
import { expect, it, onTestFinished, vi } from 'vitest'
import { initStudioGuardAuditSchema } from '../src/managed-worker/semantic-guard.ts'
import { ManagedWorkerStore } from '../src/managed-worker/store.ts'
import { feishuSourceScope } from '../src/studio/feishu-binding.ts'
import { CARD_CONTENT_BYTES, messageCards } from '../src/studio/feishu-message.ts'
import { StudioFeishuSdk } from '../src/studio/feishu-sdk.ts'
import { StudioFeishuConversation } from '../src/studio/feishu.ts'
import { ASSISTANT_CONVERSATION as room, type StudioGuardAuditSummary, type StudioPending } from '../src/studio/protocol.ts'
import { StudioService } from '../src/studio/service.ts'
import { STUDIO_SCHEMA, StudioStore } from '../src/studio/store.ts'

const binding = { appId: 'cli_0123456789abcdef', botOpenId: 'ou_robot', ownerOpenId: 'ou_owner', chatId: 'oc_private' }
const scope = feishuSourceScope(binding), risk = '未确认是否可覆盖原文件 <report>。'
const pending: StudioPending = { id: 'guard-pending', conversationId: room, kind: 'confirmation', requester: 'Guard', title: '确认覆盖？',
  detail: '写入 report.md', options: ['批准', '拒绝'], acceptsText: false, state: 'pending', mobile: 'card', createdAt: 1 }

function memory() { const db = new DatabaseSync(':memory:'); onTestFinished(() => db.close()); return db }
function fixture() {
  const parent = realpathSync(tmpdir()), root = mkdtempSync(join(parent, 'studio-c-projections-')), file = join(root, 'studio.sqlite')
  const domain = new ManagedWorkerStore(file), db = new DatabaseSync(file), stop = new AbortController()
  const ctx = { on: () => () => {}, logger: { warn: vi.fn() } } as unknown as Context
  const service = new StudioService(ctx, domain, root, { assistant: null, leader: null }, () => true, stop.signal, () => 'online', () => {})
  onTestFinished(() => {
    stop.abort(); db.close(); domain.close()
    if (realpathSync(root) !== root || dirname(root) !== parent || !basename(root).startsWith('studio-c-projections-')) throw new Error('Unsafe fixture cleanup')
    rmSync(root, { recursive: true })
  })
  return { db, service, domain, store: domain.studio, signal: stop.signal }
}

/** 在实际迁移创建的 STRICT 表中写入内部字段，验证对外只能看到协议允许的摘要。 */
function audit(db: DatabaseSync, taskId: string, auditId: string, decision: StudioGuardAuditSummary['decision'], createdAt: number, review = false): StudioGuardAuditSummary {
  const approved = decision === 'approve', riskLevel = approved ? 'low' : 'high', quote = approved ? 'Update the report' : null
  const mode = approved ? 'workspace-write' : null
  db.prepare(`INSERT INTO studio_guard_audit (audit_id, task_id, conversation_id, execution_epoch, authorization_version, tool_name,
    action_fingerprint, target_summary, requested_mode, decision, risk_level, summary, reason, authorized_by_quote, is_review, review_attempt, created_at)
    VALUES (?, ?, ?, 1, 2, 'write', 'not public', 'report.md', ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(auditId, taskId, room, mode, decision, riskLevel, `Action ${auditId}`, `Reason ${auditId}`, quote, +review, +review, createdAt)
  const origin = db.prepare('SELECT * FROM studio_guard_audit WHERE audit_id = ?').get(auditId)?.audit_source
  return { auditId, taskId, ...(origin === 'semantic' && { source: origin }), toolName: 'write', targetSummary: 'report.md', requestedMode: mode, decision, riskLevel,
    summary: `Action ${auditId}`, reason: `Reason ${auditId}`, authorizedByQuote: quote, isReview: review, reviewAttempt: +review, createdAt }
}

it('adds the nullable guard summary to an existing v2 ledger just once and round-trips pending items without changing legacy shape', () => {
  const db = memory()
  db.exec(`${STUDIO_SCHEMA}; PRAGMA user_version = 2; ALTER TABLE agent_studio_pending DROP COLUMN guard_summary;
    INSERT INTO agent_studio_pending (id, conversation_id, kind, requester, title, detail, options, accepts_text, state, mobile, created_at)
    VALUES ('old', 'assistant', 'confirmation', 'Guard', '确认覆盖？', '写入 report.md', '["批准","拒绝"]', 0, 'pending', 'card', 1);`)
  const store = new StudioStore(db, () => {}), item = { ...pending, guardSummary: risk }
  expect(store.pendingItem('old')).toStrictEqual({ ...pending, id: 'old' })
  expect(store.createPending(item)).toStrictEqual(item)
  expect(store.createPending({ ...item, guardSummary: 'different' })).toStrictEqual(item)
  expect(store.addPending({ ...pending, id: 'new-legacy' })).toStrictEqual({ ...pending, id: 'new-legacy' })
  expect(db.prepare("SELECT guard_summary FROM agent_studio_pending WHERE id = 'new-legacy'").get()?.guard_summary).toBeNull()
  const reopened = new StudioStore(db, () => {})
  expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(2)
  expect(db.prepare("SELECT type FROM pragma_table_info('agent_studio_pending') WHERE name = 'guard_summary'").all()).toEqual([{ type: 'TEXT' }])
  expect(reopened.pending().items).toContainEqual(item)
  expect(reopened.settlePending(item.id, 'resolved', '拒绝', 'gui')).toStrictEqual({ ...item, state: 'resolved', answer: '拒绝', answeredBy: 'gui' })
})

it('projects approvals only on explicitly linked messages and outbox claims, including topic pages, without requiring an audit table', () => {
  const db = memory(), store = new StudioStore(db, () => {})
  store.activateFeishu(scope, 0)
  const input = (id: string, replyTo?: string) => store.addUser({ requestId: id, conversationId: room, channel: 'feishu', createdAt: 5,
    text: id, feishu: { scope, id }, replyTo }).message
  const root = input('om_root'), request = input('om_child', root.id)
  const reply = (id?: string) => store.addReply(request.id, 'Delivered', undefined, undefined, false, id)
  const before = reply('task')
  expect(store.taskGuardApprovals('task')).toEqual([])
  expect(store.message(room, before.id)).toStrictEqual(before); expect(before).not.toHaveProperty('guardApprovals')
  expect(store.messages(room, root.id).items).toContainEqual(before)
  const noTable = store.nextFeishu(scope)!
  expect(noTable).not.toHaveProperty('guardApprovals'); store.finishFeishu(noTable.id, 'om_legacy')
  initStudioGuardAuditSchema(db)
  const later = audit(db, 'task', 'a', 'approve', 100, true)
  audit(db, 'task', 'escalation', 'escalate', 40); audit(db, 'denied-only', 'denial', 'deny', 20)
  const first = audit(db, 'task', 'z', 'approve', 50), tie = audit(db, 'task', 'b', 'approve', 50)
  audit(db, 'another-task', 'other', 'approve', 10)
  const expected = [first, tie, later], delivered = reply('task')
  expect(store.taskGuardApprovals('task')).toStrictEqual(expected)
  expect(delivered.guardApprovals).toStrictEqual(expected)
  expect(store.messages(room, root.id).items).toContainEqual(delivered)
  expect(store.message(room, delivered.id)).toStrictEqual(delivered)
  expect(store.findMessageByFeishuRemoteId('om_legacy', scope)?.guardApprovals).toStrictEqual(expected)
  const claim = store.nextFeishu(scope)!
  expect(claim.guardApprovals).toStrictEqual(expected); store.finishFeishu(claim.id, 'om_delivered')
  for (const id of [undefined, 'denied-only', 'empty']) {
    const message = reply(id), next = store.nextFeishu(scope)!
    expect(message).not.toHaveProperty('guardApprovals'); expect(next).not.toHaveProperty('guardApprovals')
    store.finishFeishu(next.id, `om_${id ?? 'unlinked'}`)
  }
  expect(store.message(room, request.id)).not.toHaveProperty('guardApprovals')
  expect(store.nextFeishu(scope)).toBeUndefined()
})

it('returns the complete chronological audit trail on task detail and list and the persisted risk on pending and timeline endpoints', async () => {
  const { db, domain, store, service, signal } = fixture()
  const task = (id: string) => domain.registerTask({ requestId: id, sourceMessageId: id, requesterBotId: domain.assistantBotId,
    projectId: null, workspacePath: null, requestText: id, permission: 'read-only' }).taskId
  const audited = task('one'), empty = task('two')
  initStudioGuardAuditSchema(db)
  const denied = audit(db, audited, 'z', 'deny', 30), allowed = audit(db, audited, 'a', 'approve', 30, true), escalated = audit(db, audited, 'e', 'escalate', 10)
  const detail = () => service.operations.task({ taskId: audited }, signal), list = () => service.operations.tasks({}, signal)
  expect((await detail()).guardAudits).toStrictEqual([escalated, denied, allowed])
  const tasks = (await list()).items
  expect(tasks.find(t => t.taskId === audited)?.guardAudits).toStrictEqual([escalated, denied, allowed])
  expect(tasks.find(t => t.taskId === empty)).not.toHaveProperty('guardAudits')
  db.exec('ALTER TABLE studio_guard_audit RENAME TO unavailable_guard_extension')
  expect(await detail()).not.toHaveProperty('guardAudits')
  expect((await list()).items.every(item => !('guardAudits' in item))).toBe(true)
  const item = store.createPending({ ...pending, guardSummary: risk })
  expect((await service.operations.pending({}, signal)).items).toContainEqual(item)
  expect((await service.operations.timeline({ conversationId: room }, signal)).pending).toContainEqual(item)
})

it('preserves confirmation commands, targets and risk literally, and appends approvals only to the final delivery part', async () => {
  const { db, store, service } = fixture(), sdk = new StudioFeishuSdk(binding.appId, 'fixture-secret')
  store.activateFeishu(scope, 0)
  initStudioGuardAuditSchema(db)
  audit(db, 'task', 'allow-1', 'approve', 1); audit(db, 'task', 'allow-2', 'approve', 2); audit(db, 'task', 'deny', 'deny', 3)
  const command = `命令：git diff -- ${'长🧪'.repeat(800)}.md\n目标：docs/report.md`
  store.createPending({ ...pending, id: 'guard-intercept:task', detail: command, guardSummary: risk })
  const detail = '完整范围'.repeat(3_000)
  store.createPending({ ...pending, id: 'oversize', detail, guardSummary: risk })
  const root = store.addUser({ channel: 'feishu', conversationId: room, requestId: 'om_input', text: 'deliver', createdAt: 1, feishu: { scope, id: 'om_input' } }).message
  const table = '| 序号 | 结果 |\n| --- | --- |\n' + Array.from({ length: 1_800 }, (_, i) => `| ${i} | 表格🧪 |\n`).join('')
  const tableCards = Array.from(messageCards(table, false))
  const exact = 'x'.repeat(CARD_CONTENT_BYTES - Buffer.byteLength(JSON.stringify(Array.from(messageCards('', false))[0])))
  for (const body of ['完成', table, exact]) store.addReply(root.id, body, undefined, undefined, false, 'task')
  const stop = new AbortController(), warn = vi.fn(), channel = new StudioFeishuConversation(sdk, binding, service.feishu, () => true, warn)
  const sendCard = vi.spyOn(sdk, 'sendCard').mockResolvedValue('om_confirm'), sendText = vi.spyOn(sdk, 'sendText').mockResolvedValue('om_confirm_text')
  let serial = 0
  const replies = vi.spyOn(sdk, 'replyCard').mockImplementation(async () => `om_card${++serial}`)
  const text = vi.spyOn(sdk, 'replyTextReceipt').mockResolvedValue('om_text')
  const finish = vi.spyOn(store, 'finishFeishu')
  vi.spyOn(sdk, 'botOpenId').mockResolvedValue(binding.botOpenId)
  vi.spyOn(sdk, 'listen').mockImplementation(async (signal, hooks) => { hooks.ready(); await new Promise<void>(done => signal.addEventListener('abort', () => done(), { once: true })) })
  const run = channel.run(stop.signal)
  try {
    await vi.waitFor(() => expect(finish).toHaveBeenCalledTimes(5))
    expect(warn).not.toHaveBeenCalled()
    const block = (content: string) => ({ tag: 'div', text: { tag: 'plain_text', content } })
    expect(sendCard).toHaveBeenCalledTimes(1)
    expect(sendCard.mock.calls[0]![2]).toMatchObject({ schema: '2.0', body: { elements: expect.arrayContaining([block(command), block(`Guard 风险说明：${risk}`)]) } })
    expect(sendText).toHaveBeenCalledTimes(1)
    expect(sendText.mock.calls[0]![2]).toContain(detail); expect(sendText.mock.calls[0]![2]).toContain(risk)
    const footer = 'Guard 已自动放行 2 项操作'
    const cards = replies.mock.calls.map(call => call[2]); expect(cards).toHaveLength(tableCards.length + 1)
    const panel = { tag: 'collapsible_panel', expanded: false, header: { title: { content: 'Guard 已自动放行 2 项操作' } },
      elements: [{ tag: 'markdown', content: expect.stringMatching(/write · report\.md.*Reason allow-1.*Update the report.*Reason allow-2/su) }] }
    const top = [{ tag: 'markdown' }, { tag: 'collapsible_panel', expanded: false, header: { title: { content: '查看技术详情' } } }, { tag: 'hr' }]
    expect(cards[0]).toMatchObject({ schema: '2.0', header: { template: 'orange' }, body: { elements: [...top, { tag: 'markdown', content: '完成' }, panel] } })
    expect(cards[1]).toMatchObject({ header: { template: 'orange' }, body: { elements: [...top, { tag: 'markdown' }] } })
    expect(cards.at(-1)).toMatchObject({ body: { elements: [{ tag: 'markdown' }, panel] } })
    const rows = cards.slice(1).map((card, i) => (card as { body: { elements: { content: string }[] } }).body.elements[i ? 0 : 3]!.content)
    expect(rows.map((part, i) => i ? part.split('\n').slice(2).join('\n') : part).join('')).toBe(table)
    for (const card of cards) expect(Buffer.byteLength(JSON.stringify(card))).toBeLessThanOrEqual(CARD_CONTENT_BYTES)
    expect(text).toHaveBeenCalledExactlyOnceWith(binding.chatId, 'om_input', `Guard 未批准\n\n${exact}\n\n${footer}`, expect.any(String), expect.any(AbortSignal), false)
    expect(store.nextFeishu(scope)).toBeUndefined()
  } finally { stop.abort(); await run }
})

const conflictChoices = ['已知晓，自行合并', '丢弃任务分支']
it.each(conflictChoices)('records the owner’s conflict button %s and patches only its original card', async choice => {
  const { store, service } = fixture(), sdk = new StudioFeishuSdk(binding.appId, 'fixture-secret')
  store.activateFeishu(scope, 0)
  const conflict = store.createPending({ ...pending, id: 'task-block:git:1', taskId: 'git', title: '合并冲突', detail: '分支：studio/git\n冲突文件：report.md',
    kind: 'blocked', acceptsText: false, options: conflictChoices })
  store.createPending({ ...conflict, id: 'task-block:legacy:1', taskId: 'legacy', mobile: 'unsupported', acceptsText: true, options: [] })
  // 此处隔离 Git 分支操作，只检验飞书适配器到持久账本的边界；成功应答仍通过正式出箱更新原卡。
  const answer = vi.fn<typeof service.feishu.answer>(({ scope, messageId, pendingId, value }) => {
    const item = store.feishuQuestion(scope, messageId)
    return item?.id === pendingId && item.state === 'pending' && item.options.includes(value) && !!store.settlePending(pendingId, 'resolved', value, 'feishu')
  })
  const stop = new AbortController(), warn = vi.fn()
  const channel = new StudioFeishuConversation(sdk, binding, { ...service.feishu, answer, next: scope => store.nextFeishu(scope) }, () => true, warn)
  const send = vi.spyOn(sdk, 'sendCard').mockResolvedValueOnce('om_conflict').mockResolvedValueOnce('om_legacy')
  const patch = vi.spyOn(sdk, 'patchCard').mockResolvedValue(undefined)
  vi.spyOn(sdk, 'botOpenId').mockResolvedValue(binding.botOpenId)
  const listen = vi.spyOn(sdk, 'listen').mockImplementation(async (signal, hooks) => { hooks.ready(); await new Promise<void>(done => signal.addEventListener('abort', () => done(), { once: true })) })
  const run = channel.run(stop.signal)
  try {
    await vi.waitFor(() => expect(store.feishuQuestion(scope, 'om_legacy')).toBeDefined())
    const card = send.mock.calls[0]![2] as { body: { elements: { tag: string; text?: { content: string }; behaviors?: { value: unknown }[] }[] } }
    expect(card).toMatchObject({ schema: '2.0', header: { template: 'orange', subtitle: { content: '任务受阻' } } })
    expect(JSON.stringify(card)).not.toContain('原有的控制流程')
    const buttons = card.body.elements.filter(element => element.tag === 'button')
    expect(buttons.map(button => button.text?.content)).toEqual(conflictChoices)
    const payload = buttons.find(button => button.text?.content === choice)!.behaviors![0]!.value
    expect(payload).toEqual({ studio: 'pending-answer', appId: binding.appId, pendingId: conflict.id, value: choice })
    const legacy = JSON.stringify(send.mock.calls[1]![2])
    expect(legacy).toContain('请在 Web Studio 填写处理说明后解除阻塞'); expect(legacy).not.toContain('"tag":"button"')
    const tap = (open_message_id: string, open_id = binding.ownerOpenId) => listen.mock.calls[0]![1].card!({
      schema: '2.0', event_type: 'card.action.trigger', app_id: binding.appId, operator: { open_id },
      context: { open_chat_id: binding.chatId, open_message_id }, action: { tag: 'button', value: payload },
    })
    expect(tap('om_conflict', 'ou_other')).toBeUndefined(); expect(answer).not.toHaveBeenCalled()
    expect(tap('om_legacy')?.toast.type).toBe('warning')
    expect(tap('om_conflict')?.toast.type).toBe('success'); expect(answer).toHaveBeenLastCalledWith({ scope, messageId: 'om_conflict', pendingId: conflict.id, value: choice })
    expect(tap('om_conflict')?.toast.type).toBe('warning')
    expect(store.pendingItem(conflict.id)).toMatchObject({ state: 'resolved', answer: choice, answeredBy: 'feishu' })
    await vi.waitFor(() => expect(patch).toHaveBeenCalledExactlyOnceWith('om_conflict', expect.objectContaining({ header: expect.objectContaining({ template: 'grey' }) }), expect.any(AbortSignal)))
    const settled = JSON.stringify(patch.mock.calls[0]![1]); expect(settled).toContain(`答复：${choice}`); expect(settled).not.toContain('"tag":"button"')
    expect(send).toHaveBeenCalledTimes(2); expect(warn).not.toHaveBeenCalled()
  } finally { stop.abort(); await run }
})

import { EventEmitter } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { registerStudioHttp, type StudioHttpOperations } from '../src/studio/http.ts'
import { randomUUID } from 'node:crypto'
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { advisorArgs, advisorExcerpt, StudioAdvisor } from '../src/managed-worker/advisor.ts'
import { StudioAssistant } from '../src/managed-worker/assistant.ts'
import { ManagedWorkerStore, type StudioTaskInput } from '../src/managed-worker/store.ts'
import { runtimeFailure } from '../src/managed-worker/stop-loss.ts'
import { WorkerModelPolicy } from '../src/managed-worker/text-worker-model-policy.ts'
import { studioTaskText } from '../src/studio/domain.ts'
import { ASSISTANT_CONVERSATION as room, CONSULT_ADVISOR, STUDIO_HEADER, type StudioArtifact, type StudioCheckResult } from '../src/studio/protocol.ts'
import { StudioService } from '../src/studio/service.ts'
import type { StudioSessions } from '../src/studio/sessions.ts'

const model = { provider: 'offline', model: 'expert', reasoningEffort: 'deep' }
const signal = new AbortController().signal
function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'studio-stage-a-')), state = join(root, 'state'), workspace = join(root, 'work')
  mkdirSync(workspace)
  const path = join(state, 'studio.sqlite')
  let db = new ManagedWorkerStore(path, state)
  const sqlite = new DatabaseSync(path)
  onTestFinished(() => {
    try { sqlite.close(); db.close() } finally { if (realpathSync(root) !== root) throw new Error('Fixture path changed'); rmSync(root, { recursive: true }) }
  })
  const input = (extra?: Partial<StudioTaskInput>): StudioTaskInput => ({ requestId: randomUUID(), sourceMessageId: randomUUID(), requestText: 'Check the fixture',
    projectId: null, workspacePath: workspace, requesterBotId: db.assistantBotId, permission: 'read-only', routeId: 'quick', model, ...extra })
  return { root, state, workspace, get db() { return db }, sqlite, input,
    restart() { db.finishRun(); db.close(); db = new ManagedWorkerStore(path, state) },
    register(extra?: Partial<StudioTaskInput>) { return db.registerTask(input(extra)).taskId },
    begin(id: string, route = 'quick') { return db.beginExecution(id, randomUUID(), null, model, route)! } }
}
function receipt(output: string, file?: string): StudioCheckResult {
  return { version: 1, overallCheckStatus: 'failed', changedFiles: file ? [{ path: file, action: 'edit' }] : [],
    checks: [{ workdir: '/workspace', command: 'npm test', status: 'failed', aborted: false, timedOut: false, exitCode: 7, signal: null, output }] }
}

describe('durable execution evidence and stop-loss', () => {
  it('blocks two matching failures across restart, keeps receipts/artifacts, rejects replay and resumes with a different strategy', () => {
    const f = fixture(), taskId = f.register()
    const first = f.begin(taskId), progress = receipt('type mismatch', 'index.ts')
    const artifact: StudioArtifact = { title: 'Original', text: 'partial result', source: { sessionId: first.sessionId, eventSeq: 9 } }
    f.sqlite.prepare('UPDATE studio_task SET artifacts = ? WHERE task_id = ?').run(JSON.stringify([artifact]), taskId)
    expect(f.db.finishExecution(first, { text: 'Reported', eventSeq: 9 }, 'delivered', progress)).toBe(true)
    expect(f.db.task(taskId)).toMatchObject({ failureStreak: 1, routeId: 'quick', model, checkResult: progress })
    f.restart()
    expect(f.register()).toBe(taskId)
    const second = f.begin(taskId)
    expect(f.db.finishExecution(second, undefined, 'failure', receipt('type mismatch'))).toBe(true)
    const task = f.db.task(taskId)!
    expect(task).toMatchObject({ status: 'blocked', failureStreak: 2, checkResult: progress, artifacts: [artifact],
      blockedReason: { obstacle: expect.stringContaining('npm test'), attemptedPaths: [expect.stringContaining('#1:'), expect.stringContaining('#2:')], resumeConditions: expect.any(String) } })
    expect(studioTaskText(task)).toContain(task.blockedReason!.resumeConditions)
    expect(f.db.studioBlockingItems()[0]?.detail).toContain('npm test')
    expect(() => f.register({ requestText: 'Check    the fixture' })).toThrow('Blind retry')
    expect(() => f.register({ retryTaskId: taskId, requestText: `Retry ${taskId}` })).toThrow('Blind retry')
    expect(f.sqlite.prepare('SELECT route_id, model_json FROM studio_task_execution').all()).toEqual([1, 2].map(() => ({ route_id: 'quick', model_json: JSON.stringify(model) })))
    const change = f.input({ retryTaskId: taskId, newStrategy: 'Test the parser alone', newEvidence: 'Line 17 is a null branch' })
    expect(f.db.registerTask(change)).toEqual({ taskId, created: true })
    expect(f.db.registerTask(change)).toEqual({ taskId, created: false })
    expect(f.db.task(taskId)).toMatchObject({ status: 'queued', blockedReason: null, failureStreak: 0, checkResult: progress, artifacts: [artifact] })
    expect(f.db.workerRequest(taskId, 'Retry')).toContain(change.newEvidence)
    expect(f.db.finishExecution(second, { text: 'late', eventSeq: 12 }, 'delivered')).toBe(false)
    f.db.finishExecution(f.begin(taskId), { text: 'Resolved', eventSeq: 11 }, 'delivered')
    expect(f.db.task(taskId)).toMatchObject({ status: 'delivered', failureStreak: 0, artifacts: [artifact] })
  })

  it('blocks three different no-progress failures but resets the no-progress budget on a new observed modification', () => {
    const f = fixture(), taskId = f.register()
    for (const [i, file] of [undefined, 'first.ts', undefined, undefined, undefined].entries()) {
      if (i) expect(f.register()).toBe(taskId)
      expect(f.db.finishExecution(f.begin(taskId), undefined, 'failed', receipt(`failure ${i}`, file))).toBe(true)
      expect(f.db.task(taskId)).toMatchObject({ status: i === 4 ? 'blocked' : 'interrupted', failureStreak: i + 1 })
    }
    expect(f.db.task(taskId)?.checkResult).toMatchObject({ checks: Array.from({ length: 5 }, (_, i) => expect.objectContaining({ output: `failure ${i}` })) })
    expect(f.register({ retryTaskId: taskId, requestText: 'Check only the config parser' })).toBe(taskId)
    expect(f.db.task(taskId)?.failureStreak).toBe(0)
  })

  it.each(['route', 'permission', 'evidence'] as const)('unlocks on changed %s and never reuses a stale execution', change => {
    const f = fixture(), taskId = f.register()
    for (let i = 0; i < 2; ++i) {
      if (i) f.register()
      f.db.finishExecution(f.begin(taskId), undefined, 'unknown', undefined, runtimeFailure({ code: 'E_TEST', message: `request ${i}` }, 'unknown'))
    }
    expect(f.db.task(taskId)?.status).toBe('blocked')
    const fields = f.input({ retryTaskId: taskId, ...(change === 'route' ? { routeId: 'deep' } : change === 'permission'
      ? { permission: 'workspace-write' } : { newEvidence: 'A different failing source line' }) })
    if (change === 'permission') {
      f.db.registerTask(fields, { conversationId: room, requester: 'Studio', title: 'Allow write?', detail: 'One attempt', kind: 'confirmation',
        options: ['allow', 'deny'], acceptsText: false, state: 'pending', mobile: 'card', createdAt: Date.now() })
      const pending = f.db.studio.pending().items[0]!
      expect(f.db.task(taskId)?.status).toBe('waiting_approval')
      expect(f.db.decideTaskWrite(pending.id, 'allow', 'gui')?.state).toBe('resolved')
    } else f.db.registerTask(fields)
    expect(f.db.task(taskId)).toMatchObject({ status: 'queued', blockedReason: null, failureStreak: 0 })
  })

  it('counts guard action fingerprints without reviving the denied execution', () => {
    const f = fixture(), taskId = f.register(), denial = { code: 'STUDIO_READ_ONLY_VIOLATION' as const, reason: 'Read only', needsOwnerDecision: true }
    const first = f.db.recordGuardInterception(f.begin(taskId), denial, 'fingerprint', 'file modification')
    const pending = f.db.studio.pendingItem(first.pendingId!)!
    f.db.resolveGuardInterception(pending.id, pending.options[1]!, 'gui')
    f.register()
    const second = f.begin(taskId)
    expect(f.db.recordGuardInterception(second, denial, 'fingerprint', 'file modification')).toEqual({ recorded: true })
    expect(f.db.executionCurrent(second)).toBe(false)
    expect(f.db.task(taskId)).toMatchObject({ status: 'blocked', failureStreak: 2 })
  })

  it('adds and backfills Stage A on a pre-extension V1.1 DB and reopens it idempotently', () => {
    const f = fixture(), taskId = f.register()
    f.db.finishExecution(f.begin(taskId), { text: 'historic result', eventSeq: 12 }, 'delivered')
    f.db.finishRun()
    f.sqlite.exec('DROP TABLE studio_schema_extension; DROP TABLE studio_task_retry; DROP TABLE studio_advisor_consultation;')
    for (const name of ['route_id','model_json','failure_summary','receipt_json']) f.sqlite.exec(`ALTER TABLE studio_task_execution DROP COLUMN ${name}`)
    for (const name of ['failure_streak','no_progress_streak','last_failure_signature','last_strategy_hash','blocked_reason','strategy_request','strategy_note','evidence_note']) f.sqlite.exec(`ALTER TABLE studio_task DROP COLUMN ${name}`)
    for (let i = 0; i < 2; ++i) {
      f.restart()
      expect(f.db.task(taskId)).toMatchObject({ resultSummary: 'historic result', failureStreak: 0, routeId: null, model, blockedReason: null })
      expect(f.db.consultations(room)).toEqual({ items: [] })
    }
  })
})

function expertFixture(f: ReturnType<typeof fixture>) {
  const listeners = new Set<(session: unknown, e: object) => void>()
  const restrict = vi.fn(), section = vi.fn(), set = vi.fn(), flush = vi.fn(), dispose = vi.fn()
  let advisor: StudioAdvisor, sent: UserMessage | undefined
  const answer = '结论：检查类型。备选方案：检查调用者。风险点：缺少证据。建议下一步：运行检查。'
  const ctx = { llm: { listProviders: () => [{ id: model.provider }], listModels: async () => [{ id: model.model }],
    resolveModelInfo: async () => ({ provider: model.provider, id: model.model, reasoning: { efforts: [{ id: 'deep' }] } }) },
    on(name: string, fn: (session: unknown, e: object) => void) { if (name === 'session/event') listeners.add(fn); return () => listeners.delete(fn) },
    agents: { withoutInitiator: (run: () => unknown) => run(), create: vi.fn(async ({ sessionId }: { sessionId: string }) => {
      expect(f.db.studioSession(sessionId)?.role).toBe('advisor')
      const agent = { id: sessionId, session: {}, ctx: { tools: { restrict }, systemPrompt: { suppressRuntimeContext: vi.fn(), section } },
        whenIdle: async () => {}, followup(input: UserMessage) {
          sent = input
          expect(advisor.admit(agent, [input], [input], 1)).toBe(true)
          expect(advisor.admit(agent, [input], [input], 2)).toBe(false)
          for (const fn of listeners) {
            fn(agent.session, { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: answer }] } } })
            fn(agent.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
          }
        } } as unknown as Agent
      return { agent, dispose }
    }) }, permissionPresets: { set }, sandboxPolicy: { resolve: () => ({ mode: 'read-only' }) }, sessionPersistence: { flush } }
  let configured: typeof model | undefined = model
  advisor = new StudioAdvisor(ctx as unknown as Context, f.db, f.workspace, () => configured)
  return { ctx, advisor, answer, restrict, section, set, flush, dispose, sent: () => sent, clear: () => { configured = undefined } }
}

describe('on-demand expert boundary', () => {
  it('delivers only bounded UTF-8 excerpts to a single zero-tool read-only turn and persists provenance in the task projection', async () => {
    const f = fixture(), e = expertFixture(f), taskId = f.register()
    writeFileSync(join(f.workspace, 'notes.txt'), 'x'.repeat(5000))
    const owner = { role: 'assistant' as const, sessionId: 'asker', projectId: null, workspace: null, current: () => true }
    f.db.registerSession(owner.sessionId, 'assistant', f.db.assistantBotId, null)
    const answer = await e.advisor.consult(owner, { taskId, question: 'How?', contextSummary: 'Failed check', workspaceFiles: ['notes.txt'] }, signal)
    expect(answer).toBe(e.answer)
    expect(e.restrict).toHaveBeenCalledWith({ allow: [] }); expect(e.set).toHaveBeenCalledWith(expect.anything(), 'read-only')
    expect(e.section).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining('结论 / 备选方案 / 风险点 / 建议下一步') }))
    const content = e.sent()!.content[0]
    expect(JSON.parse(content?.type === 'text' ? content.text : '{}').files).toEqual([{ name: 'notes.txt', excerpt: 'x'.repeat(4096), truncated: true }])
    expect(e.flush).toHaveBeenCalled(); expect(e.dispose).toHaveBeenCalledTimes(1)
    f.restart()
    const service = new StudioService(e.ctx as unknown as Context, f.db, f.workspace, { assistant: null, leader: null }, () => false, signal, () => 'disabled', () => {})
    const records = await service.operations.consultations({ conversationId: room, taskId }, signal)
    expect(records.items).toHaveLength(1)
    const entry = records.items[0]!
    expect(entry).toMatchObject({ requesterRole: 'assistant', requesterSessionId: 'asker', taskId, conversationId: room, model, question: 'How?', adviceText: answer })
    expect(entry.advisorSessionId).not.toBe(owner.sessionId); expect(f.db.studioSession(entry.advisorSessionId)?.role).toBe('advisor')
    expect(await service.operations.task({ taskId }, signal)).toMatchObject({ consultations: records })
    expect(await service.operations.consultations({ conversationId: 'other', taskId }, signal)).toEqual({ items: [] })
    type Handler = (req: IncomingMessage, res: ServerResponse, admitted: typeof peer) => Promise<void>
    let handler!: Handler
    const host = { deviceHub: { lookup: () => ({}) }, webServer: { register: (route: { handler: Handler }) => { handler = route.handler; return () => {} } } }
    const peer = { id: 'browser', signal: new AbortController().signal, principal: { kind: 'owner' } }
    const unregister = registerStudioHttp(host as unknown as Context, () => true,
      service.operations as StudioHttpOperations)
    try {
      const post = async (input: object, marker: string) => {
        const req = Object.assign(Readable.from([JSON.stringify({ op: 'consultations', input })]), { method: 'POST', headers: { [STUDIO_HEADER]: marker } })
        const res = Object.assign(new EventEmitter(), { writeHead: vi.fn(), end: vi.fn() })
        await handler(req as unknown as IncomingMessage, res as unknown as ServerResponse, peer)
        return { status: res.writeHead.mock.calls[0]![0], body: JSON.parse(res.end.mock.calls[0]![0]) as unknown }
      }
      expect(await post({ conversationId: room, taskId }, '1')).toEqual({ status: 200, body: records })
      expect((await post({ conversationId: room, taskId }, '')).status).toBe(403)
      expect((await post({ conversationId: room, before: -1 }, '1')).status).toBe(400)
    } finally { unregister() }
    await service.sessions.drain()
  })

  it('rejects missing model, stale authority, foreign tasks, unbound excerpts and non-text or protected paths', async () => {
    const f = fixture(), e = expertFixture(f), owner = { role: 'assistant' as const, sessionId: 'assistant', projectId: null, workspace: null, current: () => true }
    const project = f.db.projects.create({ name: 'P', objective: 'Inspect', workspacePath: f.workspace, leaderSessionId: 'current' })
    const other = f.register({ projectId: project.id, requesterBotId: project.leaderBotId!, leader: { sessionId: 'current', managementEpoch: 1 } })
    await expect(e.advisor.consult(owner, { taskId: other, question: 'Q' }, signal)).rejects.toMatchObject({ code: 'TASK_NOT_FOUND' })
    await expect(e.advisor.consult({ ...owner, current: () => false }, { question: 'Q' }, signal)).rejects.toMatchObject({ code: 'ADVISOR_REQUEST_STALE' })
    await expect(e.advisor.consult(owner, { question: 'Q', workspaceFiles: ['file'] }, signal)).rejects.toMatchObject({ code: 'STUDIO_WORKSPACE_REQUIRED' })
    e.clear(); await expect(e.advisor.consult(owner, { question: 'Q' }, signal)).rejects.toMatchObject({ code: 'ADVISOR_NOT_CONFIGURED' })
    expect(e.ctx.agents.create).not.toHaveBeenCalled()
    expect(advisorArgs.safeParse({ question: '  ' }).success).toBe(false)
    expect(advisorArgs.safeParse({ question: 'Q', workspaceFiles: Array(5).fill('file') }).success).toBe(false)
    const secret = join(f.state, 'sample'); writeFileSync(secret, 'private')
    symlinkSync(secret, join(f.workspace, 'alias')); linkSync(secret, join(f.workspace, 'hardlink'))
    writeFileSync(join(f.workspace, 'binary'), Buffer.from([0, 0xff]))
    for (const path of [secret, '../state/sample', 'alias', 'hardlink', 'binary', '.']) expect(() => advisorExcerpt(f.workspace, path, f.db.protectedRoots)).toThrow()
  })

  it('registers only for Assistant and the bound Leader; rejects an unowned tool invocation', async () => {
    const f = fixture(), ctx = {} as Context, project = f.db.projects.create({ name: 'P', objective: 'Inspect', leaderSessionId: 'current' })
    const sessions = { matchesOwnerRequest: () => false, activeLeader: () => undefined } as unknown as StudioSessions
    const control = new StudioAssistant(ctx, f.db, sessions, new WorkerModelPolicy(ctx, [], {}), () => true, f.workspace)
    const toolsFor = (id: string, role: 'assistant' | 'leader' | 'worker') => {
      const tools = new Map<string, (args: unknown, exec: ToolExecution) => Promise<unknown>>()
      const agent = { id, session: { header: {}, seq: 0 }, status: 'idle', inbox: { nextStep: [], nextTurn: [] }, ctx: {
        systemPrompt: { suppressRuntimeContext: () => () => {}, section: () => () => {} }, tools: { register: (tool: { name: string; execute: NonNullable<ReturnType<typeof tools.get>> }) => {
          tools.set(tool.name, tool.execute); return () => tools.delete(tool.name)
        } } } } as unknown as Agent
      control.install(agent, role); return { tools, agent }
    }
    const { tools, agent } = toolsFor('assistant', 'assistant')
    expect(tools.has(CONSULT_ADVISOR)).toBe(true)
    await expect(tools.get(CONSULT_ADVISOR)!({ question: 'Q' }, { agent, name: CONSULT_ADVISOR, signal } as ToolExecution)).rejects.toMatchObject({ code: 'EXPECTED_EXACT_OWNER_REQUEST' })
    expect(toolsFor('current', 'leader').tools.has(CONSULT_ADVISOR)).toBe(true)
    f.db.projects.replaceLeader(project.id, 1, 'replacement')
    expect(toolsFor('current', 'leader').tools.has(CONSULT_ADVISOR)).toBe(false)
    expect(toolsFor('worker', 'worker').tools.has(CONSULT_ADVISOR)).toBe(false)
  })
})

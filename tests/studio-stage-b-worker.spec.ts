import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { expect, it, onTestFinished, vi } from 'vitest'
import { ASSISTANT_PRESET, StudioAssistant } from '../src/managed-worker/assistant.ts'
import { Config } from '../src/managed-worker/index.ts'
import { ManagedWorkerStore } from '../src/managed-worker/store.ts'
import { WorkerModelPolicy } from '../src/managed-worker/text-worker-model-policy.ts'
import { evaluateWorkerToolCall, workerToolAllowlist } from '../src/managed-worker/worker-guard.ts'
import { ASSISTANT_CONVERSATION as room, REGISTER_ARTIFACT, WORKER_DELEGATE } from '../src/studio/protocol.ts'
import { StudioSessions } from '../src/studio/sessions.ts'
import { DEFAULT_ASSET_POLICY } from '../src/studio/settings-protocol.ts'
import { studioOwnerMessageId } from '../src/studio/source.ts'

const signal = new AbortController().signal
const model = { provider: 'fixture', model: 'fixture' }
const noop = () => {}
function fixture() {
  const parent = realpathSync(tmpdir()), dir = mkdtempSync(join(parent, 'studio-worker-assets-'))
  const workspace = join(dir, 'workspace'), state = join(dir, 'state'), database = join(state, 'studio.sqlite')
  mkdirSync(workspace)
  const db = new ManagedWorkerStore(database, state, [], () => ({ ...DEFAULT_ASSET_POLICY, maxFileMb: 1 }))
  onTestFinished(() => {
    db.close()
    if (realpathSync(dir) !== dir || dirname(dir) !== parent || !basename(dir).startsWith('studio-worker-assets-')) throw new Error('Unsafe fixture cleanup')
    rmSync(dir, { recursive: true })
  })
  const user = (text: string, assetIds?: string[]) => db.studio.addUser({ text, assetIds, conversationId: room, channel: 'gui', requestId: randomUUID() }).message
  const upload = (filename: string) => db.assets.storeManagedBuffer({ filename, direction: 'input', originChannel: 'web', buffer: Buffer.from(filename) })
  const task = (ids: string[]) => {
    const msg = user('Process the materials', ids)
    return db.registerTask({ projectId: null, requesterBotId: db.assistantBotId, requestId: msg.id, sourceMessageId: studioOwnerMessageId(msg.id),
      requestText: msg.text, workspacePath: workspace, permission: 'workspace-write' }).taskId
  }
  return { dir, db, workspace, database, user, upload, task }
}

it('preserves omitted policy on legacy hosts and accepts an explicit bounded policy including zero retention', () => {
  const config = (assetPolicy?: object) => Config({ stateDir: '/fixture', ...(assetPolicy && { assetPolicy }) })
  expect(config()).not.toHaveProperty('assetPolicy')
  expect(config(DEFAULT_ASSET_POLICY).assetPolicy).toEqual(DEFAULT_ASSET_POLICY)
  expect(config({ ...DEFAULT_ASSET_POLICY, retentionDays: 0 }).assetPolicy?.retentionDays).toBe(0)
  for (const patch of [{ quotaMb: 0 }, { retentionDays: -1 }, { maxFileMb: 1025 }, { quotaMb: 0.5 }]) {
    expect(() => config({ ...DEFAULT_ASSET_POLICY, ...patch })).toThrow()
  }
})

it('allows exact read/read_image input grants without permitting a sibling task, external search, writes, escalation, or stale symlinks', () => {
  const f = fixture(), image = f.upload('diagram.png'), other = f.upload('unrelated.png')
  const source = join(f.dir, 'external.csv'), local = join(f.workspace, 'local.csv')
  writeFileSync(source, 'csv'); writeFileSync(local, 'local')
  const ref = (sourcePath: string) => f.db.assets.registerReference({ sourcePath, direction: 'input', originChannel: 'web' })
  const a = f.task([image.assetId, ref(source).assetId, ref(local).assetId]), b = f.task([other.assetId])
  const paths = f.db.assets.readablePathsForTask(a), blob = f.db.assets.openContent(image.assetId).filePath
  const guard = (allowedReadPaths: readonly string[], name: string, args: object, workspacePath: string | null = f.workspace, active = true) =>
    evaluateWorkerToolCall({ execution: { active, signal, allowedReadPaths, permission: 'workspace-write', workspacePath },
      name, arguments: args, protectedRoots: f.db.protectedRoots, sandbox: { mode: 'workspace-write' } })
  for (const name of ['read', 'read_image']) for (const file_path of [source, blob]) {
    expect(guard(paths, name, { file_path })).toBeUndefined()
    expect(guard(paths, name, { file_path }, null)).toBeUndefined()
    expect(guard(f.db.assets.readablePathsForTask(b), name, { file_path })?.code).toBe('STUDIO_OUTSIDE_WORKSPACE')
    expect(guard(paths, name, { file_path, sandbox_permissions: 'danger-full-access' })?.code).toBe('STUDIO_ESCALATION_FORBIDDEN')
  }
  expect(workerToolAllowlist(null, 'read-only', { active: true, allowedReadPaths: paths })).toEqual(['read', 'read_image'])
  expect(workerToolAllowlist(f.workspace, 'read-only', { active: true })).toContain(REGISTER_ARTIFACT)
  expect(workerToolAllowlist(f.workspace, 'read-only', { active: false })).toEqual([])
  for (const path of [source, blob]) for (const [name, args] of [
    ['write', { file_path: path, content: 'no' }], ['edit', { file_path: path, old_string: 'x', new_string: 'y' }],
    ['glob', { path: dirname(path), pattern: '*' }], ['grep', { path, pattern: 'x' }], ['bash', { command: `wc -c ${path}` }],
    [REGISTER_ARTIFACT, { path }],
  ] as const) expect(guard(paths, name, args)?.code).toBe('STUDIO_OUTSIDE_WORKSPACE')
  expect(guard(paths, 'write', { file_path: local, content: 'no' })?.code).toBe('STUDIO_READ_ONLY_VIOLATION')
  expect(guard(paths, 'read', { file_path: source, limit: 0 })?.code).toBe('STUDIO_INVALID_ARGUMENTS')
  expect(guard(paths, 'read', { file_path: blob }, f.workspace, false)?.code).toBe('STUDIO_EXECUTION_INACTIVE')
  expect(guard(paths, 'read', { file_path: f.database })?.code).toBe('STUDIO_OUTSIDE_WORKSPACE')
  // 源路径被替换为指向控制面的链接后，既不能凭原清单读到新目标，也不能在新清单中保留授权。
  renameSync(source, join(f.dir, 'old.csv')); symlinkSync(f.database, source)
  expect(guard(paths, 'read', { file_path: source })?.code).toBe('STUDIO_OUTSIDE_WORKSPACE')
  expect(f.db.assets.readablePathsForTask(a)).not.toContain(source)
})

it('rejects invalid artifact fields and only accepts regular workspace files, not escaping links or arbitrary registration coordinates', () => {
  const f = fixture(), local = join(f.workspace, 'report.txt'); writeFileSync(local, 'report')
  symlinkSync(f.database, join(f.workspace, 'alias.txt'))
  const check = (args: object, workspacePath: string | null = f.workspace, active = true) => evaluateWorkerToolCall({ name: REGISTER_ARTIFACT,
    arguments: args, execution: { active, signal, workspacePath, permission: 'read-only' }, protectedRoots: f.db.protectedRoots, sandbox: { mode: 'read-only' } })
  expect(check({ path: 'report.txt', label: 'Report', snapshot: true })).toBeUndefined()
  for (const args of [{}, { path: ' ' }, { path: f.workspace }, { path: local, label: 4 }, { path: local, snapshot: 'true' }, { path: local, taskId: 'other' }]) {
    expect(check(args)?.code).toBe('STUDIO_INVALID_ARGUMENTS')
  }
  expect(check({ path: 'alias.txt' })?.code).toBe('STUDIO_OUTSIDE_WORKSPACE')
  expect(check({ path: local }, null)?.code).toBe('STUDIO_TOOL_FORBIDDEN')
  expect(check({ path: local }, f.workspace, false)?.code).toBe('STUDIO_EXECUTION_INACTIVE')
})

type Tool = { name: string; execute(args: object, exec: object): Promise<{ text: string }> }
it('dispatches explicit and current inputs, exposes only metadata to the owner role, and links all three registered outputs to exactly one final receipt', async () => {
  const f = fixture(), first = f.upload('old.csv'), current = f.upload('current.txt')
  f.user('Earlier materials', [first.assetId])
  const request = f.user(`Use the materials and deliver files from "${f.workspace}".`, [current.assetId])
  writeFileSync(join(f.workspace, 'report.md'), 'report'); writeFileSync(join(f.workspace, 'large.dat'), Buffer.alloc(1_048_577))
  const callbacks = new Set<(session: object, event: object) => void>(), registered = new Map<string, Agent>()
  let notice: UserMessage | undefined, workerInput: UserMessage | undefined, invokeStale: (() => Promise<unknown>) | undefined
  const receipts: Array<{ assetId: string; sizeBytes: number; storageMode: string; downgradedToReference?: boolean; reason?: string }> = []
  const failures: unknown[] = []
  // 只合成 DSH 的 Agent 与事件；原文认证、材料清单、派工、Worker 工具注册、最终投递均走真实实现。
  const ctx = { on(name: string, callback: (session: object, event: object) => void) {
    if (name === 'session/event') callbacks.add(callback)
    return () => callbacks.delete(callback)
  }, get: (name: string) => name === 'agentDefaultModel' ? { currentSelection: () => model } : undefined,
  agents: { get: (id: string) => registered.get(id), withoutInitiator: (run: () => unknown) => run(),
    create: async ({ sessionId, meta }: { sessionId: string; meta: { agentPreset: string } }) => {
      const front = meta.agentPreset === ASSISTANT_PRESET, tools = new Map<string, Tool>(), events: object[] = []
      const session = { id: sessionId, header: {}, inheritedEventCount: 0, firstLiveSeq: 0, get seq() { return events.length }, eventAt: (i: number) => events[i] }
      const push = (type: string, data: object) => {
        const event = { type, seq: events.length, surfaceOp: 'append', data }; events.push(event)
        for (const callback of callbacks) callback(session, event)
      }
      let idle = Promise.resolve(), running = false
      const call = (name: string, args: object) => tools.get(name)!.execute(args, { agent, name, signal, callId: 'call' })
      const agent = { id: sessionId, session, get status() { return running ? 'running' : 'idle' }, model: { select: noop },
        inbox: { nextTurn: [], nextStep: [] }, ctx: { systemPrompt: { suppressRuntimeContext: () => noop, section: () => noop },
          tools: { register: (tool: Tool) => { tools.set(tool.name, tool); return noop } } },
        whenIdle: () => idle, followup(input: UserMessage) {
          running = true
          idle = (async () => {
            push('turn/start', { turn: 1 }); push('user/message', input)
            if (front) {
              notice = sessions.contextFor(agent, [input], 1)
              expect(tools.has(REGISTER_ARTIFACT)).toBe(false)
              push('tool/call', { turn: 1, name: WORKER_DELEGATE, callId: 'call' })
              await call(WORKER_DELEGATE, { workspacePath: f.workspace, assetIds: [first.assetId] })
            } else {
              workerInput = input
              expect(controller.admit(agent, [input], 1, [input])).toBe(true)
              expect(tools.has(WORKER_DELEGATE)).toBe(false)
              await expect(call(REGISTER_ARTIFACT, { path: f.database })).rejects.toMatchObject({ code: 'STUDIO_OUTSIDE_WORKSPACE' })
              for (const args of [{ path: 'report.md', label: 'Report' }, { path: 'report.md', snapshot: true }, { path: 'large.dat', snapshot: true }]) {
                receipts.push(JSON.parse((await call(REGISTER_ARTIFACT, args)).text))
              }
              invokeStale = () => call(REGISTER_ARTIFACT, { path: 'report.md' })
              push('assistant/message', { turn: 1, message: { content: [{ type: 'text', text: 'Done' }] } })
            }
          })().catch(error => { failures.push(error) }).finally(() => { running = false; push('turn/end', { turn: 1, reason: { kind: 'completed' } }) })
        } } as unknown as Agent
      registered.set(sessionId, agent); controller.install(agent, front ? 'assistant' : 'worker')
      return { agent, dispose: async () => { registered.delete(sessionId) } }
    } }, sessionPersistence: { flush: async () => {} }, permissionPresets: { set: noop },
  sandboxPolicy: { resolve: () => ({ mode: 'read-only', workspaceRoot: f.workspace }) }, logger: { warn: noop } } as unknown as Context
  const sessions = new StudioSessions(ctx, f.db, f.workspace, { assistant: null, leader: null }, () => true, signal, noop, () => '')
  const models = new WorkerModelPolicy(ctx, [], {}); vi.spyOn(models, 'pin').mockResolvedValue(model)
  const controller = new StudioAssistant(ctx, f.db, sessions, models, () => true, f.workspace)
  const addReply = vi.spyOn(f.db.studio, 'addReply')
  sessions.enqueue(request)
  await vi.waitFor(() => expect(sessions.busy).toBe(false)); await sessions.drain()
  expect(failures).toEqual([])
  const text = (message?: UserMessage) => message?.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('') ?? ''
  const manifest = JSON.parse(text(notice).split('\n').at(-1)!)
  expect(manifest.assets).toEqual([{ filename: 'current.txt', mimeType: 'text/plain', sizeBytes: current.sizeBytes, assetId: current.assetId, state: 'available' }])
  expect(text(notice)).not.toContain(request.text)
  const [task] = f.db.tasks(room).items
  expect(task?.inputs?.map(asset => asset.assetId).sort()).toEqual([first.assetId, current.assetId].sort())
  for (const path of f.db.assets.readablePathsForTask(task!.taskId)) expect(text(workerInput)).toContain(path)
  expect(receipts).toEqual([
    { assetId: expect.any(String), storageMode: 'reference', sizeBytes: 6 }, { assetId: expect.any(String), storageMode: 'managed', sizeBytes: 6 },
    { assetId: expect.any(String), storageMode: 'reference', sizeBytes: 1_048_577, downgradedToReference: true, reason: expect.stringMatching(/size limit/) },
  ])
  const [ref, snapshot] = receipts.map(r => f.db.assets.get(r.assetId))
  expect(ref).toMatchObject({ managedBlob: null, projectId: null, conversationId: room, taskId: task!.taskId, direction: 'output', label: 'Report' })
  writeFileSync(ref!.sourcePath!, 'changed')
  expect(readFileSync(f.db.assets.openContent(snapshot!.assetId).filePath, 'utf8')).toBe('report')
  expect(task?.status).toBe('delivered')
  expect(addReply.mock.calls.filter(args => args[5] === task!.taskId)).toHaveLength(1)
  const linked = f.db.studio.messages(room).items.filter(m => m.replyTo === request.id && m.assets?.length)
  expect(linked).toHaveLength(1)
  expect(linked[0]!.assets!.map(a => a.assetId).sort()).toEqual(receipts.map(r => r.assetId).sort())
  await expect(invokeStale!()).rejects.toMatchObject({ code: 'STUDIO_EXECUTION_INACTIVE' })
})

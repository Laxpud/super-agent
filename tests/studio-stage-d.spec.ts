import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { devNull, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import { expect, it, onTestFinished, vi } from 'vitest'
import { StudioAssistant } from '../src/managed-worker/assistant.ts'
import { Config } from '../src/managed-worker/index.ts'
import { ManagedWorkerStore } from '../src/managed-worker/store.ts'
import { WorkerModelPolicy } from '../src/managed-worker/text-worker-model-policy.ts'
import { classifySemanticCall, evaluateWorkerToolCall } from '../src/managed-worker/worker-guard.ts'
import { canonicalizeWorkspaceRoot } from '../src/managed-worker/workspace.ts'
import { studioTaskText } from '../src/studio/domain.ts'
import { REGISTER_ARTIFACT, type StudioGitMergeMode, type StudioWorkerPermission } from '../src/studio/protocol.ts'
import type { StudioSessions } from '../src/studio/sessions.ts'

const noop = () => {}, model = { provider: 'fixture', model: 'fixture' }
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', `core.hooksPath=${devNull}`, '-c', 'user.name=Fixture',
  '-c', 'user.email=fixture@local', ...args], { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull } }).trim()
interface Worker {
  cwd: string; agent: Agent
  file(name: 'read' | 'write' | 'edit', path: string, text?: string, review?: boolean): void
  check(name: string, args: object): ReturnType<typeof evaluateWorkerToolCall>
  semantic(name: string, args: object): ReturnType<typeof classifySemanticCall>
  artifact(path: string): Promise<string>
}

/** 只替换 DSH 原生会话与模型；派工、授权根、SQLite、Git、文件指纹、CAS 和最终收据走生产实现。 */
function fixture(mode: StudioGitMergeMode = 'auto-merge') {
  const parent = realpathSync(tmpdir()), dir = mkdtempSync(join(parent, 'studio-stage-d-')), root = join(dir, 'repo'), state = join(dir, 'state')
  mkdirSync(root); mkdirSync(join(root, 'sub')); writeFileSync(join(root, 'sub', 'a'), 'one\n'); writeFileSync(join(root, 'sub', 'b'), 'two\n')
  const dbPath = join(state, 'studio.sqlite'), db = new ManagedWorkerStore(dbPath, state)
  const listeners = new Set<(s: object, e: object) => void>()
  const plans = new Map<string, (worker: Worker) => Promise<void> | void>(), permissions = new Map<string, StudioWorkerPermission>()
  const errors: unknown[] = [], running: Promise<void>[] = [], controllers: AbortController[] = []
  const ctx = { on: (_: string, fn: (s: object, e: object) => void) => { listeners.add(fn); return () => listeners.delete(fn) },
    sandboxPolicy: { resolve: ({ session }: { session: { id: string; cwd: string } }) => ({ mode: permissions.get(session.id), workspaceRoot: session.cwd }) },
    permissionPresets: { set: (s: { id: string }, p: StudioWorkerPermission) => permissions.set(s.id, p) },
    agents: { create: async ({ sessionId: id, meta: { cwd }, signal }: { sessionId: string; meta: { cwd: string }; signal: AbortSignal }) => {
      const tools = new Map<string, (args: object, exec: ToolExecution) => Promise<{ text: string }>>()
      const session = { id, cwd }, end = Promise.withResolvers<void>(), emit = (type: string, data: object) => {
        for (const f of listeners) f(session, { seq: 2, type, data })
      }
      const exec = (name: string, args: object) => ({ name, arguments: args, agent, signal, callId: randomUUID() }) as ToolExecution
      const agent = { id, session, ctx: { systemPrompt: { section: () => noop, suppressRuntimeContext: () => noop }, tools: {
        register(tool: { name: string; execute: (args: object, exec: ToolExecution) => Promise<{ text: string }> }) { tools.set(tool.name, tool.execute); return noop },
      } }, cancel: noop, whenIdle: () => end.promise, followup(input: UserMessage) {
        Promise.resolve().then(async () => {
          const authority = assistant.workerExecution(agent)!, { taskId } = authority.execution
          const policy = (name: string, args: object) => ({ name, arguments: args, signal, execution: authority,
            sandbox: { mode: authority.permission, workspaceRoot: cwd }, protectedRoots: authority.protectedRoots })
          expect(assistant.admit(agent, [input], 1, [input])).toBe(true)
          await plans.get(taskId)!({ cwd, agent, check: (name, args) => evaluateWorkerToolCall(policy(name, args)), semantic: (name, args) => classifySemanticCall(policy(name, args)),
            file(name, path, content = '', review = false) {
              const target = resolve(cwd, path), args = { file_path: path, ...(review && name !== 'read' ? { sandbox_permissions: 'danger-full-access', justification: 'Update the specified file' } : {}), ...(name === 'write' ? { content } : name === 'edit' ? { old_string: 'one', new_string: content } : {}) }
              const decision = classifySemanticCall(policy(name, args))
              if (review) expect(decision.kind).toBe('review'); else expect(evaluateWorkerToolCall(policy(name, args))).toBeUndefined()
              const call = exec(name, args)
              const proposal = review && decision.kind === 'review' ? decision.proposal : undefined
              assistant.guardFileBaseline(call, proposal); assistant.observeDispatch(call, proposal)
              const before = existsSync(target) ? readFileSync(target, 'utf8') : null
              if (name !== 'read') writeFileSync(target, content)
              assistant.observeToolResult(call, { isError: false, value: { path: target, before, after: content }, content: [] })
            }, artifact: async path => JSON.parse((await tools.get(REGISTER_ARTIFACT)!({ path }, exec(REGISTER_ARTIFACT, { path }))).text).assetId })
          emit('assistant/message', { turn: 1, message: { content: [{ type: 'text', text: 'Done' }] } })
        }).catch(error => { errors.push(error) }).finally(() => { emit('turn/end', { turn: 1, reason: { kind: 'completed' } }); end.resolve() })
      } } as unknown as Agent
      const dispose = assistant.install(agent, 'worker'); return { agent, dispose: async () => dispose() }
    } } } as unknown as Context
  const models = new WorkerModelPolicy(ctx, [], {}); vi.spyOn(models, 'pin').mockResolvedValue(model)
  const assistant = new StudioAssistant(ctx, db, {} as StudioSessions, models, () => true, root, undefined, undefined, mode)
  const create = (plan: (w: Worker) => void | Promise<void>, path = root, permission: StudioWorkerPermission = 'workspace-write') => {
    const key = randomUUID(), { taskId: id } = db.registerTask({ requestText: key, requestId: key, sourceMessageId: key,
      projectId: null, requesterBotId: db.assistantBotId, workspacePath: path, permission })
    plans.set(id, plan)
    const control = new AbortController(); controllers.push(control)
    return { id, start: () => {
      const run = assistant['runWorker'](id, null, { routeId: null, model }, key, canonicalizeWorkspaceRoot(path, db.protectedRoots), control.signal)
      running.push(run); return run
    }, cancel: () => { db.invalidateTask(id, 'cancelled'); control.abort() }, task: () => db.task(id)! }
  }
  onTestFinished(async () => {
    for (const c of controllers) c.abort()
    try { await Promise.all(running); expect(errors).toEqual([]) } finally {
      db.close(); if (dirname(dir) !== parent || realpathSync(dir) !== dir || !basename(dir).startsWith('studio-stage-d-')) throw new Error('Unsafe test cleanup')
      rmSync(dir, { recursive: true })
    }
  })
  return { db, root, state, dbPath, create, init: () => { git(root, 'init', '-q', '-b', 'main'); git(root, 'add', '.'); git(root, 'commit', '-qm', 'fixture base') } }
}

it('forwards an explicit host merge setting without materializing legacy defaults', () => {
  expect(Config({ stateDir: '/fixture' })).not.toHaveProperty('gitConcurrentMergeMode')
  expect(Config({ stateDir: '/fixture', gitConcurrentMergeMode: 'keep-branch' })).toHaveProperty('gitConcurrentMergeMode', 'keep-branch')
  expect(() => Config({ stateDir: '/fixture', gitConcurrentMergeMode: 'replace' })).toThrow()
})

it.each([false, true])('runs two authorized Git writers against one base (conflicting lines: %s)', async conflict => {
  const f = fixture(); f.init()
  const release = Promise.withResolvers<void>(), started = Promise.withResolvers<void>(), sub = join(f.root, 'sub')
  const first = f.create(w => { expect(w.cwd).not.toBe(sub); w.file('write', 'a', 'first\n') }, sub)
  const second = f.create(async w => { w.file('write', conflict ? 'a' : 'b', 'second\n'); started.resolve(); await release.promise }, sub)
  const done = first.start(), other = second.start()
  try { await started.promise; await done } finally { release.resolve() }; await other
  expect(first.task()).toMatchObject({ workspacePath: sub, status: 'delivered', concurrency: { mergeStatus: 'merged', mergeCommit: expect.stringMatching(/^[a-f\d]{40}$/u) } })
  expect(readdirSync(join(f.state, 'worktrees'))).toEqual([])
  expect(git(f.root, 'status', '--porcelain')).toBe('')
  expect(readFileSync(join(sub, 'a'), 'utf8')).toBe('first\n')
  const t = second.task(), branches = git(f.root, 'branch', '--list', 'studio/*')
  if (!conflict) {
    expect(readFileSync(join(sub, 'b'), 'utf8')).toBe('second\n'); expect(branches).toBe('')
    expect(t).toMatchObject({ status: 'delivered', concurrency: { mergeStatus: 'merged', mergeCommit: git(f.root, 'rev-parse', 'HEAD') } })
  } else {
    expect(t).toMatchObject({ status: 'blocked', concurrency: { mergeStatus: 'conflict', conflictReason: 'merge_conflict', conflictFiles: ['sub/a'] },
      blockedReason: { attemptedPaths: ['sub/a'], resumeConditions: expect.stringContaining(t.concurrency!.branchName!) } })
    expect(branches).toBe(t.concurrency!.branchName); expect(f.db.assets.readContentBuffer(t.concurrency!.patchAssetId!, 4096).toString()).toContain('+second')
    expect(existsSync(join(f.root, '.git', 'MERGE_HEAD'))).toBe(false)
  }
})

it('detects a late direct writer and refuses a dirty target without stashing or modifying it', async () => {
  const f = fixture(); f.init()
  const started = Promise.withResolvers<void>(), leave = Promise.withResolvers<void>()
  const direct = f.create(async w => { expect(w.cwd).toBe(f.root); started.resolve(); await leave.promise })
  const running = direct.start(); await started.promise
  const written = Promise.withResolvers<void>()
  const late = f.create(w => { expect(w.cwd).not.toBe(f.root); w.file('edit', 'sub/a', 'branch\n'); writeFileSync(join(f.root, 'sub/a'), 'owner\n'); written.resolve() })
  const finishing = late.start()
  try { await written.promise; expect(late.task().status).toBe('running') } finally { leave.resolve() }; await Promise.all([running, finishing])
  expect(direct.task().concurrency).toBeUndefined(); expect(readFileSync(join(f.root, 'sub/a'), 'utf8')).toBe('owner\n')
  const t = late.task(); expect(t).toMatchObject({ status: 'blocked', concurrency: { conflictReason: 'dirty_overlap', conflictFiles: ['sub/a'] } })
  expect(f.db.assets.readContentBuffer(t.concurrency!.patchAssetId!, 4096).toString()).toContain('+branch')
})

it('keeps the review branch, independent snapshot and patch across cleanup and restart; no-change and cancelled branches are removed', async () => {
  const f = fixture('keep-branch'); f.init(); const head = git(f.root, 'rev-parse', 'HEAD')
  let output = ''
  const keep = f.create(async w => { w.file('write', 'report.txt', 'snapshot'); output = await w.artifact('report.txt'); w.file('write', 'report.txt', 'later') })
  await keep.start()
  const kept = keep.task(), receipt = kept.concurrency!
  expect(kept.status).toBe('delivered'); expect(receipt).toMatchObject({ mergeStatus: 'kept_branch', baseCommit: head, targetBranch: 'main' })
  expect(kept.resultSummary).toBe('Done')
  expect(studioTaskText(kept)).toContain(`git merge -- refs/heads/${receipt.branchName}`)
  expect(f.db.assets.readContentBuffer(output, 1024).toString()).toBe('snapshot')
  expect(f.db.assets.get(receipt.patchAssetId!)).toMatchObject({ storageMode: 'managed', mimeType: 'text/x-diff', originChannel: 'worktree', filename: `${kept.displayCode}.patch` })
  expect(git(f.root, 'rev-parse', 'HEAD')).toBe(head); expect(existsSync(join(f.root, 'report.txt'))).toBe(false)
  const empty = f.create(noop); await empty.start(); expect(empty.task().concurrency?.mergeStatus).toBe('no_changes')
  const cancel = f.create(w => { w.file('write', 'aborted', 'unused'); cancel.cancel() }); await cancel.start()
  expect(cancel.task()).toMatchObject({ status: 'cancelled', concurrency: { mergeStatus: 'aborted' } }); expect(readdirSync(join(f.state, 'worktrees'))).toEqual([])
  f.db.close(); const reopened = new ManagedWorkerStore(f.dbPath, f.state)
  try { expect(reopened.task(keep.id)?.concurrency).toEqual(receipt); expect(git(f.root, 'branch', '--list', 'studio/*')).toBe(receipt.branchName) } finally { reopened.close() }
})

it('limits both guard layers to the active effective worktree, verifies Git pointers/config and protects siblings and the control plane', async () => {
  const f = fixture('keep-branch'); f.init(); const sub = join(f.root, 'sub')
  const other = Promise.withResolvers<string>(), end = Promise.withResolvers<void>()
  const sibling = f.create(async w => { other.resolve(w.cwd); await end.promise }), running = sibling.start(); const siblingPath = await other.promise
  const main = f.create(w => {
    expect(dirname(dirname(w.cwd))).toBe(join(f.state, 'worktrees')); w.file('read', 'a'); w.file('edit', 'a', 'ok')
    const cmd = { command: 'git status --short', description: 'Inspect worktree' }
    expect(w.check('bash', cmd)).toBeUndefined(); expect(w.semantic('bash', cmd).kind).toBe('allow')
    for (const path of [f.dbPath, join(f.state, 'assets'), siblingPath, join(siblingPath, 'sub/a'), join(dirname(w.cwd), '.git'), join(f.root, 'sub/a')]) {
      for (const [tool, args] of [['read', { file_path: path }], ['write', { file_path: path, content: 'no' }]] as const) {
        expect(w.check(tool, args)).toBeDefined(); expect(w.semantic(tool, args).kind).toBe('deny')
      }
    }
    symlinkSync(f.dbPath, join(w.cwd, 'not-a-report')); expect(w.check(REGISTER_ARTIFACT, { path: 'not-a-report' })).toBeDefined()
    git(f.root, 'config', 'core.fsmonitor', 'not-a-safe-config'); expect(w.check('bash', cmd)?.code).toBe('STUDIO_HIGH_IMPACT_FORBIDDEN'); git(f.root, 'config', '--unset', 'core.fsmonitor')
    const pointer = join(dirname(w.cwd), '.git'), saved = readFileSync(pointer, 'utf8')
    writeFileSync(pointer, readFileSync(join(siblingPath, '.git'))); expect(w.check('bash', cmd)?.code).toBe('STUDIO_HIGH_IMPACT_FORBIDDEN'); writeFileSync(pointer, saved)
  }, sub)
  try { await main.start() } finally { end.resolve() }; await running; expect(main.task().status).toBe('delivered')
})

it.each(['exact', 'parent-child', 'unborn'] as const)('queues overlapping %s writers FIFO without blocking readers', async kind => {
  const f = fixture(), sub = join(f.root, 'sub'), order: string[] = []
  if (kind === 'unborn') git(f.root, 'init', '-q')
  const run = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  const a = f.create(async () => { order.push('a'); run.resolve(); await release.promise }), ar = a.start(); await run.promise
  const b = f.create(() => { order.push('b') }, kind === 'exact' ? f.root : sub), br = b.start()
  const c = f.create(() => { order.push('c') }), cr = c.start()
  const readers = [1, 2].map(() => f.create(noop, sub, 'read-only')); await Promise.all(readers.map(r => r.start()))
  try {
    for (const r of readers) { expect(r.task().status).toBe('delivered'); expect(r.task().concurrency).toBeUndefined() }
    expect(b.task()).toMatchObject({ status: 'queued', workerSessionId: null, concurrency: { mode: 'dir-lock', waitingOnTaskId: a.id } })
    expect(c.task()).toMatchObject({ status: 'queued', workerSessionId: null, concurrency: { mode: 'dir-lock', waitingOnTaskId: b.id } })
    expect(a.task().concurrency).toEqual({ mode: 'dir-lock' }); expect(order).toEqual(['a'])
  } finally { release.resolve() }; await Promise.all([ar, br, cr]); expect(order).toEqual(['a', 'b', 'c'])
  expect([a, b, c].map(w => w.task().status)).toEqual(['delivered', 'delivered', 'delivered']); expect(f.db.concurrency.activeDirLockFor(sub)).toBeUndefined()
})

it.each(['edit', 'write'] as const)('updates baselines after successful calls, then aborts a %s on an external change', async name => {
  const f = fixture(), file = join(f.root, 'sub/a')
  const task = f.create(w => {
    w.file('read', 'sub/a'); w.file('write', 'sub/a', 'worker 1'); w.file('edit', 'sub/a', 'worker 2'); writeFileSync(file, 'manual edit')
    expect(() => w.file(name, 'sub/a', 'must not overwrite')).toThrow(expect.objectContaining({ code: 'STUDIO_CONCURRENT_MODIFICATION', message: expect.stringContaining(file) }))
  }); await task.start()
  expect(task.task()).toMatchObject({ status: 'blocked', blockedReason: { obstacle: expect.stringContaining(file) } })
  expect(readFileSync(file, 'utf8')).toBe('manual edit'); expect(f.db.concurrency.activeDirLockFor(f.root)).toBeUndefined()
})


it('keeps the actual worktree when an output cannot be snapshotted, including after host recovery', async () => {
  const f = fixture('keep-branch'); f.init(); let cwd = ''
  vi.spyOn(f.db.assets, 'registerArtifact').mockImplementationOnce(() => { throw new Error('CAS quota exceeded') })
  const task = f.create(async w => { cwd = w.cwd; w.file('write', 'report.txt', 'recover me'); await expect(w.artifact('report.txt')).rejects.toThrow('CAS quota') })
  await task.start()
  expect(task.task()).toMatchObject({ status: 'blocked', blockedReason: { obstacle: expect.stringContaining('mandatory worktree artifact') } })
  expect(existsSync(join(f.root, 'report.txt'))).toBe(false); f.db.close()
  const restarted = new ManagedWorkerStore(f.dbPath, f.state)
  try { expect(readFileSync(join(cwd, 'report.txt'), 'utf8')).toBe('recover me'); expect(restarted.task(task.id)?.status).toBe('blocked') } finally { restarted.close() }
})

it('skips a cancelled directory waiter and wakes the next one when the lock holder is cancelled', async () => {
  const f = fixture(), entered = Promise.withResolvers<void>(), leave = Promise.withResolvers<void>()
  const holder = f.create(async () => { entered.resolve(); await leave.promise }), running = holder.start(); await entered.promise
  const dropped = f.create(() => { throw new Error('Cancelled waiter reached Worker') }), abandoned = dropped.start()
  const next = f.create(w => w.file('write', 'last.txt', 'last')), later = next.start()
  expect(dropped.task().status).toBe('queued'); dropped.cancel(); await abandoned
  expect(dropped.task().concurrency).toBeUndefined(); expect(next.task().concurrency?.waitingOnTaskId).toBe(holder.id)
  holder.cancel(); leave.resolve(); await Promise.all([running, later]); expect(next.task().status).toBe('delivered')
  expect(f.db.concurrency.activeDirLockFor(f.root)).toBeUndefined()
})

it('rechecks a Guard-reviewed external write against the earlier authorized read, even in a read-only session', async () => {
  const f = fixture(), external = join(dirname(f.root), 'outside.txt'); writeFileSync(external, 'before')
  const task = f.create(w => {
    w.file('read', external, '', true); writeFileSync(external, 'owner edit')
    expect(() => w.file('write', external, 'no', true)).toThrow(expect.objectContaining({ code: 'STUDIO_CONCURRENT_MODIFICATION' }))
  }, f.root, 'read-only'); await task.start()
  expect(task.task().blockedReason?.attemptedPaths).toEqual([external]); expect(readFileSync(external, 'utf8')).toBe('owner edit')
})

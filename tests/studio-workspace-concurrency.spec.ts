import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { devNull, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, onTestFinished } from 'vitest'
import { BaselineFileTracker, classifyWorkspaceResource, DEFAULT_GIT_CONCURRENT_MERGE_MODE, initStudioWorkspaceConcurrencySchema,
  WorkspaceConcurrencyManager, type GitConcurrentMergeMode } from '../src/managed-worker/workspace-concurrency.ts'

function git(root: string, ...args: string[]): string {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1', LC_ALL: 'C',
    GIT_AUTHOR_NAME: 'User', GIT_AUTHOR_EMAIL: 'user@test', GIT_COMMITTER_NAME: 'User', GIT_COMMITTER_EMAIL: 'user@test' } }).trimEnd()
}
function fixture() {
  const temp = realpathSync(tmpdir()), root = mkdtempSync(join(temp, 'studio-workspace-d-')), stateDir = join(root, 'state')
  const dir = join(root, 'A workspace 空间'); mkdirSync(dir)
  const db = new DatabaseSync(join(root, 'ledger.sqlite')); db.exec('PRAGMA user_version=2')
  onTestFinished(() => {
    db.close()
    if (realpathSync(root) !== root || dirname(root) !== temp || !basename(root).startsWith('studio-workspace-d-')) throw new Error('Unsafe fixture cleanup')
    rmSync(root, { recursive: true })
  })
  return { root, stateDir, dir, db, manager: new WorkspaceConcurrencyManager({ stateDir, db }) }
}
function repository() {
  const f = fixture(), repo = f.dir
  git(repo, 'init', '-b', 'main'); mkdirSync(join(repo, 'sub'))
  writeFileSync(join(repo, 'sub', 'a.txt'), 'base\n'); writeFileSync(join(repo, 'b.txt'), 'base\n')
  git(repo, 'add', '.'); git(repo, 'commit', '-m', 'baseline')
  const prepare = (taskId: string, mergeMode: GitConcurrentMergeMode = 'auto-merge', target = repo) => f.manager.prepareGitWorktree({
    taskId, resource: classifyWorkspaceResource(target), mergeMode })
  const finish = (taskId: string, mergeMode: GitConcurrentMergeMode = 'auto-merge') => f.manager.finalizeGitWorktree({ taskId, mergeMode })
  const branches = () => git(repo, 'branch', '--format=%(refname:short)').split('\n')
  return { ...f, repo, prepare, finish, branches, head: () => git(repo, 'rev-parse', 'HEAD') }
}

describe('Stage D SQLite extensions and resource classification', () => {
  it('migrates atomically inside a caller transaction and preserves previous markers and user_version=2', () => {
    const db = new DatabaseSync(':memory:'); onTestFinished(() => db.close())
    db.exec("PRAGMA user_version=2; CREATE TABLE studio_schema_extension(name TEXT PRIMARY KEY) STRICT; INSERT INTO studio_schema_extension VALUES('stage-c-1'); BEGIN")
    initStudioWorkspaceConcurrencySchema(db); db.exec('ROLLBACK')
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE name='studio_task_worktree'").get()).toBeUndefined()
    initStudioWorkspaceConcurrencySchema(db); initStudioWorkspaceConcurrencySchema(db)
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 2 })
    expect(db.prepare('SELECT name FROM studio_schema_extension ORDER BY name').all()).toEqual([{ name: 'stage-c-1' }, { name: 'stage-d-1' }])
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name LIKE 'studio_%' ORDER BY name").all().map(row => row.name))
      .toEqual(['studio_schema_extension', 'studio_task_worktree', 'studio_workspace_lock'])
  })

  it('canonicalizes aliases, recognizes unborn HEAD without worktree add, and supports forced isolation', () => {
    const { root, dir, manager } = fixture(), alias = join(root, 'alias'); symlinkSync(dir, alias, 'dir')
    expect(classifyWorkspaceResource(alias)).toEqual({ kind: 'dir', canonicalWorkspace: dir })
    git(dir, 'init', '-b', 'main'); mkdirSync(join(dir, 'sub'))
    const info = classifyWorkspaceResource(join(alias, 'sub'))
    expect(info).toEqual({ kind: 'git', repoRoot: dir, canonicalWorkspace: join(dir, 'sub'), relativeSubpath: 'sub', targetBranch: 'main', headCommit: null, hasCommits: false })
    expect(() => manager.prepareGitWorktree({ taskId: 'unborn', resource: info, mergeMode: 'auto-merge' })).toThrow(/directory lock/u)
    expect(manager.tryAcquireDirWriteLock(dir, 'unborn', 1)).toEqual({ acquired: true })
    expect(DEFAULT_GIT_CONCURRENT_MERGE_MODE).toBe('auto-merge')
    expect(manager.shouldIsolateGitTask(dir, 'auto-merge', 0)).toBe(false)
    expect(manager.shouldIsolateGitTask(dir, 'auto-merge', 1)).toBe(true)
    expect(manager.shouldIsolateGitTask(dir, 'keep-branch', 0)).toBe(true)
    expect(manager.shouldIsolateGitTask(dir, 'auto-merge', 0, true)).toBe(true)
  })
})

describe('real Git worktree isolation and finalization', () => {
  it('merges concurrent independent edits by fast-forward then a two-parent merge, with deterministic identities', async () => {
    const f = repository(), base = f.head(), a = f.prepare('first', 'auto-merge', join(f.repo, 'sub')), b = f.prepare('second')
    expect(a.effectiveWorkspacePath).toBe(join(a.worktreePath, 'sub'))
    expect(a.baseCommit).toBe(base); expect(b.baseCommit).toBe(base)
    expect(f.manager.activeGitTasksForRepo(f.repo).sort()).toEqual(['first', 'second'])
    writeFileSync(join(a.effectiveWorkspacePath, 'a.txt'), 'first\n'); writeFileSync(join(b.worktreePath, 'b.txt'), 'second\n')
    const [first, second] = await Promise.all([f.finish('first'), f.finish('second')])
    expect(first).toMatchObject({ status: 'merged', baseCommit: base, changedFiles: ['sub/a.txt'] })
    expect(second).toMatchObject({ status: 'merged', mergeCommit: f.head(), changedFiles: ['b.txt'] })
    expect(git(f.repo, 'show', '-s', '--format=%P', first.mergeCommit!)).toBe(base)
    expect(git(f.repo, 'show', '-s', '--format=%P', 'HEAD').split(' ')).toEqual([first.mergeCommit, expect.any(String)])
    for (const ref of ['HEAD', 'HEAD^1', 'HEAD^2']) expect(git(f.repo, 'show', '-s', '--format=%an <%ae> / %cn <%ce>', ref))
      .toBe('Agent Studio Worker <studio@local> / Agent Studio Worker <studio@local>')
    expect(readFileSync(join(f.repo, 'sub/a.txt'), 'utf8')).toBe('first\n'); expect(readFileSync(join(f.repo, 'b.txt'), 'utf8')).toBe('second\n')
    expect(git(f.repo, 'status', '--porcelain')).toBe(''); expect(f.branches()).toEqual(['main'])
    expect(git(f.repo, 'worktree', 'list', '--porcelain').match(/^worktree /gmu)).toHaveLength(1)
    for (const lease of [a, b]) expect(existsSync(lease.worktreePath)).toBe(false)
    expect(f.manager.activeGitTasksForRepo(f.repo)).toEqual([])
    expect(f.manager.getTaskWorktree('second')).toMatchObject({ mergeStatus: 'merged', mergeCommit: second.mergeCommit })
  })

  it.each([false, true])('aborts a same-line conflict and preserves the exact pre-merge tree, patch and review branch (unrelated dirty file: %s)', async unrelatedEdit => {
    const f = repository(), a = f.prepare('ours'), b = f.prepare('review')
    writeFileSync(join(a.worktreePath, 'b.txt'), 'accepted\n'); writeFileSync(join(b.worktreePath, 'b.txt'), 'reviewed\n')
    const first = await f.finish('ours')
    if (unrelatedEdit) writeFileSync(join(f.repo, 'sub/a.txt'), 'local work')
    const before = git(f.repo, 'status', '--porcelain'), second = await f.finish('review')
    expect(second).toMatchObject({ status: 'conflict', reason: 'merge_conflict', conflictFiles: ['b.txt'], changedFiles: ['b.txt'], branchName: b.branchName })
    expect(second.patchText).toContain('+reviewed\n'); expect(f.head()).toBe(first.mergeCommit)
    expect(readFileSync(join(f.repo, 'b.txt'), 'utf8')).toBe('accepted\n')
    expect(git(f.repo, 'status', '--porcelain')).toBe(before); expect(existsSync(join(f.repo, '.git/MERGE_HEAD'))).toBe(false)
    if (unrelatedEdit) expect(readFileSync(join(f.repo, 'sub/a.txt'), 'utf8')).toBe('local work')
    expect(git(f.repo, 'show', `${b.branchName}:b.txt`)).toBe('reviewed'); expect(existsSync(b.worktreePath)).toBe(false)
    f.manager.setPatchAssetId('review', 'managed-patch')
    expect(f.manager.getTaskWorktree('review')).toMatchObject({ mergeStatus: 'conflict', conflictReason: 'merge_conflict', conflictFiles: ['b.txt'], patchAssetId: 'managed-patch' })
    expect(f.manager.abortGitWorktree('review')).toBe(false); f.manager.reconcileStaleResources([])
    expect(f.branches()).toContain(b.branchName)
  })

  it.each(['unstaged', 'staged', 'untracked'] as const)('refuses a %s user overlap without changing HEAD, index or user bytes', async kind => {
    const f = repository(), base = f.head(), name = kind === 'untracked' ? 'new \t用户.txt' : 'b.txt', file = join(f.repo, name)
    writeFileSync(file, 'user bytes\n'); if (kind === 'staged') git(f.repo, 'add', '--', name)
    const before = git(f.repo, 'status', '--porcelain=v1', '-z'), index = git(f.repo, 'write-tree')
    const a = f.prepare('edit'); writeFileSync(join(a.worktreePath, name), 'worker bytes\n')
    const result = await f.finish('edit')
    expect(result).toMatchObject({ status: 'conflict', reason: 'dirty_overlap', conflictFiles: [name], changedFiles: [name] })
    expect(result.patchText).toContain('+worker bytes\n'); expect(f.head()).toBe(base)
    expect(readFileSync(file, 'utf8')).toBe('user bytes\n'); expect(git(f.repo, 'status', '--porcelain=v1', '-z')).toBe(before)
    expect(git(f.repo, 'write-tree')).toBe(index); expect(git(f.repo, 'show', `${a.branchName}:${name}`)).toBe('worker bytes')
    expect(existsSync(a.worktreePath)).toBe(false)
    expect(f.manager.getTaskWorktree('edit')).toMatchObject({ mergeStatus: 'conflict', conflictReason: 'dirty_overlap', conflictFiles: [name] })
  })

  it('keeps branch-only changes and an applicable patch, including a binary file; reruns never reuse the preserved ref', async () => {
    const f = repository(), base = f.head(), lease = f.prepare('review-only', 'keep-branch')
    const bytes = Buffer.from([0, 255, 1, 2]); writeFileSync(join(lease.worktreePath, 'plot.bin'), bytes)
    const result = await f.finish('review-only', 'keep-branch')
    expect(result).toMatchObject({ status: 'kept_branch', baseCommit: base, branchName: lease.branchName, changedFiles: ['plot.bin'] })
    expect(result.mergeHint).toContain(lease.branchName); expect(result.patchText).toContain('GIT binary patch')
    const patch = join(f.root, 'review.patch'); writeFileSync(patch, result.patchText!); git(f.repo, 'apply', '--check', '--', patch)
    expect(f.head()).toBe(base); expect(git(f.repo, 'status', '--porcelain')).toBe(''); expect(f.branches()).toContain(lease.branchName)
    expect(existsSync(lease.worktreePath)).toBe(false); expect(f.manager.getTaskWorktree(lease.taskId)?.mergeStatus).toBe('kept_branch')
    const next = f.prepare(lease.taskId); expect(next.branchName).not.toBe(lease.branchName)
    expect((await f.finish(next.taskId)).status).toBe('no_changes'); expect(f.branches()).toEqual(['main', lease.branchName])
  })

  it('awaits artifact collection before cleanup and preserves the worktree when collection fails', async () => {
    const f = repository(), lease = f.prepare('artifact', 'keep-branch', join(f.repo, 'sub'))
    const workFile = join(lease.effectiveWorkspacePath, 'report.csv'), archive = join(f.root, 'managed.csv')
    writeFileSync(workFile, 'mean,42\n')
    await expect(f.manager.finalizeGitWorktree({ taskId: lease.taskId, mergeMode: 'keep-branch', beforeCleanup: async () => { throw new Error('snapshot failed') } })).rejects.toThrow('snapshot failed')
    expect(existsSync(workFile)).toBe(true); expect(f.manager.getTaskWorktree(lease.taskId)?.mergeStatus).toBe('active')
    const reopened = new WorkspaceConcurrencyManager({ stateDir: f.stateDir, db: f.db })
    const result = await reopened.finalizeGitWorktree({ taskId: lease.taskId, mergeMode: 'keep-branch', beforeCleanup: async live => {
      await Promise.resolve(); expect(live.effectiveWorkspacePath).toBe(lease.effectiveWorkspacePath)
      copyFileSync(join(live.effectiveWorkspacePath, 'report.csv'), archive)
    } })
    expect(result.status).toBe('kept_branch'); expect(existsSync(workFile)).toBe(false); expect(readFileSync(archive, 'utf8')).toBe('mean,42\n')
  })

  it.each(['branch_changed', 'detached_head'] as const)('retains work when target is no longer the captured branch: %s', async reason => {
    const f = repository(), lease = f.prepare('changed-target'), base = f.head()
    writeFileSync(join(lease.worktreePath, 'b.txt'), 'isolated\n')
    git(f.repo, 'switch', ...(reason === 'detached_head' ? ['--detach', 'HEAD'] : ['-c', 'switched']))
    const result = await f.finish(lease.taskId)
    expect(result).toMatchObject({ status: 'conflict', reason, changedFiles: ['b.txt'] }); expect(result.patchText).toContain('+isolated')
    expect(f.head()).toBe(base); expect(git(f.repo, 'status', '--porcelain')).toBe(''); expect(f.branches()).toContain(lease.branchName)
    expect(existsSync(lease.worktreePath)).toBe(false)
  })

  it('cleans an empty lease, but retains a worker-made empty commit in the target history', async () => {
    const f = repository(), lease = f.prepare('no-changes'), base = f.head()
    writeFileSync(join(lease.worktreePath, 'b.txt'), 'temporary\n'); git(lease.worktreePath, 'add', '--', 'b.txt'); writeFileSync(join(lease.worktreePath, 'b.txt'), 'base\n')
    expect(await f.finish(lease.taskId)).toMatchObject({ status: 'no_changes', changedFiles: [] }); expect(f.head()).toBe(base)
    const next = f.prepare('no-changes'); git(next.worktreePath, 'commit', '--allow-empty', '-m', 'explicit worker commit')
    expect(await f.finish(next.taskId)).toMatchObject({ status: 'merged', changedFiles: [] }); expect(f.branches()).toEqual(['main']); expect(f.head()).not.toBe(base)
  })
})

describe('ordinary directory write locks and baseline guard', () => {
  it('serializes equal and parent/child physical paths across managers without blocking unrelated siblings', () => {
    const f = fixture(), sub = join(f.dir, 'sub'), similar = `${f.dir}-2`, alias = join(f.root, 'alias'); mkdirSync(sub); mkdirSync(similar); symlinkSync(f.dir, alias, 'dir')
    const second = new DatabaseSync(join(f.root, 'ledger.sqlite')); onTestFinished(() => second.close())
    const other = new WorkspaceConcurrencyManager({ db: second, stateDir: f.stateDir })
    expect(f.manager.tryAcquireDirWriteLock(f.dir, 'first', 1)).toEqual({ acquired: true })
    expect(f.manager.tryAcquireDirWriteLock(alias, 'first', 2)).toEqual({ acquired: true })
    for (const path of [f.dir, join(alias, 'sub'), f.root]) expect(other.tryAcquireDirWriteLock(path, 'second', 1))
      .toEqual({ acquired: false, blockedByTaskId: 'first', resourceKey: f.dir })
    expect(other.activeDirLockFor(sub)).toMatchObject({ taskId: 'first', executionEpoch: 2 })
    expect(other.tryAcquireDirWriteLock(similar, 'third', 1)).toEqual({ acquired: true })
    expect(f.manager.releaseDirWriteLock('first')).toBe(true); expect(f.manager.releaseDirWriteLock('first')).toBe(false)
    expect(other.tryAcquireDirWriteLock(sub, 'second', 1)).toEqual({ acquired: true }); expect(other.tryAcquireDirWriteLock(f.dir, 'first', 3)).toMatchObject({ acquired: false, blockedByTaskId: 'second' })
    expect(other.releaseDirWriteLock('second')).toBe(true); expect(f.manager.activeDirLockFor(f.dir)).toBeUndefined()
  })

  it('recovers stale directory locks and active worktrees, not live leases or preserved review branches', async () => {
    const f = repository(), stale = f.prepare('stale'), live = f.prepare('live'), kept = f.prepare('kept', 'keep-branch')
    writeFileSync(join(kept.worktreePath, 'new'), 'keep'); await f.finish('kept', 'keep-branch')
    const dir = join(f.root, 'dir'); mkdirSync(dir); f.manager.tryAcquireDirWriteLock(dir, 'aborted', 1)
    const restart = new WorkspaceConcurrencyManager({ stateDir: f.stateDir, db: f.db }); restart.reconcileStaleResources([live.taskId])
    expect(restart.activeDirLockFor(dir)).toBeUndefined(); expect(restart.activeGitTasksForRepo(f.repo)).toEqual(['live'])
    expect(existsSync(stale.worktreePath)).toBe(false); expect(restart.getTaskWorktree('stale')?.mergeStatus).toBe('aborted')
    expect(existsSync(live.worktreePath)).toBe(true); expect(f.branches()).toEqual(['main', kept.branchName, live.branchName])
    expect(restart.abortGitWorktree('live')).toBe(true); expect(restart.abortGitWorktree('live')).toBe(false); expect(f.branches()).toEqual(['main', kept.branchName])
  })

  it('detects external replacement even with the same size and mtime; only an acknowledged own write advances the baseline', () => {
    const { dir, manager } = fixture(), path = join(dir, 'paper.txt'), tracker = manager.baselines
    const time = new Date(1_700_000_000_000); writeFileSync(path, 'text'); utimesSync(path, time, time)
    tracker.recordBaseline('A', path); tracker.recordBaseline('B', path); expect(tracker.verifyBeforeWrite('A', path)).toBeUndefined()
    writeFileSync(path, 'user'); utimesSync(path, time, time); tracker.recordBaseline('A', path)
    expect(statSync(path).mtimeMs).toBe(time.getTime())
    expect(tracker.verifyBeforeWrite('A', path)).toEqual({ conflict: true, filePath: path, reason: 'modified_externally' }); expect(readFileSync(path, 'utf8')).toBe('user')
    tracker.clearTask('A'); expect(tracker.verifyBeforeWrite('A', path)).toBeUndefined()
    writeFileSync(path, 'own1'); tracker.recordTaskWrite('A', path); expect(tracker.verifyBeforeWrite('A', path)).toBeUndefined()
    writeFileSync(path, 'own2'); tracker.recordTaskWrite('A', path); expect(tracker.verifyBeforeWrite('A', path)).toBeUndefined()
    expect(tracker.verifyBeforeWrite('B', path)?.reason).toBe('modified_externally')
    writeFileSync(path, 'external again'); expect(tracker.verifyBeforeWrite('A', path)?.reason).toBe('modified_externally')
  })

  it('detects external creation and deletion and bounds start-of-task snapshots without following symlinks', () => {
    const { root, dir } = fixture(), tracker = new BaselineFileTracker(), missing = join(dir, 'new'), doc = join(dir, 'doc')
    tracker.recordBaseline('B', missing); writeFileSync(missing, 'user'); expect(tracker.verifyBeforeWrite('B', missing)).toEqual({ conflict: true, filePath: missing, reason: 'created_externally' })
    writeFileSync(doc, 'v1'); const big = join(dir, 'big'); writeFileSync(big, ''); truncateSync(big, 5 * 1024 * 1024 + 1)
    const outside = join(root, 'outside'); writeFileSync(outside, 'out'); symlinkSync(outside, join(dir, 'link'))
    for (const skip of ['.git', 'node_modules']) { mkdirSync(join(dir, skip)); writeFileSync(join(dir, skip, 'ignored'), 'skip') }
    expect(tracker.snapshotDirectoryBaselines('capped', dir, 1)).toBe(1); expect(tracker.snapshotDirectoryBaselines('snap', dir)).toBe(2)
    writeFileSync(doc, 'manual'); expect(tracker.verifyBeforeWrite('snap', doc)?.reason).toBe('modified_externally')
    unlinkSync(doc); expect(tracker.verifyBeforeWrite('snap', doc)).toEqual({ conflict: true, filePath: doc, reason: 'deleted_externally' })
    writeFileSync(outside, 'edited'); expect(tracker.verifyBeforeWrite('snap', outside)).toBeUndefined()
  })
})

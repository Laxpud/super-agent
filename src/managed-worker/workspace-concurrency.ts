import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, opendirSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs'
import { devNull } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { normalizeTaskCode } from '../studio/presentation.ts'
import { protectedHostRoots, workspaceGitConfigSafe } from './workspace.ts'

export type GitConcurrentMergeMode = 'auto-merge' | 'keep-branch'
export const DEFAULT_GIT_CONCURRENT_MERGE_MODE: GitConcurrentMergeMode = 'auto-merge'
export type WorkspaceResourceInfo = { kind: 'dir'; canonicalWorkspace: string } | {
  kind: 'git'; repoRoot: string; canonicalWorkspace: string; relativeSubpath: string; headCommit: string | null
  targetBranch: string | null; hasCommits: boolean
}
export interface GitWorktreeLease {
  taskId: string; repoRoot: string; worktreePath: string; effectiveWorkspacePath: string; branchName: string
  baseCommit: string; targetBranch: string | null; mergeMode: GitConcurrentMergeMode
}
export interface GitWorktreeFinalizeResult {
  status: 'no_changes' | 'merged' | 'kept_branch' | 'conflict'; branchName: string; baseCommit: string; mergeCommit?: string
  conflictFiles?: string[]; reason?: 'merge_conflict' | 'dirty_overlap' | 'branch_changed' | 'detached_head'
  patchText?: string; mergeHint?: string; changedFiles: string[]
}
export type DirLockResult = { acquired: true } | { acquired: false; blockedByTaskId: string; resourceKey: string }
export interface BaselineConflict { conflict: true; filePath: string; reason: 'modified_externally' | 'created_externally' | 'deleted_externally' }

type WorktreeRecord = GitWorktreeLease & {
  mergeStatus: GitWorktreeFinalizeResult['status'] | 'active' | 'aborted'; mergeCommit: string | null
  conflictReason: NonNullable<GitWorktreeFinalizeResult['reason']> | null; conflictFiles: string[]; patchAssetId: string | null
  createdAt: number; updatedAt: number; retainedTip: string | null
}
type DirLock = { resourceKey: string; taskId: string; executionEpoch: number }

/** 保存点既能独立提交，也能嵌入宿主的启动/派工事务；不能在这里提升 V1.1 的备份格式版本。 */
function atomic<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('SAVEPOINT studio_concurrency')
  try { const result = fn(); db.exec('RELEASE studio_concurrency'); return result }
  catch (error) { db.exec('ROLLBACK TO studio_concurrency; RELEASE studio_concurrency'); throw error }
}
export function initStudioWorkspaceConcurrencySchema(db: DatabaseSync): void {
  atomic(db, () => {
    db.exec('CREATE TABLE IF NOT EXISTS studio_schema_extension (name TEXT PRIMARY KEY) STRICT')
    if (!db.prepare("SELECT 1 FROM studio_schema_extension WHERE name = 'stage-d-1'").get()) db.exec(`CREATE TABLE IF NOT EXISTS studio_workspace_lock (
      resource_key TEXT PRIMARY KEY, resource_kind TEXT NOT NULL, task_id TEXT NOT NULL, execution_epoch INTEGER NOT NULL,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS studio_workspace_lock_task ON studio_workspace_lock(task_id);
    CREATE TABLE IF NOT EXISTS studio_task_worktree (
      task_id TEXT PRIMARY KEY, repo_root TEXT NOT NULL, worktree_path TEXT NOT NULL, branch_name TEXT NOT NULL,
      base_commit TEXT NOT NULL, target_branch TEXT, merge_mode TEXT NOT NULL, merge_status TEXT NOT NULL,
      merge_commit TEXT, conflict_reason TEXT, conflict_files_json TEXT, patch_asset_id TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, relative_subpath TEXT NOT NULL DEFAULT ''
    ) STRICT;
    CREATE INDEX IF NOT EXISTS studio_worktree_active ON studio_task_worktree(repo_root, merge_status);
    INSERT INTO studio_schema_extension VALUES ('stage-d-1');`)
    if (!db.prepare("SELECT 1 FROM pragma_table_info('studio_task_worktree') WHERE name='retained_tip'").get()) db.exec('ALTER TABLE studio_task_worktree ADD COLUMN retained_tip TEXT')
    if (!db.prepare('PRAGMA table_info(studio_task_worktree)').all().some(row => row.name === 'cleanup_hold')) {
      db.exec('ALTER TABLE studio_task_worktree ADD COLUMN cleanup_hold INTEGER NOT NULL DEFAULT 0')
    }
  })
}

const nulList = (text: string): string[] => text === '' ? [] : text.split('\0').slice(0, -1)
const oneLine = (text: string) => text.replace(/\n$/u, '')
const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'
const statusCode = (error: unknown) => (error as { status?: number }).status
function contains(parent: string, child: string): boolean {
  const path = relative(parent, child)
  return !isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`)
}
function overlaps(a: string, b: string): boolean { return contains(a, b) || contains(b, a) }

/** Git 只使用显式仓库和本地对象；不继承宿主的 Git 定位、身份、凭据、系统/全局配置或钩子。 */
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['--no-optional-locks', '-c', `core.hooksPath=${devNull}`, '-c', 'core.fsmonitor=false',
    '-c', 'protocol.allow=never', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'rerere.enabled=false',
    '-c', 'commit.gpgSign=false', '-c', 'merge.gpgSign=false', '-c', 'merge.autoStash=false', '-c', 'submodule.recurse=false',
    '-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000, maxBuffer: 64 * 1024 * 1024,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: devNull, GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_MERGE_AUTOEDIT: 'no',
      GIT_AUTHOR_NAME: 'Agent Studio Worker', GIT_AUTHOR_EMAIL: 'studio@local',
      GIT_COMMITTER_NAME: 'Agent Studio Worker', GIT_COMMITTER_EMAIL: 'studio@local' } })
}
function optionalGit(cwd: string, ...args: string[]): string | null {
  try { return oneLine(git(cwd, ...args)) } catch (error) { if (statusCode(error) === 1) return null; throw error }
}
const branchAt = (cwd: string) => optionalGit(cwd, 'symbolic-ref', '--quiet', '--short', 'HEAD')
const commonDir = (cwd: string) => realpathSync(oneLine(git(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir')))

/** 分类只读；空仓库保留仓库根但没有可签出的基线，调用方须锁定整个根目录串行执行。 */
export function classifyWorkspaceResource(workspacePath: string): WorkspaceResourceInfo {
  const canonicalWorkspace = realpathSync(workspacePath)
  if (!statSync(canonicalWorkspace).isDirectory()) throw new Error('Workspace must be a directory')
  let top: string
  try { top = oneLine(git(canonicalWorkspace, 'rev-parse', '--show-toplevel')) }
  catch (error) {
    const stderr = String((error as { stderr?: string }).stderr)
    if ((statusCode(error) === 128 && /not a git repository|must be run in a work tree/u.test(stderr))
      || isMissing(error)) return { kind: 'dir', canonicalWorkspace }
    throw error
  }
  const repoRoot = realpathSync(top), relativeSubpath = relative(repoRoot, canonicalWorkspace)
  if (!contains(repoRoot, canonicalWorkspace)) throw new Error('Git work tree does not contain the workspace')
  const headCommit = optionalGit(repoRoot, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}')
  return { kind: 'git', repoRoot, canonicalWorkspace, relativeSubpath, headCommit, targetBranch: branchAt(repoRoot), hasCommits: headCommit !== null }
}

/** 普通仓库的 .git 必须是本地真实目录；关联工作树必须有同一对象库登记的双向指针，不能仅凭任意 gitfile 借用别的仓库。 */
function checkWorktreeIdentity(root: string): string {
  if (realpathSync(root) !== root || oneLine(git(root, 'rev-parse', '--show-toplevel')) !== root) throw new Error('Git work tree root changed')
  const dotGit = join(root, '.git'), entry = lstatSync(dotGit), common = commonDir(root)
  if (entry.isDirectory() && common === dotGit) return common
  if (entry.isFile() && entry.nlink === 1 && entry.size < 16_384) {
    const admin = oneLine(git(root, 'rev-parse', '--absolute-git-dir'))
    if (dirname(admin) === join(common, 'worktrees') && realpathSync(admin) === admin) {
      const backlink = join(admin, 'gitdir'), stat = lstatSync(backlink)
      if (stat.isFile() && stat.nlink === 1 && stat.size < 16_384
        && realpathSync(resolve(admin, oneLine(readFileSync(backlink, 'utf8')))) === dotGit) return common
    }
  }
  throw new Error('Git worktree is not registered at this location')
}

/** 复用宿主的本地配置检查；另拒绝可运行三方驱动、改变工作区位置或改写合并策略的仓库选项。 */
function checkRepository(repo: string): void {
  const common = checkWorktreeIdentity(repo)
  if (!workspaceGitConfigSafe(dirname(common), common, []) || optionalGit(repo, 'config', '--local', '--no-includes', '--name-only',
    '--get-regexp', '^(merge\\..*\\.driver|branch\\..*\\.mergeoptions|core\\.(worktree|alternaterefscommand)|extensions\\.worktreeconfig)$') !== null) {
    throw new Error('Git repository configuration is not safe for automatic worktree operations')
  }
}

// 锁以物理仓库根为键，跨本进程内的管理器实例共享；失败的合并不能毒化后续等待者。
const repoQueues = new Map<string, Promise<void>>()
async function withMergeLock<T>(repo: string, fn: () => T): Promise<T> {
  const previous = repoQueues.get(repo) ?? Promise.resolve()
  let unlock!: () => void
  const turn = new Promise<void>(done => { unlock = done })
  repoQueues.set(repo, turn)
  await previous
  try { return fn() } finally { unlock(); if (repoQueues.get(repo) === turn) repoQueues.delete(repo) }
}
const dirtyPaths = (root: string, ignored = false) => nulList(git(root, 'status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all',
  ...(ignored ? ['--ignored=matching'] : []))).map(entry => entry.slice(3).replace(/\/$/u, ''))
const taskPatch = (cwd: string, range: string) => git(cwd, 'diff', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', '--binary', range, '--')
function safeTaskId(taskId: string): string {
  if (/^[a-z\d_-]{1,100}$/iu.test(taskId) && !/^(con|prn|aux|nul|com\d|lpt\d)$/iu.test(taskId)) return taskId
  return `id-${createHash('sha256').update(taskId).digest('hex').slice(0, 24)}`
}

/** 协调宿主的共享写资源：Git 在私有工作树工作，普通目录在数据库中按物理路径互斥。 */
export class WorkspaceConcurrencyManager {
  readonly #db: DatabaseSync
  readonly #roots: readonly string[]
  readonly #worktrees: string
  readonly #forceIsolate: boolean
  readonly baselines: BaselineFileTracker

  constructor({ db, stateDir, forceIsolate = false, protectedRoots = [] }: { db: DatabaseSync; stateDir: string; forceIsolate?: boolean; protectedRoots?: readonly string[] }) {
    initStudioWorkspaceConcurrencySchema(db)
    this.#db = db
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    this.#worktrees = join(realpathSync(stateDir), 'worktrees')
    this.#forceIsolate = forceIsolate
    this.#roots = protectedHostRoots(stateDir, [...protectedRoots])
    this.baselines = new BaselineFileTracker(this.#roots)
  }

  #checkRepository(root: string): void {
    const common = checkWorktreeIdentity(root)
    if (this.#roots.some(path => overlaps(path, root) || overlaps(path, common))) throw new Error('Git repository overlaps a protected host location')
    checkRepository(root)
  }

  worktreeScope(taskId: string) {
    const lease = this.getTaskWorktree(taskId)
    if (lease?.mergeStatus !== 'active' || !this.#registered(lease)) throw new Error('Invalid active worktree')
    return { effectiveWorkspacePath: lease.effectiveWorkspacePath, worktreePath: lease.worktreePath, commonGitDir: checkWorktreeIdentity(lease.repoRoot) }
  }

  activeGitTasksForRepo(repoRoot: string): string[] {
    return this.#db.prepare("SELECT task_id FROM studio_task_worktree WHERE repo_root=? AND merge_status='active' ORDER BY created_at, task_id")
      .all(realpathSync(repoRoot)).map(row => String(row.task_id))
  }
  shouldIsolateGitTask(repoRoot: string, mergeMode: GitConcurrentMergeMode, activeOtherWriteTasks: number, forceIsolate = false): boolean {
    if (this.#forceIsolate || forceIsolate || activeOtherWriteTasks > 0 || mergeMode === 'keep-branch') return true
    // 只在即将发放主检出的写权限时查状态；status 可能调用仓库配置的过滤器，必须先验证仓库。
    this.#checkRepository(repoRoot)
    return dirtyPaths(repoRoot).length > 0
  }

  getTaskWorktree(taskId: string): WorktreeRecord | undefined {
    const row = this.#db.prepare(`SELECT task_id taskId, repo_root repoRoot, worktree_path worktreePath, relative_subpath relativeSubpath,
      branch_name branchName, base_commit baseCommit, target_branch targetBranch, merge_mode mergeMode, merge_status mergeStatus,
      merge_commit mergeCommit, conflict_reason conflictReason, conflict_files_json conflictFilesJson, patch_asset_id patchAssetId, retained_tip retainedTip,
      created_at createdAt, updated_at updatedAt FROM studio_task_worktree WHERE task_id=?`).get(taskId)
    if (!row) return
    const { relativeSubpath, conflictFilesJson, ...rest } = row
    return { ...rest, effectiveWorkspacePath: join(String(row.worktreePath), String(relativeSubpath)),
      conflictFiles: JSON.parse(String(conflictFilesJson ?? '[]')) } as WorktreeRecord
  }
  setPatchAssetId(taskId: string, assetId: string): void {
    this.#db.prepare('UPDATE studio_task_worktree SET patch_asset_id=?, updated_at=? WHERE task_id=?').run(assetId, Date.now(), taskId)
  }

  /** 独立资源管理器可没有任务表；受管任务的分支名必须从同一账本读取，不能信任调用者拼出的分支。 */
  #taskCode(taskId: string): string | undefined {
    if (!this.#db.prepare("SELECT 1 FROM pragma_table_info('studio_task') WHERE name='display_code'").get()) return
    const row = this.#db.prepare('SELECT display_code FROM studio_task WHERE task_id=?').get(taskId)
    if (!row) return
    const code = normalizeTaskCode(String(row.display_code))
    if (!code) throw new Error('Invalid Studio task display code')
    return code
  }

  #ownsBranch({ taskId, branchName }: GitWorktreeLease): boolean {
    const old = `studio/task-${safeTaskId(taskId).slice(0, 16)}`
    if (branchName.replace(/-e[1-9]\d*$/u, '') === old || branchName === old) return true
    const code = this.#taskCode(taskId)
    return !!code && branchName.replace(/-r[1-9]\d*$/u, '') === `studio/${code}`
  }

  prepareGitWorktree({ taskId, resource, mergeMode }: { taskId: string; resource: WorkspaceResourceInfo; mergeMode: GitConcurrentMergeMode }): GitWorktreeLease {
    if (resource.kind !== 'git' || !resource.hasCommits || !resource.headCommit) throw new Error('Git worktree requires a committed base; use a directory lock')
    const { repoRoot, headCommit: baseCommit, targetBranch, relativeSubpath } = resource
    this.#checkRepository(repoRoot)
    if (!/^(?:[a-f\d]{40}|[a-f\d]{64})$/u.test(baseCommit) || !contains(repoRoot, resource.canonicalWorkspace)
      || relative(repoRoot, resource.canonicalWorkspace) !== relativeSubpath) throw new Error('Invalid Git workspace baseline')
    if (contains(repoRoot, this.#worktrees)) throw new Error('Managed worktrees cannot be stored inside the target repository')
    mkdirSync(this.#worktrees, { recursive: true, mode: 0o700 })
    if (realpathSync(this.#worktrees) !== this.#worktrees) throw new Error('Managed worktree directory changed')
    const prior = this.getTaskWorktree(taskId)
    if (prior?.mergeStatus === 'active') throw new Error('Task already has an active worktree')
    const id = safeTaskId(taskId), code = this.#taskCode(taskId), stem = `studio/${code ?? `task-${id.slice(0, 16)}`}`
    let branchName: string, worktreePath: string, epoch = prior ? 1 + Number(/-[re](\d+)$/u.exec(prior.branchName)?.[1] ?? 1) : 1
    do {
      if (!Number.isSafeInteger(epoch)) throw new Error('Invalid Studio worktree retry epoch')
      const suffix = epoch === 1 ? '' : `-${code ? 'r' : 'e'}${epoch}`
      branchName = stem + suffix; worktreePath = join(this.#worktrees, id + suffix); epoch++
    } while (lstatSync(worktreePath, { throwIfNoEntry: false }) || prior?.branchName === branchName
      || optionalGit(repoRoot, 'show-ref', '--verify', '--quiet', `refs/heads/${branchName}`) !== null)
    const effectiveWorkspacePath = join(worktreePath, relativeSubpath), now = Date.now()
    const lease = { taskId, repoRoot, worktreePath, effectiveWorkspacePath, branchName, baseCommit, targetBranch, mergeMode }
    // 先持久化租约，宿主在 worktree add 之后意外退出时恢复程序仍能定位目录和分支。
    atomic(this.#db, () => {
      this.#db.prepare("DELETE FROM studio_task_worktree WHERE task_id=? AND merge_status!='active'").run(taskId)
      this.#db.prepare(`INSERT INTO studio_task_worktree (task_id, repo_root, worktree_path, branch_name, base_commit,
        target_branch, merge_mode, merge_status, created_at, updated_at, relative_subpath) VALUES (?,?,?,?,?,?,?,'active',?,?,?)`)
        .run(taskId, repoRoot, worktreePath, branchName, baseCommit, targetBranch, mergeMode, now, now, relativeSubpath)
    })
    try {
      git(repoRoot, 'worktree', 'add', '-b', branchName, '--', worktreePath, baseCommit)
    } catch (error) {
      // add 未成功时不能删除同名分支：它可能是另一进程刚创建的。
      this.#setStatus(taskId, 'aborted'); throw error
    }
    try {
      // 主仓库的子目录可能尚未跟踪，或在 HEAD 中是一个链接；绝不借该链接在借用目录外创建文件。
      let cursor = worktreePath
      for (const part of relativeSubpath.split(sep).filter(Boolean)) {
        cursor = join(cursor, part)
        const entry = lstatSync(cursor, { throwIfNoEntry: false })
        if (!entry) mkdirSync(cursor)
        else if (!entry.isDirectory()) throw new Error('Workspace subpath is not a real directory in the Git baseline')
      }
      return lease
    } catch (error) { this.abortGitWorktree(taskId); throw error }
  }

  #setStatus(taskId: string, status: WorktreeRecord['mergeStatus'], result?: GitWorktreeFinalizeResult): void {
    this.#db.prepare(`UPDATE studio_task_worktree SET merge_status=?, merge_commit=?, conflict_reason=?, conflict_files_json=?,
      updated_at=? WHERE task_id=? AND merge_status='active'`).run(status, result?.mergeCommit ?? null, result?.reason ?? null,
      result?.conflictFiles ? JSON.stringify(result.conflictFiles) : null, Date.now(), taskId)
  }
  /** 删除前双向核验 Git 登记与私有目录，避免替换后的目录、分支或 .git 指针被当成租约现场。 */
  #registered(lease: GitWorktreeLease): boolean {
    const { worktreePath, repoRoot, branchName } = lease
    if (dirname(worktreePath) !== this.#worktrees || worktreePath === repoRoot || !this.#ownsBranch(lease)) throw new Error('Invalid managed lease')
    const records = git(repoRoot, 'worktree', 'list', '--porcelain', '-z').split('\0\0').map(record => record.split('\0'))
    const record = records.find(fields => fields[0] === `worktree ${worktreePath}`)
    if (!record) return false
    if (!record.includes(`branch refs/heads/${branchName}`)) throw new Error('Managed worktree branch changed')
    if (lstatSync(worktreePath, { throwIfNoEntry: false }) && checkWorktreeIdentity(worktreePath) !== commonDir(repoRoot)) {
      throw new Error('Managed worktree identity changed')
    }
    return true
  }
  #cleanup(lease: GitWorktreeLease, branch: 'keep' | 'merged' | 'discard'): void {
    // 登记缺失时，无法确定同名分支仍属于本租约（例如用户自行移除工作树后重新建分支），宁可保留。
    if (!this.#registered(lease)) return
    git(lease.repoRoot, 'worktree', 'remove', '--force', '--', lease.worktreePath)
    if (branch !== 'keep' && optionalGit(lease.repoRoot, 'show-ref', '--verify', '--quiet', `refs/heads/${lease.branchName}`) !== null) {
      git(lease.repoRoot, 'branch', branch === 'merged' ? '-d' : '-D', '--', lease.branchName)
    }
  }

  /** 产物快照失败时不清理现场；成功后在仓库互斥区内重新读取租约与主分支，避免用过时状态合并。 */
  async finalizeGitWorktree({ taskId, mergeMode, beforeCleanup, beforeMerge }: { taskId: string; mergeMode: GitConcurrentMergeMode
    beforeCleanup?: (lease: GitWorktreeLease) => Promise<void> | void; beforeMerge?: () => void }): Promise<GitWorktreeFinalizeResult> {
    const lease = this.getTaskWorktree(taskId)
    if (!lease || lease.mergeStatus !== 'active') throw new Error('No active task worktree')
    await beforeCleanup?.(lease)
    return withMergeLock(lease.repoRoot, () => {
      beforeMerge?.()
      const current = this.getTaskWorktree(taskId)
      if (current?.mergeStatus !== 'active' || current.worktreePath !== lease.worktreePath) throw new Error('Task worktree is no longer active')
      const { worktreePath: wt, repoRoot: repo, branchName, baseCommit } = lease
      this.#checkRepository(repo)
      if (!this.#registered(lease) || !existsSync(wt)) throw new Error('Managed worktree is missing')
      if (dirtyPaths(wt).length) {
        git(wt, 'add', '--all', '--', '.')
        // 暂存后又撤回的修改可能刚好恢复 HEAD；不能因此生成空提交，也不能因 commit 报空而遗留租约。
        if (optionalGit(wt, 'diff', '--cached', '--quiet', '--no-ext-diff', '--') === null) {
          git(wt, 'commit', '--no-gpg-sign', '-m', 'Record Agent Studio task changes')
        }
        if (dirtyPaths(wt).length) throw new Error('Worktree still contains changes that Git could not record')
      }
      const range = `${baseCommit}..HEAD`
      const commits = Number(git(wt, 'rev-list', '--count', range))
      const changedFiles = nulList(git(wt, 'diff', '--no-ext-diff', '--no-textconv', '--name-only', '--no-renames', '-z', range, '--'))
      const summary = { branchName, baseCommit, changedFiles }
      const finish = (result: GitWorktreeFinalizeResult) => {
        if (result.status === 'conflict' || result.status === 'kept_branch') {
          // 先记下须保留的分支。即使清理中断，下一次恢复也不能把这些分支当作孤立活动租约删掉。
          this.#db.prepare('UPDATE studio_task_worktree SET retained_tip=? WHERE task_id=?').run(oneLine(git(wt, 'rev-parse', '--verify', 'HEAD^{commit}')), taskId)
          this.#setStatus(taskId, result.status, result); this.#cleanup(lease, 'keep')
        } else {
          this.#cleanup(lease, result.status === 'merged' ? 'merged' : 'discard'); this.#setStatus(taskId, result.status, result)
        }
        return result
      }
      if (!changedFiles.length && !commits) return finish({ ...summary, status: 'no_changes' })
      const branchRef = `refs/heads/${branchName}`
      const patch = () => taskPatch(wt, range)
      if (mergeMode === 'keep-branch') return finish({ ...summary, status: 'kept_branch', patchText: patch(), mergeHint: `git merge -- ${branchRef}` })
      const conflict = (reason: NonNullable<GitWorktreeFinalizeResult['reason']>, conflictFiles: string[] = []) =>
        finish({ ...summary, status: 'conflict', reason, conflictFiles, patchText: patch() })
      const target = branchAt(repo)
      if (!target) return conflict('detached_head')
      if (target !== lease.targetBranch) return conflict('branch_changed')
      const dirty = dirtyPaths(repo, true)
      const overlapping = changedFiles.filter(path => dirty.some(other => overlaps(path, other)))
      if (overlapping.length) return conflict('dirty_overlap', overlapping)
      const gitDir = oneLine(git(repo, 'rev-parse', '--absolute-git-dir'))
      const unmerged = () => nulList(git(repo, 'diff', '--name-only', '--diff-filter=U', '-z', '--'))
      // 永不 abort 用户自己发起的操作；忽略文件也不可被 merge 默认的 overwrite-ignore 语义覆盖。
      if (['MERGE_HEAD','rebase-merge','rebase-apply','CHERRY_PICK_HEAD','REVERT_HEAD','sequencer','BISECT_START']
        .some(name => existsSync(join(gitDir, name)))) return conflict('merge_conflict', unmerged())
      const merge = (...args: string[]) => git(repo, 'merge', '--no-overwrite-ignore', '--no-autostash', '--no-squash', ...args, '--', branchRef)
      try { merge('--ff-only') }
      catch (error) {
        if (statusCode(error) !== 128 || optionalGit(repo, 'merge-base', '--is-ancestor', 'HEAD', branchRef) !== null) throw error
        try { merge('--no-edit', '--no-ff', '--commit', '-s', 'ort') }
        catch (mergeError) {
          if (!existsSync(join(gitDir, 'MERGE_HEAD'))) {
            if (statusCode(mergeError) === 1 || statusCode(mergeError) === 2) return conflict('merge_conflict', unmerged())
            throw mergeError
          }
          let files: string[]
          try { files = unmerged() } finally { git(repo, 'merge', '--abort') }
          return conflict('merge_conflict', files)
        }
      }
      return finish({ ...summary, status: 'merged', mergeCommit: oneLine(git(repo, 'rev-parse', '--verify', 'HEAD')) })
    })
  }

  /** 交付校验或收尾失败后保留未提交的实际工作树；普通的待审分支仍按原流程清理临时目录。 */
  holdGitWorktree(taskId: string): void {
    this.#db.prepare("UPDATE studio_task_worktree SET cleanup_hold=1, merge_status='kept_branch', updated_at=? WHERE task_id=? AND merge_status='active'")
      .run(Date.now(), taskId)
  }

  /** 只删除该任务收尾时保留的同一分支。若用户移动了分支、另行签出或缺少补丁回执，则拒绝丢弃。 */
  discardTaskBranch(taskId: string, savedPatchSha256?: string): void {
    const lease = this.getTaskWorktree(taskId)
    if (lease?.mergeStatus !== 'conflict' || !lease.patchAssetId || !this.#ownsBranch(lease)) {
      throw new Error('No verifiable preserved task branch and patch.')
    }
    this.#checkRepository(lease.repoRoot)
    const ref = `refs/heads/${lease.branchName}`
    const current = optionalGit(lease.repoRoot, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`)
    if (current !== null) {
      // 老账本没有 tip，只能验证宿主从该基线生成的单个提交及完整补丁；不能据同名分支删除后来的手工提交。
      const matches = lease.retainedTip ? current === lease.retainedTip : !!savedPatchSha256
        && oneLine(git(lease.repoRoot, 'show', '-s', '--format=%P%n%an%n%ae%n%s', current, '--'))
          === `${lease.baseCommit}\nAgent Studio Worker\nstudio@local\nRecord Agent Studio task changes`
        && createHash('sha256').update(taskPatch(lease.repoRoot, `${lease.baseCommit}..${current}`)).digest('hex') === savedPatchSha256
      if (!matches || optionalGit(lease.repoRoot, 'symbolic-ref', '--quiet', ref) !== null) throw new Error('Preserved branch identity changed.')
      git(lease.repoRoot, 'branch', '-D', '--', lease.branchName)
    }
    // 外部删除已完成但 SQLite 尚未提交时，重复的同一决定仍能结算；补丁记录始终保留。
    this.#db.prepare("UPDATE studio_task_worktree SET merge_status='aborted', updated_at=? WHERE task_id=? AND merge_status='conflict'").run(Date.now(), taskId)
  }

  abortGitWorktree(taskId: string): boolean {
    const lease = this.getTaskWorktree(taskId)
    if (lease?.mergeStatus !== 'active') return false
    this.#checkRepository(lease.repoRoot)
    this.#cleanup(lease, 'discard'); this.#setStatus(taskId, 'aborted'); return true
  }
  reconcileStaleResources(activeTaskIds: Iterable<string>): void {
    const active = new Set(activeTaskIds)
    for (const row of this.#db.prepare("SELECT DISTINCT task_id FROM studio_workspace_lock WHERE resource_kind='dir'").all()) {
      if (!active.has(String(row.task_id))) this.releaseDirWriteLock(String(row.task_id))
    }
    for (const row of this.#db.prepare("SELECT task_id FROM studio_task_worktree WHERE merge_status='active'").all()) {
      if (!active.has(String(row.task_id))) this.abortGitWorktree(String(row.task_id))
    }
    // 恢复在“保留分支”状态提交之后、移除工作树之前中断的收尾；已清理的历史记录无需再访问仓库。
    for (const row of this.#db.prepare("SELECT task_id, worktree_path FROM studio_task_worktree WHERE merge_status IN ('conflict','kept_branch') AND cleanup_hold=0").all()) {
      if (!active.has(String(row.task_id)) && existsSync(String(row.worktree_path))) {
        const lease = this.getTaskWorktree(String(row.task_id))!
        this.#checkRepository(lease.repoRoot); this.#cleanup(lease, 'keep')
      }
    }
  }

  #locks(): DirLock[] {
    return this.#db.prepare(`SELECT resource_key resourceKey, task_id taskId, execution_epoch executionEpoch FROM studio_workspace_lock
      WHERE resource_kind='dir' ORDER BY created_at, resource_key`).all() as DirLock[]
  }
  activeDirLockFor(dirPath: string): DirLock | undefined {
    const key = realpathSync(dirPath)
    return this.#locks().find(row => overlaps(row.resourceKey, key))
  }
  tryAcquireDirWriteLock(dirPath: string, taskId: string, executionEpoch: number): DirLockResult {
    const key = realpathSync(dirPath)
    if (!statSync(key).isDirectory()) throw new Error('Directory write lock requires a directory')
    return atomic(this.#db, () => {
      // 先获取 SQLite 写事务，再枚举所有父子路径；两个连接不能各自按空快照同时获锁。
      this.#db.exec('UPDATE studio_workspace_lock SET updated_at=updated_at WHERE 0')
      const blocker = this.#locks().find(row => row.taskId !== taskId && overlaps(row.resourceKey, key))
      if (blocker) return { acquired: false, blockedByTaskId: blocker.taskId, resourceKey: blocker.resourceKey }
      const now = Date.now()
      this.#db.prepare(`INSERT INTO studio_workspace_lock VALUES (?, 'dir', ?, ?, ?, ?) ON CONFLICT(resource_key) DO UPDATE SET
        execution_epoch=excluded.execution_epoch, updated_at=excluded.updated_at`).run(key, taskId, executionEpoch, now, now)
      return { acquired: true }
    })
  }
  releaseDirWriteLock(taskId: string): boolean {
    const released = Number(this.#db.prepare("DELETE FROM studio_workspace_lock WHERE resource_kind='dir' AND task_id=?").run(taskId).changes) > 0
    if (released) this.baselines.clearTask(taskId)
    return released
  }
}

// 创建目标可以有尚不存在的尾段；沿最近可解析的祖先规范化其余路径，不能把权限错误当作缺失。
function canonicalFile(path: string): string {
  const absolute = resolve(path), suffix: string[] = []
  for (let cursor = absolute; ; cursor = dirname(cursor)) {
    try { return join(realpathSync(cursor), ...suffix) }
    catch (error) {
      if (!isMissing(error) || cursor === dirname(cursor) || lstatSync(cursor, { throwIfNoEntry: false })) throw error
      suffix.unshift(basename(cursor))
    }
  }
}
type Fingerprint = { existed: false } | { existed: true; size: number; mtimeMs: number; sha256: string }
function fingerprint(path: string): Fingerprint {
  let fd: number
  try { fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)) }
  catch (error) { if (isMissing(error)) return { existed: false }; throw error }
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile()) throw new Error('File baseline requires a regular file')
    const hash = createHash('sha256'), chunk = Buffer.allocUnsafe(64 * 1024)
    for (let bytes; (bytes = readSync(fd, chunk)) > 0;) hash.update(chunk.subarray(0, bytes))
    const after = statSync(path)
    if (after.dev !== stat.dev || after.ino !== stat.ino || after.ctimeMs !== stat.ctimeMs || after.size !== stat.size) throw new Error('File changed while hashing baseline')
    return { existed: true, size: stat.size, mtimeMs: stat.mtimeMs, sha256: hash.digest('hex') }
  } finally { closeSync(fd) }
}

/** 保存每个任务最后认可的磁盘指纹；重复读不能冲掉旧基线，只有成功的本任务写入才推进预期版本。 */
export class BaselineFileTracker {
  readonly #tasks = new Map<string, { files: Map<string, Fingerprint>; aliases: Map<string, string> }>()
  constructor(private readonly protectedRoots: readonly string[] = []) {}
  #file(taskId: string, filePath: string) {
    const lexical = resolve(filePath), physical = canonicalFile(lexical)
    if (this.protectedRoots.some(root => contains(root, physical) || contains(root, lexical))) throw new Error('File baseline cannot access a protected path')
    let task = this.#tasks.get(taskId)
    if (!task) { task = { files: new Map(), aliases: new Map() }; this.#tasks.set(taskId, task) }
    const key = task.aliases.get(lexical) ?? physical
    task.aliases.set(lexical, key)
    return { files: task.files, key, physical }
  }
  recordBaseline(taskId: string, filePath: string): void {
    const { files, key, physical } = this.#file(taskId, filePath)
    if (!files.has(key)) files.set(key, fingerprint(physical))
  }
  verifyBeforeWrite(taskId: string, filePath: string): BaselineConflict | undefined {
    const { files, key, physical } = this.#file(taskId, filePath)
    const before = files.get(key)
    if (physical !== key) return { conflict: true, filePath, reason: 'modified_externally' }
    const now = fingerprint(physical)
    if (!before) { files.set(key, now); return }
    if (before.existed !== now.existed) return { conflict: true, filePath, reason: now.existed ? 'created_externally' : 'deleted_externally' }
    if (before.existed && now.existed && (before.size !== now.size || before.mtimeMs !== now.mtimeMs || before.sha256 !== now.sha256)) {
      return { conflict: true, filePath, reason: 'modified_externally' }
    }
  }
  recordTaskWrite(taskId: string, filePath: string): void {
    const { files, key, physical } = this.#file(taskId, filePath)
    if (key !== physical) throw new Error('Write target changed since baseline')
    files.set(key, fingerprint(physical))
  }
  /** 只采样小的常规文件，不跟随链接；同时限制文件数与枚举项数，巨大或稀疏目录留给首次读写时按需建基线。 */
  snapshotDirectoryBaselines(taskId: string, dirPath: string, maxFiles = 512): number {
    const limit = Math.min(512, Math.max(0, Math.floor(maxFiles))), dirs = [realpathSync(dirPath)]
    let recorded = 0, budget = 16_384
    while (dirs.length && recorded < limit && budget > 0) {
      const path = dirs.pop()!
      if (this.protectedRoots.some(root => contains(root, path)) || realpathSync(path) !== path) continue
      const dir = opendirSync(path)
      try {
        while (recorded < limit && budget-- > 0) {
          const entry = dir.readSync()
          if (!entry) break
          if (entry.name === '.git' || entry.name === 'node_modules') continue
          const child = join(path, entry.name)
          if (this.protectedRoots.some(root => contains(root, child))) continue
          if (entry.isDirectory()) dirs.push(child)
          else if (entry.isFile() && lstatSync(child).size <= 5 * 1024 * 1024) { this.recordBaseline(taskId, child); recorded++ }
        }
      } finally { dir.closeSync() }
    }
    return recorded
  }
  clearTask(taskId: string): void { this.#tasks.delete(taskId) }
}

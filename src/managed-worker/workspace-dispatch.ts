import { existsSync } from 'node:fs'
import { dirname } from 'node:path'
import { StudioError } from '../studio/pending.ts'
import type { StudioTaskSummary } from '../studio/protocol.ts'
import type { ManagedWorkerStore, StudioExecution } from './store.ts'
import { classifyWorkspaceResource, type GitConcurrentMergeMode, type GitWorktreeLease } from './workspace-concurrency.ts'
import { inGuardRoot } from './worker-guard.ts'
import { assertWorkspaceTraversal, canonicalizeWorkspaceRoot, verifyWorkspaceIdentity, worktreeProtectedRoots, type WorkspaceBinding, type WorktreeScope } from './workspace.ts'

interface WaitingWriter { taskId: string; dir: string; epoch: number; signal: AbortSignal; blocker?: string; resolve(): void; reject(error: unknown): void }
export interface DispatchWorkspace {
  binding: WorkspaceBinding | null; dir?: string; directRepo?: string; lease?: GitWorktreeLease; scope?: WorktreeScope
}
const overlaps = (a: string, b: string) => inGuardRoot(a, b) || inGuardRoot(b, a)

/** 在创建原生 Worker 前取得资源租约；等待者保留原派工和取消信号，不创建第二个任务或重放所有者消息。 */
export class WorkspaceDispatch {
  readonly #direct = new Map<string, { repos: Set<string>; done: PromiseWithResolvers<void> }>()
  readonly #waiting = new Map<string, WaitingWriter>()
  constructor(private readonly store: ManagedWorkerStore, private readonly mergeMode: GitConcurrentMergeMode) {}

  private trackDirectWriter(taskId: string, repo: string): void {
    const writer = this.#direct.get(taskId) ?? { repos: new Set<string>(), done: Promise.withResolvers<void>() }
    writer.repos.add(repo); this.#direct.set(taskId, writer)
  }

  private otherGitWriter(taskId: string, repo: string): boolean {
    return [...this.#direct].some(([id, writer]) => id !== taskId && writer.repos.has(repo))
      || this.store.concurrency.activeGitTasksForRepo(repo).some(id => id !== taskId)
      || this.store.writeWorkspaceCandidates(taskId).some(path => {
        if (!inGuardRoot(repo, path) || !existsSync(path)) return false
        const other = classifyWorkspaceResource(path)
        return other.kind === 'git' && other.repoRoot === repo
      })
  }

  async prepare(task: StudioTaskSummary, binding: WorkspaceBinding | null, signal: AbortSignal): Promise<DispatchWorkspace> {
    if (!binding) return { binding }
    signal.throwIfAborted()
    const { taskId } = task, resource = classifyWorkspaceResource(binding.root), manager = this.store.concurrency
    if (resource.kind === 'git' && resource.hasCommits) {
      if (task.permission === 'read-only') return { binding }
      if (!manager.shouldIsolateGitTask(resource.repoRoot, this.mergeMode, Number(this.otherGitWriter(taskId, resource.repoRoot)))) {
        this.trackDirectWriter(taskId, resource.repoRoot); return { binding, directRepo: resource.repoRoot }
      }
      canonicalizeWorkspaceRoot(resource.repoRoot, this.store.guardProtectedRoots)
      assertWorkspaceTraversal(resource.repoRoot, this.store.guardProtectedRoots)
      const lease = manager.prepareGitWorktree({ taskId, resource, mergeMode: this.mergeMode })
      const scope = manager.worktreeScope(taskId)
      return { lease, scope, binding: canonicalizeWorkspaceRoot(lease.effectiveWorkspacePath, worktreeProtectedRoots(this.store.guardProtectedRoots, scope)) }
    }
    const dir = resource.kind === 'git' ? resource.repoRoot : resource.canonicalWorkspace
    if (task.permission === 'workspace-write') {
      await this.waitForDirectory(taskId, dir, signal)
      signal.throwIfAborted()
      if (!verifyWorkspaceIdentity(binding.root, binding)) throw new Error('Queued workspace identity changed.')
      manager.baselines.snapshotDirectoryBaselines(taskId, binding.root)
    }
    return { binding, dir }
  }

  private async waitForDirectory(taskId: string, dir: string, signal: AbortSignal) {
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    const writer: WaitingWriter = { taskId, dir, signal, epoch: this.store.nextExecutionEpoch(taskId), resolve, reject }
    this.#waiting.set(taskId, writer)
    const wake = () => this.pump()
    signal.addEventListener('abort', wake, { once: true })
    try { this.pump(); await promise } finally { signal.removeEventListener('abort', wake) }
  }

  /** 同资源按到达顺序保留候位；不相关目录可以越过等待者。每次释放或取消时同步授锁，避免新派工插队。 */
  private pump(): void {
    const ahead: WaitingWriter[] = []
    for (const writer of this.#waiting.values()) {
      const { taskId, dir, epoch, signal } = writer
      try {
        signal.throwIfAborted()
        if (this.store.task(taskId)?.status !== 'queued') throw new Error('Directory waiter is no longer queued.')
        let blocker = ahead.find(other => overlaps(other.dir, dir))?.taskId
        if (!blocker) {
          const lock = this.store.concurrency.tryAcquireDirWriteLock(dir, taskId, epoch)
          if (!lock.acquired) blocker = lock.blockedByTaskId
        }
        if (blocker) {
          if (writer.blocker !== blocker) this.store.setDirectoryWait(taskId, blocker)
          writer.blocker = blocker; ahead.push(writer); continue
        }
        if (writer.blocker) this.store.setDirectoryWait(taskId)
        this.#waiting.delete(taskId); writer.resolve()
      } catch (error) {
        this.#waiting.delete(taskId)
        try { if (writer.blocker) this.store.setDirectoryWait(taskId) } finally { writer.reject(error) }
      }
    }
  }

  /** 额外授权只在精确目标上生效。已运行的只读 Session 不得绕过现役写锁或需要工作树隔离的 Git 写任务。 */
  baselineTarget(workspace: DispatchWorkspace, execution: StudioExecution, path: string, mutation: boolean, approved: boolean): boolean {
    const { taskId, executionEpoch } = execution, manager = this.store.concurrency
    if (workspace.scope) return false
    const local = !!workspace.binding && inGuardRoot(workspace.binding.root, path)
    let dir = local ? workspace.dir : undefined
    if (!dir) {
      if (!approved && (mutation || local)) return false
      let parent = dirname(path)
      while (!existsSync(parent) && dirname(parent) !== parent) parent = dirname(parent)
      const resource = classifyWorkspaceResource(parent)
      if (resource.kind === 'git' && resource.hasCommits) {
        // 常设写权限已在派工时核验；不能把本任务在同一主检出的修改误判为新的脏检出。
        if (local && workspace.directRepo === resource.repoRoot) return false
        if (mutation && manager.shouldIsolateGitTask(resource.repoRoot, this.mergeMode, Number(this.otherGitWriter(taskId, resource.repoRoot)))) {
          throw new StudioError('STUDIO_WORKSPACE_BUSY', 'This Git write needs a new isolated workspace-write task.', 409)
        }
        if (mutation) this.trackDirectWriter(taskId, resource.repoRoot)
        return false
      }
      dir = resource.kind === 'git' ? resource.repoRoot : resource.canonicalWorkspace
    }
    if (mutation && approved) {
      const lock = manager.tryAcquireDirWriteLock(dir, taskId, executionEpoch)
      if (!lock.acquired) throw new StudioError('STUDIO_WORKSPACE_BUSY', `Task ${lock.blockedByTaskId} currently holds this write lock.`, 409)
    }
    return true
  }

  async finalize(task: StudioTaskSummary, lease: GitWorktreeLease, signal: AbortSignal, current: () => void) {
    const { taskId, projectId, conversationId } = task, manager = this.store.concurrency
    // 首个任务可能在没有竞争时直接取得主工作区，后来者的合并不能在它仍能写入时修改该目录。
    const direct = [...this.#direct.values()].filter(writer => writer.repos.has(lease.repoRoot))
    if (lease.mergeMode === 'auto-merge' && direct.length) {
      signal.throwIfAborted()
      const stop = Promise.withResolvers<never>(), abort = () => stop.reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      try { await Promise.race([Promise.all(direct.map(writer => writer.done.promise)), stop.promise]) }
      finally { signal.removeEventListener('abort', abort) }
    }
    const result = await manager.finalizeGitWorktree({ taskId, mergeMode: lease.mergeMode, beforeCleanup: () => {
      current()
      for (const output of this.store.assets.list({ taskId, direction: 'output' })) {
        if (output.sourcePath && inGuardRoot(lease.worktreePath, output.sourcePath)) {
          if (output.storageMode !== 'managed') throw new Error('Worktree output has no independent snapshot.')
          this.store.assets.openContent(output.assetId)
        }
      }
    }, beforeMerge: current })
    if (result.patchText !== undefined) this.store.write(() => {
      const patch = this.store.assets.storeManagedBuffer({ taskId, conversationId, projectId, filename: `${result.branchName.slice('studio/'.length)}.patch`,
        mimeType: 'text/x-diff', direction: 'output', originChannel: 'worktree', buffer: Buffer.from(result.patchText!) })
      manager.setPatchAssetId(taskId, patch.assetId)
    })
    return result
  }

  release(taskId: string): void {
    this.store.assertActive()
    try { this.store.concurrency.abortGitWorktree(taskId) }
    finally {
      this.#direct.get(taskId)?.done.resolve(); this.#direct.delete(taskId)
      this.store.concurrency.releaseDirWriteLock(taskId)
      this.store.concurrency.baselines.clearTask(taskId)
      this.pump()
    }
  }
}

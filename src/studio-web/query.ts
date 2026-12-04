/** 查看的请求可取消；由调用方选择需要持续刷新的最新页。 */
import { useSyncExternalStore } from 'react'

export interface QuerySnapshot<T> { data?: T; failure?: unknown }
export interface StudioQuery<T> {
  getSnapshot: () => QuerySnapshot<T>
  subscribe: (listener: () => void) => () => void
  reload: () => void
  reconcile: (update: (current: T | undefined) => T | undefined) => void
}

/** 同一个查询共用一个请求；失去最后一个订阅者时停止轮询。 */
export function createQuery<T>(load: (signal: AbortSignal) => Promise<T>, interval?: number): StudioQuery<T> {
  const listeners = new Set<() => void>()
  let snapshot: QuerySnapshot<T> = {}
  let timer: ReturnType<typeof setTimeout> | undefined
  let request: AbortController | undefined
  let refreshQueued = false, sequence = 0, published = 0
  const publish = (version: number, value: QuerySnapshot<T>) => {
    if (version <= published) return
    published = version
    snapshot = value
    for (const listener of listeners) listener()
  }
  const run = async () => {
    if (!listeners.size) return
    clearTimeout(timer)
    const controller = request = new AbortController()
    const version = ++sequence
    try {
      const data = await load(controller.signal)
      if (!controller.signal.aborted) publish(version, { data })
    } catch (failure) {
      if (!controller.signal.aborted) publish(version, { ...snapshot, failure })
    } finally {
      if (!controller.signal.aborted) {
        request = undefined
        if (refreshQueued) {
          refreshQueued = false
          void start()
        } else if (interval !== undefined && listeners.size) {
          timer = setTimeout(start, document.hidden ? interval * 4 : interval)
        }
      }
    }
  }
  const start = () => { if (!request) void run() }
  const visibility = () => { if (!document.hidden) start() }
  const reload = () => {
    // 失效通知只合并为一次尾随读取，不提高已展示的版本；持续收到通知时，每轮仍可发布快照。
    if (request) refreshQueued = true
    else start()
  }
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      const first = listeners.size === 0
      listeners.add(listener)
      if (first) {
        if (interval !== undefined) document.addEventListener('visibilitychange', visibility)
        start()
      }
      return () => {
        listeners.delete(listener)
        if (!listeners.size) {
          clearTimeout(timer)
          request?.abort()
          request = undefined
          refreshQueued = false
          if (interval !== undefined) document.removeEventListener('visibilitychange', visibility)
        }
      }
    },
    reload,
    reconcile(update) {
      // 写入回执和请求启动共用序号，回执一经展示便不能被写入前启动的读取覆盖。
      const data = update(snapshot.data)
      if (data !== undefined) publish(++sequence, { data })
      reload()
    },
  }
}

export function useQuery<T>(query: StudioQuery<T>) {
  return useSyncExternalStore(query.subscribe, query.getSnapshot, query.getSnapshot)
}

/** 拒绝服务端发回的无效或已访问过的分页游标。游标本身不用于客户端推算。 */
export function nextPage(cursors: readonly number[], next: number | undefined): number | undefined {
  return typeof next === 'number' && Number.isSafeInteger(next) && next >= 0 && !cursors.includes(next) ? next : undefined
}

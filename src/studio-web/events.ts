import { STUDIO_EVENTS, STUDIO_HEADER, type StudioEvent } from '../studio/protocol.ts'

/** 只接受失效提示和公开的工作阶段；正文和决定始终从已鉴权的快照读取。 */
function parse(data: string): StudioEvent | undefined {
  try {
    const event = JSON.parse(data)
    if (event?.kind === 'update' && event.scope === 'studio' && (event.conversationId === undefined || typeof event.conversationId === 'string')) return event
    if (event?.kind === 'activity' && typeof event.messageId === 'string' && typeof event.conversationId === 'string'
      && (event.topicId === undefined || typeof event.topicId === 'string') && (event.phase === 'thinking' || event.phase === 'responding')) return event
  } catch { /* 不完整或未知事件不改变当前快照。 */ }
}

/** EventSource 无法带 Studio 请求头；以 fetch 读取 UTF-8 SSE，断开时仅重连订阅，不重放写操作。 */
export function subscribeStudioEvents(notify: (event: StudioEvent) => void): () => void {
  if (typeof fetch !== 'function' || typeof ReadableStream === 'undefined' || typeof TextDecoder === 'undefined') return () => {}
  const controller = new AbortController(), { signal } = controller
  let timer: ReturnType<typeof setTimeout> | undefined, backoff = 500
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  const stop = () => {
    clearTimeout(timer)
    timer = undefined
    controller.abort()
    void reader?.cancel().catch(() => {})
  }
  const connect = async (reconnecting: boolean) => {
    timer = undefined
    if (signal.aborted) return
    try {
      const response = await fetch(STUDIO_EVENTS, { headers: { [STUDIO_HEADER]: '1', accept: 'text/event-stream' }, credentials: 'same-origin', signal })
      // 失效凭据不会因退避而恢复；结束本次订阅，不再安排下一次连接。
      if (response.status === 401 || response.status === 403) stop()
      reader = response.body?.getReader()
      if (signal.aborted) return
      if (!reader || !response.ok || !response.headers.get('content-type')?.startsWith('text/event-stream')) throw new Error('Stream unavailable')
      // 服务端不重放断线期间的通知，重新拿到流即补读快照，不等首个 data 帧。
      if (reconnecting) notify({ kind: 'update', scope: 'studio' })
      const decoder = new TextDecoder()
      let tail = '', data = ''
      while (!signal.aborted) {
        const { value, done } = await reader.read()
        if (done || signal.aborted) break
        tail += decoder.decode(value, { stream: true })
        let end: number
        while (!signal.aborted && (end = tail.indexOf('\n')) >= 0) {
          const line = tail.slice(0, end).replace(/\r$/u, '')
          tail = tail.slice(end + 1)
          if (line.startsWith('data:')) data += line.slice(5).trimStart() + '\n'
          else if (!line) {
            const event = data && parse(data)
            if (event) { backoff = 500; notify(event) }
            data = ''
          }
          if (data.length > 16_384) throw new Error('Studio event too large')
        }
        if (tail.length > 16_384) throw new Error('Studio event too large')
      }
    } catch { /* 轮询继续提供离线或旧宿主的快照。 */ }
    finally { await reader?.cancel().catch(() => {}); reader?.releaseLock(); reader = undefined }
    if (!signal.aborted) { timer = setTimeout(connect, backoff, true); backoff = Math.min(backoff * 2, 30_000) }
  }
  void connect(false)
  return stop
}

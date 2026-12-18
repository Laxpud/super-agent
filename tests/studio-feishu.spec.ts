import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { EventDispatcher } from '@larksuiteoapi/node-sdk'
import { ManagedWorkerStore } from '../src/managed-worker/store.ts'
import { StudioService } from '../src/studio/service.ts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { feishuSourceScope, type FeishuBindingConfig } from '../src/studio/feishu-binding.ts'
import { StudioFeishuSdk } from '../src/studio/feishu-sdk.ts'
import { FEISHU_PROCESSING_EMOJI, StudioFeishuConversation, type StudioFeishuDelivery, type StudioFeishuPort } from '../src/studio/feishu.ts'
import { ASSISTANT_CONVERSATION, GUARD_PENDING_CHOICES, GUARD_PENDING_PREFIX, SELF_UPDATE_CHOICES, type StudioPending } from '../src/studio/protocol.ts'

interface HttpRequest { url?: string; method?: string; params?: unknown; data?: unknown; proxy?: unknown; maxRedirects?: number }
interface MockSocket { dispatcher: EventDispatcher; open(): void; disconnect(): void }
const network = vi.hoisted(() => ({ request: vi.fn<(config: HttpRequest) => unknown>(), socket: vi.fn<(socket: MockSocket) => void>() }))

// 只替换网络边界。实际 SDK 仍负责 V2 分发、token 请求、路径和请求体序列化。
vi.mock('@larksuiteoapi/node-sdk', async importOriginal => {
  const sdk = await importOriginal<typeof import('@larksuiteoapi/node-sdk')>()
  /** 让测试显式控制长连接的建立与断开，同时保留 SDK 的事件分发器。 */
  class MockWSClient {
    private connected = false
    constructor(private readonly options: ConstructorParameters<typeof sdk.WSClient>[0]) {}
    start({ eventDispatcher }: { eventDispatcher: EventDispatcher }): Promise<void> {
      network.socket({ dispatcher: eventDispatcher, open: () => { this.connected = true; this.options.onReady?.() },
        disconnect: () => { this.connected = false; this.options.onError?.(new Error('Mock disconnect')) } })
      return Promise.resolve()
    }
    getConnectionStatus() { return { state: this.connected ? 'connected' : 'connecting' } }
    close() { this.connected = false }
  }
  return { ...sdk, WSClient: MockWSClient, defaultHttpInstance: {
    create: (options: Parameters<typeof sdk.defaultHttpInstance.create>[0]) => sdk.defaultHttpInstance.create({ ...options,
      adapter: async config => ({ data: await network.request(config), status: 200, statusText: 'OK', headers: {}, config }),
    }),
  } }
})

const binding: FeishuBindingConfig = { appId: 'cli_0123456789abcdef', botOpenId: 'ou_robot', ownerOpenId: 'ou_owner', chatId: 'oc_private' }
const scope = feishuSourceScope(binding)
const cutover = Date.now() - 60_000
const receipt = (messageId: string, chatId = binding.chatId) => ({ code: 0, data: { message_id: messageId, chat_id: chatId } })
const newSdk = () => new StudioFeishuSdk(binding.appId, 'mock-app-secret')
const path = (config: HttpRequest) => new URL(config.url!).pathname
const writes = () => network.request.mock.calls.map(([request]) => request).filter(request => path(request).startsWith('/open-apis/im/'))
const body = (request: HttpRequest) => JSON.parse(request.data as string) as {
  content: string; msg_type?: string; reply_in_thread?: boolean; uuid?: string; receive_id?: string
}
function expectPendingStatus(content: string, template: string, subtitle: string, token: string, resolution: string) {
  const card = JSON.parse(content)
  expect(card.header).toMatchObject({ template, subtitle: { tag: 'plain_text', content: subtitle }, icon: { tag: 'standard_icon', token } })
  expect(card.body.elements).toContainEqual({ tag: 'div', text: { tag: 'plain_text', content: resolution } })
}

const envelope = (type: string, event: object, appId = binding.appId) => ({ schema: '2.0', header: { event_type: type, app_id: appId }, event })

const owner = { sender_type: 'user', sender_id: { open_id: binding.ownerOpenId } }
function message(fields: object = {}, sender = owner, appId = binding.appId) {
  return envelope('im.message.receive_v1', { sender, message: { message_id: 'om_input', chat_id: binding.chatId, chat_type: 'p2p',
    create_time: String(cutover + 1), message_type: 'text', content: JSON.stringify({ text: '  原始文字\n保留换行  ' }), ...fields } }, appId)
}

const confirmation: StudioPending = { id: 'pending-one', conversationId: 'project-one', taskId: 'task-one', taskDisplayCode: 'T-20261210-01', title: '继续检查？',
  detail: '只检查修改过的文档。', requester: 'Leader', kind: 'confirmation', mobile: 'card', state: 'pending',
  acceptsText: false, options: ['继续检查', '停止检查'], createdAt: cutover + 1 }

const active: { stop: AbortController; done: Promise<void> }[] = []
function track(start: (signal: AbortSignal) => Promise<void>) {
  const stop = new AbortController()
  const done = start(stop.signal)
  active.push({ stop, done })
  return { stop, done }
}

const disposals: (() => void)[] = []
function database() {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'studio-feishu-runtime-'))
  disposals.push(() => { if (realpathSync(dir) === dir) rmSync(dir, { recursive: true, force: true }) })
  return join(dir, 'studio.sqlite')
}

/** 使用真正的宿主恢复、出箱和入站归属，只替换模型执行和 SDK 的网络边界。 */
function host(file = database()) {
  const domain = new ManagedWorkerStore(file), store = domain.studio
  disposals.push(() => domain.close())
  const stopping = new AbortController(), warn = vi.fn<(message: string) => void>()
  const ctx = { on: () => () => {}, logger: { warn } } as unknown as Context
  const service = new StudioService(ctx, domain, '.', { assistant: null, leader: null }, () => true, stopping.signal,
    () => adapter.state, () => adapter.wake())
  vi.spyOn(service.sessions, 'enqueue').mockImplementation(() => {})
  const adapter: StudioFeishuConversation = new StudioFeishuConversation(newSdk(), binding, service.feishu, () => true, warn)
  store.activateFeishu(scope, cutover)
  const run = track(signal => adapter.run(AbortSignal.any([signal, stopping.signal])))
  const part = vi.spyOn(store, 'recordFeishuDeliveryPart'), finish = vi.spyOn(store, 'finishFeishu')
  return { store, adapter, service, warn, finish, part, file, ...run,
    close: async () => { stopping.abort(); await run.done; domain.close() },
    send: (requestId: string, text: string) => service.operations.send({ requestId, text, conversationId: ASSISTANT_CONVERSATION }, stopping.signal),
    activeRows: () => store.listActiveFeishuReactions(store.feishuBindingGeneration(scope)!),
    pendingRows: () => store.listPendingDeleteFeishuReactions(store.feishuBindingGeneration(scope)!),
  }
}

function harness(queue: StudioFeishuDelivery[] = [], ready = () => true) {
  // 纯传输用例用手工出箱，不需要真实消息或表情账本；分片/表情的持久化用例改用上面的 host。
  const ledger: NonNullable<ReturnType<StudioFeishuPort['ledger']>> = {
    feishuBindingGeneration: () => 1, findMessageByFeishuRemoteId: vi.fn(), message: vi.fn(), recordFeishuDeliveryPart: vi.fn(() => true),
    listActiveFeishuReactions: () => [], listPendingDeleteFeishuReactions: () => [], upsertFeishuReaction: vi.fn(),
    markFeishuReactionPendingDelete: vi.fn(), recordFeishuReactionAttempt: vi.fn(), removeFeishuReaction: vi.fn(),
  }
  const port = {
    ledger: () => ledger,
    activate: vi.fn<StudioFeishuPort['activate']>().mockReturnValue(cutover),
    receive: vi.fn<StudioFeishuPort['receive']>().mockResolvedValue(undefined),
    answer: vi.fn<StudioFeishuPort['answer']>().mockReturnValue(false),
    onChange: vi.fn<StudioFeishuPort['onChange']>(() => () => {}), processing: vi.fn<StudioFeishuPort['processing']>().mockReturnValue(false), reactionPermission: vi.fn(),
    next: vi.fn<StudioFeishuPort['next']>(() => queue.shift()), finish: vi.fn<StudioFeishuPort['finish']>().mockReturnValue(true),
  }
  const warn = vi.fn<(message: string) => void>()
  const adapter = new StudioFeishuConversation(newSdk(), binding, port, ready, warn)
  const run = track(signal => adapter.run(signal))
  return { ...run, adapter, port, warn }
}

async function socket(count = 1) {
  await vi.waitFor(() => expect(network.socket.mock.calls.length).toBeGreaterThanOrEqual(count), { timeout: 3_000 })
  return network.socket.mock.lastCall![0]
}

function installHttp(im: (request: HttpRequest) => unknown, bot = binding.botOpenId) {
  network.request.mockImplementation(request => {
    switch (path(request)) {
      case '/open-apis/auth/v3/tenant_access_token/internal': return { code: 0, tenant_access_token: 'mock-token', expire: 7200 }
      case '/open-apis/bot/v3/info': return { code: 0, bot: { open_id: bot } }
      default: return im(request)
    }
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  installHttp(() => receipt('om_default'))
})
afterEach(async () => {
  const running = active.splice(0)
  for (const { stop } of running) stop.abort()
  await Promise.allSettled(running.map(({ done }) => done))
  for (const dispose of disposals.splice(0).reverse()) dispose()
})

const invoke = ({ dispatcher }: MockSocket, wire: unknown) => dispatcher.invoke(wire, { needCheck: false }) as Promise<unknown>

describe('Studio Feishu official SDK channel', () => {
  it.each(['inbound', 'gui'] as const)('adds a processing reaction on the %s coordinate and removes it only after settlement', async channel => {
    const remote = channel === 'gui' ? 'om_gui' : 'om_input', endpoint = `/open-apis/im/v1/messages/${remote}/reactions`
    const pending = Promise.withResolvers<object>()
    installHttp(request => path(request) === endpoint ? pending.promise : receipt('om_gui'))
    const f = host(), ws = await socket(); ws.open()
    try {
      if (channel === 'inbound') await invoke(ws, message())
      else await f.send('gui', 'From GUI')
      await vi.waitFor(() => expect(writes().map(path)).toContain(endpoint))
      expect(body(writes().find(request => path(request) === endpoint)!)).toEqual({ reaction_type: { emoji_type: FEISHU_PROCESSING_EMOJI } })
      const id = f.store.findMessageByFeishuRemoteId(remote)!.id
      if (channel === 'inbound') f.store.finishMessage(id, 'completed')
      pending.resolve({ code: 0, data: { reaction_id: 'exact' } })
      if (channel === 'gui') {
        await vi.waitFor(() => expect(f.activeRows()).toMatchObject([{ studioMessageId: id, remoteMessageId: remote, reactionId: 'exact' }]))
        f.store.finishMessage(id, 'failed')
      }
      await vi.waitFor(() => expect(writes().filter(req => req.method === 'delete').map(path)).toEqual([`${endpoint}/exact`]))
      expect(f.activeRows()).toEqual([]); expect(f.pendingRows()).toEqual([])
      await invoke(ws, message({ message_id: 'om_quick', content: JSON.stringify({ text: '还有什么待我处理？' }) }))
      expect(writes().filter(req => path(req).includes('/om_quick/reactions'))).toEqual([])
    } finally { pending.resolve({ code: 0, data: { reaction_id: 'exact' } }) }
  })

  it.each(['queued', 'running'])('keeps a %s reaction across a disconnect, including a late add receipt', async status => {
    const f = host(), pending = Promise.withResolvers<object>(), added = { code: 0, data: { reaction_id: 'late' } }
    installHttp(req => req.method === 'delete' ? { code: 0 } : pending.promise)
    const ws = await socket(); ws.open(); await invoke(ws, message())
    const id = f.store.feishuInput(scope, 'om_input')!.id
    try {
      await vi.waitFor(() => expect(writes()).toHaveLength(1))
      if (status === 'running') {
        f.store.startMessage(id, 'fixture-session'); pending.resolve(added)
        await vi.waitFor(() => expect(f.activeRows()).toHaveLength(1))
      }
      ws.disconnect()
      const reconnected = await socket(2); reconnected.open(); pending.resolve(added)
      await vi.waitFor(() => expect(f.activeRows()).toMatchObject([{ studioMessageId: id, reactionId: 'late', state: 'active' }]))
      await invoke(reconnected, message()); expect(writes()).toHaveLength(1)
      f.store.finishMessage(id, 'completed')
      await vi.waitFor(() => expect(writes().map(path)).toEqual(['/open-apis/im/v1/messages/om_input/reactions', '/open-apis/im/v1/messages/om_input/reactions/late']))
    } finally { pending.resolve(added) }
  })

  it.each(['add', 'delete'] as const)('keeps %s permission degradation across WS reconnects but resets on settings reload', async denied => {
    const f = host(), permission = vi.spyOn(f.service.feishu, 'reactionPermission')
    installHttp(req => !path(req).includes('/reactions') ? receipt('om_delivered') : req.method === 'delete' || denied === 'add'
      ? { code: 99991672, msg: 'Permission denied' } : { code: 0, data: { reaction_id: 'exact' } })
    const ws = await socket(); ws.open(); await invoke(ws, message())
    if (denied === 'delete') {
      await vi.waitFor(() => expect(f.activeRows()).toHaveLength(1))
      f.store.finishMessage(f.activeRows()[0]!.studioMessageId, 'completed')
    }
    await vi.waitFor(() => expect(permission).toHaveBeenCalledWith(true))
    ws.disconnect(); const reconnected = await socket(2); reconnected.open()
    await invoke(reconnected, message({ message_id: 'om_second' })); expect(f.store.feishuInput(scope, 'om_second')).toBeDefined()
    await f.send('gui', 'Still delivered')
    await vi.waitFor(() => expect(f.finish).toHaveBeenCalledWith(expect.anything(), 'om_delivered'))
    expect(writes().filter(req => path(req).includes('/reactions'))).toHaveLength(denied === 'add' ? 1 : 2)
    expect(permission.mock.calls).toEqual([[false], [true]])
    expect(f.warn.mock.calls.filter(([msg]) => msg.includes('missing reaction permission'))).toHaveLength(1)
    expect(f.pendingRows()).toHaveLength(denied === 'delete' ? 1 : 0)
    await f.close()
    let serial = 0
    installHttp(req => req.method === 'delete' ? { code: 0 } : path(req).endsWith('/reactions')
      ? { code: 0, data: { reaction_id: 'restored' } } : receipt(`om_recovery${serial++}`))
    const restored = host(f.file), fresh = await socket(3); fresh.open()
    await invoke(fresh, message({ message_id: 'om_new' }))
    await vi.waitFor(() => expect(restored.activeRows()).toMatchObject([{ remoteMessageId: 'om_new', reactionId: 'restored' }]))
    expect(restored.pendingRows()).toEqual([])
  })

  it('recovers a persisted OnIt after the host interrupts its turn on startup', async () => {
    const f = host(), removed = Promise.withResolvers<object>()
    installHttp(req => req.method === 'delete' ? removed.promise : path(req).endsWith('/reactions')
      ? { code: 0, data: { reaction_id: 'survives' } } : receipt('om_notice'))
    const ws = await socket(); ws.open(); await invoke(ws, message())
    await vi.waitFor(() => expect(f.activeRows()).toHaveLength(1))
    const row = f.activeRows()[0]!
    expect(row).toMatchObject({ bindingGeneration: 1, remoteMessageId: 'om_input', reactionId: 'survives', emoji: 'OnIt', attempts: 0 })
    f.store.startMessage(row.studioMessageId, 'before-restart'); await f.close()
    expect(writes().filter(req => req.method === 'delete')).toEqual([])
    const restored = host(f.file)
    expect(restored.activeRows()).toEqual([row]); expect(restored.store.feishuInput(scope, 'om_input')!.status).toBe('interrupted')
    try {
      ;(await socket(2)).open()
      await vi.waitFor(() => expect(writes().filter(req => req.method === 'delete').map(path)).toEqual(['/open-apis/im/v1/messages/om_input/reactions/survives']))
      expect(restored.pendingRows()).toMatchObject([{ reactionId: 'survives', state: 'pending_delete' }])
    } finally { removed.resolve({ code: 0 }) }
    await vi.waitFor(() => expect(restored.pendingRows()).toEqual([]))
  })

  it('retains the exact coordinate after timeout and continues delivering while its retry is in flight', async () => {
    const f = host(), retry = Promise.withResolvers<object>(); let deletes = 0
    installHttp(req => {
      if (req.method === 'delete') { if (++deletes === 1) throw new Error('Request timed out'); return retry.promise }
      return path(req).endsWith('/reactions') ? { code: 0, data: { reaction_id: 'exact' } } : receipt('om_other')
    })
    const ws = await socket(); ws.open(); await invoke(ws, message())
    await vi.waitFor(() => expect(f.activeRows()).toHaveLength(1))
    const id = f.activeRows()[0]!.studioMessageId
    f.store.finishMessage(id, 'failed')
    try {
      await vi.waitFor(() => expect(deletes).toBe(2))
      expect(f.pendingRows()).toMatchObject([{ studioMessageId: id, reactionId: 'exact', attempts: 1 }])
      await f.send('other', 'Continue while REST is pending')
      await vi.waitFor(() => expect(f.finish).toHaveBeenCalledWith(expect.anything(), 'om_other'))
    } finally { retry.resolve({ code: 0 }) }
    await vi.waitFor(() => expect(f.pendingRows()).toEqual([]))
    expect(writes().filter(req => req.method === 'delete').map(path)).toEqual(Array(2).fill('/open-apis/im/v1/messages/om_input/reactions/exact'))
  })

  it('stops after three inconclusive deletes, retains the coordinate, and resumes only at the next reconciliation', async () => {
    const f = host(); let deletes = 0
    installHttp(req => {
      if (req.method !== 'delete') return { code: 0, data: { reaction_id: 'keep' } }
      if (++deletes <= 3) throw { response: { status: 404, data: { code: 231011, msg: 'invalid reaction_id' } } }
      return { code: 0 }
    })
    const ws = await socket(); ws.open(); await invoke(ws, message())
    await vi.waitFor(() => expect(f.activeRows()).toHaveLength(1))
    f.store.finishMessage(f.activeRows()[0]!.studioMessageId, 'completed')
    await vi.waitFor(() => expect(f.pendingRows()).toMatchObject([{ attempts: 3, state: 'pending_delete' }]), { timeout: 3_000 })
    await invoke(ws, message({ message_id: 'om_another' }))
    await vi.waitFor(() => expect(f.activeRows()).toHaveLength(1)); expect(deletes).toBe(3)
    ws.disconnect(); (await socket(2)).open()
    await vi.waitFor(() => expect(f.pendingRows()).toEqual([])); expect(deletes).toBe(4)
  })

  it.each([230110, 231003, 231005, 'reaction not found'])('removes a pending coordinate on explicit Feishu not-found: %s', async reason => {
    const f = host()
    installHttp(req => {
      if (req.method !== 'delete') return { code: 0, data: { reaction_id: 'gone' } }
      if (typeof reason === 'number') throw { response: { status: 400, data: { code: reason } } }
      return { code: 1, msg: reason }
    })
    const ws = await socket(); ws.open(); await invoke(ws, message())
    await vi.waitFor(() => expect(f.activeRows()).toHaveLength(1))
    f.store.finishMessage(f.activeRows()[0]!.studioMessageId, 'completed')
    await vi.waitFor(() => expect(writes().filter(req => req.method === 'delete')).toHaveLength(1))
    expect(f.pendingRows()).toEqual([]); expect(f.activeRows()).toEqual([])
  })

  it.each([99991679, 230027, '403', 'scope', 'network'])('classifies reaction REST failure %s without throwing', async reason => {
    installHttp(() => {
      if (reason === '403') throw { response: { status: 403 } }
      if (reason === 'network') throw new Error('Network unavailable')
      return { code: typeof reason === 'number' ? reason : 1, msg: reason === 'scope' ? 'missing im:message.reaction:write_only' : '' }
    })
    expect(await newSdk().addReaction('om_fixture', FEISHU_PROCESSING_EMOJI, new AbortController().signal))
      .toEqual({ ok: false, permissionDenied: reason !== 'network' })
  })

  it('preserves the legacy listener and void reply while verifying new reply receipts', async () => {
    const sdk = newSdk()
    const old = { ready: vi.fn(), problem: vi.fn(), receive: vi.fn() }
    const { stop } = track(signal => sdk.listen(signal, old))
    const ws = await socket()
    expect(ws.dispatcher.handles.has('card.action.trigger')).toBe(false)
    ws.open()
    await invoke(ws, message())
    expect(old.receive).toHaveBeenCalledWith(expect.objectContaining({ app_id: binding.appId, sender: owner }))
    await expect(sdk.replyText(binding.chatId, 'om_input', 'legacy', 'legacy-key', stop.signal)).resolves.toBeUndefined()
    await expect(sdk.replyTextReceipt(binding.chatId, 'om_input', 'visible', 'new-key', stop.signal)).resolves.toBe('om_default')
    installHttp(() => receipt('om_wrong', 'oc_unrelated'))
    await expect(sdk.replyTextReceipt(binding.chatId, 'om_input', 'visible', 'wrong-chat-key', stop.signal)).rejects.toThrow('reply was not confirmed')
    expect(writes()).toHaveLength(3)
    expect(writes()[1]).toMatchObject({ method: 'post', url: 'https://open.feishu.cn/open-apis/im/v1/messages/om_input/reply',
      proxy: false, maxRedirects: 0 })
    expect(body(writes()[1]!)).toEqual({ msg_type: 'text', content: '{"text":"visible"}', reply_in_thread: true, uuid: 'new-key' })
  })

  it('admits only new owner text from the verified app and private chat, preserving native coordinates', async () => {
    const { adapter, port, stop, done } = harness()
    const ws = await socket()
    expect(adapter.state).toBe('connecting')
    await invoke(ws, message())
    expect(port.receive).not.toHaveBeenCalled()
    ws.open()
    expect(adapter.scope).toBe(scope)
    expect(adapter.state).toBe('online')
    expect(port.activate).toHaveBeenCalledWith(scope, expect.any(Number))
    for (const wire of [message({ create_time: String(cutover - 1) }), message({ create_time: String(cutover) }), message({ create_time: '1790000000' }),
      message({ chat_id: 'oc_other' }), message({ chat_type: 'group' }), message({}, owner, 'cli_other'),
      message({}, { ...owner, sender_id: { open_id: binding.botOpenId } }), message({}, { ...owner, sender_type: 'app' }),
      message({ content: 'plain not JSON' }), message({ content: '{"text":"  "}' }), message({ message_type: 'post' }),
      message({ parent_id: 'not-a-message' }), message({ content: JSON.stringify({ text: '\u0000' }) })]) await invoke(ws, wire)
    expect(port.receive).not.toHaveBeenCalled()
    await invoke(ws, message({ parent_id: 'om_card', root_id: 'om_root', thread_id: 'omt_existing' }))
    expect(port.receive).toHaveBeenCalledExactlyOnceWith({ scope, id: 'om_input', sourceTimeMs: cutover + 1,
      text: '  原始文字\n保留换行  ', parentId: 'om_card', rootId: 'om_root', threadId: 'omt_existing' }, expect.any(AbortSignal))
    expect(port.answer).not.toHaveBeenCalled() // 交给应用核对原卡片，适配器不从普通文字推断授权。
    stop.abort()
    await done
    expect(adapter.state).toBe('offline')
    await invoke(ws, message())
    expect(port.receive).toHaveBeenCalledTimes(1)
  })

  it('fails closed before opening a socket when the bot identity differs', async () => {
    installHttp(() => receipt('om_unexpected'), 'ou_anotherBot')
    const { done, adapter, port } = harness()
    await done
    expect(adapter.state).toBe('identity-mismatch')
    expect(network.socket).not.toHaveBeenCalled()
    expect(port.activate).not.toHaveBeenCalled()
    expect(port.next).not.toHaveBeenCalled()
  })

  it('reverifies after disconnect and does not reactivate an identity that has changed', async () => {
    const { adapter, port, done, warn } = harness()
    const ws = await socket()
    ws.open()
    expect(adapter.state).toBe('online')
    installHttp(() => receipt('om_unexpected'), 'ou_changedBot')
    ws.disconnect()
    await done
    expect(adapter.state).toBe('identity-mismatch')
    expect(network.request.mock.calls.map(([request]) => path(request)).filter(uri => uri === '/open-apis/bot/v3/info')).toHaveLength(2)
    expect(network.socket).toHaveBeenCalledTimes(1)
    expect(port.activate).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith('Studio Feishu long connection is unavailable')
  })

  it('mirrors GUI text as a compact grey card and replies to that receipt with safe mobile Markdown on the main timeline', async () => {
    let sequence = 0
    installHttp(() => receipt(`om_out${++sequence}`))
    const queue: StudioFeishuDelivery[] = []
    const { adapter, port } = harness(queue)
    ;(await socket()).open()
    queue.push({ id: 'gui-message', kind: 'message', channel: 'gui', text: '**来自工作室的指令**' })
    adapter.wake()
    await vi.waitFor(() => expect(port.finish).toHaveBeenCalledWith('gui-message', 'om_out1'))
    const parentId = port.finish.mock.calls[0]![1]!
    const example = '```md\n[file](file:///example)\n```', link = '[web](https://example.org/path)'
    queue.push({ id: 'assistant-message', kind: 'message', channel: 'studio', parentId, inThread: false,
      text: `**答复** [log](file:///tmp/log) [src](</project/a b>) ${link}\n${example}` },
      { id: 'card-reply', kind: 'pending', parentId: 'om_origin', pending: confirmation })
    adapter.wake()
    await vi.waitFor(() => expect(port.finish).toHaveBeenCalledTimes(3))
    const calls = writes()
    expect(calls.map(path)).toEqual(['/open-apis/im/v1/messages', '/open-apis/im/v1/messages/om_out1/reply', '/open-apis/im/v1/messages/om_origin/reply'])
    expect(calls[0]?.params).toEqual({ receive_id_type: 'open_id' })
    expect(body(calls[0]!)).toMatchObject({ receive_id: binding.ownerOpenId, msg_type: 'interactive', uuid: expect.stringMatching(/^studio-[0-9a-f]{32}-0$/) })
    expect(JSON.parse(body(calls[0]!).content)).toMatchObject({ schema: '2.0', body: { elements: [{ tag: 'column_set', background_style: 'grey-50',
      columns: [{ elements: [{ text: { tag: 'plain_text', content: '你 · 来自 Web' } }, { text: { tag: 'plain_text', content: '**来自工作室的指令**' } }] }] }] } })
    expect(body(calls[1]!)).toMatchObject({ msg_type: 'interactive', reply_in_thread: false })
    expect(JSON.parse(body(calls[1]!).content)).toEqual({ schema: '2.0', config: { update_multi: true },
      body: { elements: [{ tag: 'markdown', content: `**答复** \`log\` \`src\` ${link}\n${example}` }] } })
    expect(body(calls[2]!)).toMatchObject({ msg_type: 'interactive', reply_in_thread: true })
    expect(port.finish.mock.calls).toEqual([['gui-message', 'om_out1'], ['assistant-message', 'om_out2'], ['card-reply', 'om_out3']])
  })

  it('preserves interception, receipt and approvals when the SDK patches an attachment summary', async () => {
    installHttp(request => request.method === 'patch' ? { code: 0 } : receipt('om_delivery'))
    const audit = { auditId: 'audit', taskId: 'task', toolName: 'read', targetSummary: 'managed-worker.sqlite', requestedMode: null,
      riskLevel: 'low' as const, reason: 'protected path', authorizedByQuote: null, summary: '读取', isReview: false, reviewAttempt: 0, createdAt: 1 }
    const { port } = harness([{ id: 'delivery', kind: 'message', channel: 'studio', text: '已停止',
      guardInterceptions: [{ ...audit, decision: 'deny', source: 'hard-redline' }], guardApprovals: [{ ...audit, decision: 'approve', targetSummary: 'docs' }],
      receipt: { taskId: 'task', taskDisplayCode: 'T-20261218-01', workspacePath: '/work', permission: 'read-only', changedFiles: [], checks: [], overallCheckStatus: 'not_run' },
      outputs: [{ assetId: 'report', direction: 'output', storageMode: 'managed', originChannel: 'workspace', filename: 'report.zip', mimeType: 'application/zip',
        sizeBytes: 10, sourcePath: null, label: null, pinned: false, state: 'expired', safeInline: false }] }])
    ;(await socket()).open()
    await vi.waitFor(() => expect(port.finish).toHaveBeenCalledExactlyOnceWith('delivery', 'om_delivery'))
    expect(writes().map(request => request.method)).toEqual(['post', 'patch'])
    expect(path(writes()[1]!)).toBe('/open-apis/im/v1/messages/om_delivery')
    for (const [index, request] of writes().entries()) {
      const content = body(request).content
      expect(Buffer.byteLength(content)).toBeLessThanOrEqual(28_000)
      expect(JSON.parse(content)).toMatchObject({ header: { template: 'red' }, body: { elements: [
        { tag: 'markdown' }, { header: { title: { content: '查看技术详情' } } }, { tag: 'hr' }, { content: '已停止' },
        ...(index ? [{ text: { content: expect.stringContaining('report.zip') } }] : []),
        { header: { title: { content: '执行收据 · 只读 · 未改文件' } } }, { header: { title: { content: 'Guard 已自动放行 1 项操作' } } },
      ] } })
    }
  })

  it.each(['studio', 'gui'] as const)('splits %s cards on paragraph, line and code point boundaries and binds only the first receipt', async channel => {
    let sequence = 0
    installHttp(() => receipt(`om_part${++sequence}`))
    const paragraph = '字'.repeat(8_000) + '\n\n', long = '🧪"\\'.repeat(4_000), text = paragraph + 'second line\n' + long
    const { port } = harness([{ id: 'long', kind: 'message', channel, parentId: 'om_thread', text }])
    ;(await socket()).open()
    await vi.waitFor(() => expect(port.finish).toHaveBeenCalledExactlyOnceWith('long', 'om_part1'))
    const key = body(writes()[0]!).uuid!.slice(0, -2)
    const parts = writes().map((request, index) => {
      expect(path(request)).toBe('/open-apis/im/v1/messages/om_thread/reply')
      const data = body(request)
      expect(data).toMatchObject({ reply_in_thread: true, msg_type: 'interactive', uuid: `${key}-${index}` })
      expect(Buffer.byteLength(data.content)).toBeLessThanOrEqual(28_000)
      const [element] = JSON.parse(data.content).body.elements
      const part: string = channel === 'gui' ? element.columns[0].elements[1].text.content : element.content
      expect(part.isWellFormed()).toBe(true)
      return part
    })
    expect(parts.length).toBeGreaterThan(2)
    expect(parts[0]?.startsWith(paragraph)).toBe(true)
    expect(parts[0]?.endsWith('\n')).toBe(true)
    expect(parts.join('')).toBe(text)
  })

  it.each(['complete', 'partial'])('persists each acknowledged part before the next send, preserving the primary anchor on %s delivery', async outcome => {
    const f = host(), second = Promise.withResolvers<object>(); let parts = 0
    installHttp(req => {
      if (req.method === 'delete') return { code: 0 }
      if (path(req).endsWith('/reactions')) return { code: 0, data: { reaction_id: 'on-first' } }
      if (path(req).endsWith('/reply')) return receipt('om_followup')
      return ++parts === 1 ? receipt('om_part0') : second.promise
    })
    const ws = await socket(); ws.open(); const input = await f.send('long', '字'.repeat(10_000))
    try {
      await vi.waitFor(() => expect(parts).toBe(2))
      expect(f.store.findMessageByFeishuRemoteId('om_part0')?.id).toBe(input.id)
      expect(f.part.mock.calls).toEqual([[expect.any(String), 0, 'om_part0']])
      expect(f.finish).not.toHaveBeenCalled()
    } finally { second.resolve(outcome === 'complete' ? receipt('om_part1') : { code: 123 }) }
    const outboxId = f.part.mock.calls[0]![0]
    await vi.waitFor(() => expect(f.finish.mock.calls).toEqual([[outboxId, outcome === 'complete' ? 'om_part0' : undefined]]))
    expect(f.activeRows()).toMatchObject([{ remoteMessageId: 'om_part0', studioMessageId: input.id }])
    if (outcome === 'complete') {
      expect(f.part.mock.calls).toEqual([[outboxId, 0, 'om_part0'], [outboxId, 1, 'om_part1']])
      expect(f.store.findMessageByFeishuRemoteId('om_part1')?.id).toBe(input.id)
      await invoke(ws, message({ parent_id: 'om_part1', root_id: 'om_part1' }))
      expect(f.store.feishuInput(scope, 'om_input')).toMatchObject({ topicId: input.id, replyTo: input.id })
    } else {
      expect(f.store.findMessageByFeishuRemoteId('om_part1')).toBeUndefined()
      expect(f.store.nextFeishu(scope)).toBeUndefined()
    }
    f.store.addReply(input.id, 'Reply on the primary coordinate'); f.adapter.wake()
    await vi.waitFor(() => expect(writes().map(path)).toContain('/open-apis/im/v1/messages/om_part0/reply'))
    expect(parts).toBe(2)
  })

  it('keeps long fenced examples literal on every card and leaves partial sends unconfirmed', async () => {
    const sample = '[example](file:///not-a-link)\n'.repeat(1_500)
    installHttp(request => body(request).uuid?.endsWith('-0') ? receipt('om_first') : { code: 123 })
    const { port } = harness([{ id: 'code', kind: 'message', channel: 'studio', text: `\`\`\`md\n${sample}\`\`\`` }])
    ;(await socket()).open()
    await vi.waitFor(() => expect(port.finish).toHaveBeenCalledExactlyOnceWith('code'))
    const parts = writes().map(request => JSON.parse(body(request).content).body.elements[0].content as string)
    expect(parts).toHaveLength(2)
    for (const part of parts) expect(part).toMatch(/^```md\n(?:\[example\]\(file:\/\/\/not-a-link\)\n)+```$/)
  })

  it('answers a V2 button immediately but updates only the exact saved card via the delivery queue', async () => {
    const patch = Promise.withResolvers<{ code: number }>()
    installHttp(request => request.method === 'patch' ? patch.promise : receipt('om_card'))
    const queue: StudioFeishuDelivery[] = [{ id: 'card', kind: 'pending', pending: confirmation }]
    const { port } = harness(queue)
    const ws = await socket()
    ws.open()
    try {
      await vi.waitFor(() => expect(port.finish).toHaveBeenCalledWith('card', 'om_card'))
      const initial = JSON.parse(body(writes()[0]!).content)
      expect(initial).toMatchObject({ schema: '2.0', config: { update_multi: true, enable_forward: false } })
      expect(JSON.stringify(initial)).toContain('T-20261210-01')
      expect(JSON.stringify(initial)).not.toContain('task-one')
      expect(JSON.stringify(initial)).toContain('Leader')
      expect(JSON.stringify(initial)).toContain('只检查修改过的文档')
      const value = initial.body.elements.find((entry: { tag: string }) => entry.tag === 'button').behaviors[0].value
      expect(value).toEqual({ studio: 'pending-answer', appId: binding.appId, pendingId: confirmation.id, value: confirmation.options[0] })
      const good = { operator: { open_id: binding.ownerOpenId }, context: { open_chat_id: binding.chatId, open_message_id: 'om_card' },
        action: { tag: 'button', value } }
      const trigger = (event = good, appId = binding.appId) => invoke(ws, envelope('card.action.trigger', event, appId))
      await expect(trigger(good, 'cli_unrelated')).resolves.toBeUndefined()
      await expect(trigger({ ...good, operator: { open_id: 'ou_unrelated' } })).resolves.toBeUndefined()
      await expect(trigger({ ...good, context: { ...good.context, open_chat_id: 'oc_other' } })).resolves.toBeUndefined()
      await expect(trigger({ ...good, action: { tag: 'button', value: { ...value, appId: 'cli_unrelated' } } })).resolves.toBeUndefined()
      await expect(invoke(ws, envelope('card.action.trigger', { ...good, context: undefined, ...good.context }))).resolves.toBeUndefined()
      expect(port.answer).not.toHaveBeenCalled()
      await expect(trigger({ ...good, context: { ...good.context, open_message_id: 'om_unbound' } })).resolves.toMatchObject({ toast: { type: 'warning' } })
      port.answer.mockImplementationOnce(() => {
        queue.push({ id: 'settled-card', kind: 'pending-update', cardMessageId: 'om_card',
          pending: { ...confirmation, state: 'resolved', answer: value.value, answeredBy: 'feishu' } })
        return true
      })
      await expect(trigger()).resolves.toMatchObject({ toast: { type: 'success' } })
      expect(port.answer).toHaveBeenLastCalledWith({ scope, messageId: 'om_card', pendingId: confirmation.id, value: value.value })
      await expect(trigger()).resolves.toMatchObject({ toast: { type: 'warning' } })
      await vi.waitFor(() => expect(writes()).toHaveLength(2))
      expect(port.finish).not.toHaveBeenCalledWith('settled-card', expect.anything())
      const update = writes()[1]!
      expect(update.method).toBe('patch')
      expect(path(update)).toBe('/open-apis/im/v1/messages/om_card')
      expectPendingStatus(body(update).content, 'green', '已批准', 'done_outlined', '已批准 · 来自 飞书\n已记录批准，动作结果另行回报。')
      expect(body(update).content).not.toContain('"tag":"button"')
      patch.resolve({ code: 0 })
      await vi.waitFor(() => expect(port.finish).toHaveBeenCalledWith('settled-card', 'om_card'))
    } finally { patch.resolve({ code: 0 }) }
  })

  const guard = { id: `${GUARD_PENDING_PREFIX}task-one`, options: [...GUARD_PENDING_CHOICES] }
  it.each([
    { pending: { answer: '停止检查' }, subtitle: '已拒绝', note: '已记录拒绝。' },
    { pending: { answer: '取消' }, subtitle: '已取消', note: '已记录拒绝。' },
    { pending: { options: [...SELF_UPDATE_CHOICES], answer: '取消更新' }, subtitle: '已取消', note: '已记录拒绝。' },
    { pending: { options: [...SELF_UPDATE_CHOICES], answer: '拒绝' }, subtitle: '已取消', note: '已记录拒绝。' },
    { pending: { ...guard, answer: GUARD_PENDING_CHOICES[0] }, subtitle: '已取消任务', note: '答复：取消任务' },
    { pending: { ...guard, answer: GUARD_PENDING_CHOICES[1] }, subtitle: '已解除等待', note: '答复：仅解除等待（不重放被拒动作）' },
    { pending: guard, subtitle: '已处理', note: '' },
  ])('updates the original card to grey / $subtitle for $pending without implying approval', async ({ pending, subtitle, note }) => {
    const { port } = harness([{ id: 'settled', kind: 'pending-update', cardMessageId: 'om_card',
      pending: { ...confirmation, state: 'resolved', answeredBy: 'feishu', ...pending } }])
    ;(await socket()).open()
    await vi.waitFor(() => expect(port.finish).toHaveBeenCalledExactlyOnceWith('settled', 'om_card'))
    const content = body(writes()[0]!).content
    expectPendingStatus(content, 'grey', subtitle, 'close_outlined', `${subtitle} · 来自 飞书${note ? `\n${note}` : ''}`)
    expect(content).not.toContain('已记录批准')
  })

  it('marks an answered question as a reply, not an approval', async () => {
    const { port } = harness([{ id: 'answered', kind: 'pending-update', cardMessageId: 'om_question',
      pending: { ...confirmation, kind: 'question', state: 'resolved', answer: '只检查文档', answeredBy: 'gui' } }])
    ;(await socket()).open()
    await vi.waitFor(() => expect(port.finish).toHaveBeenCalledExactlyOnceWith('answered', 'om_question'))
    expectPendingStatus(body(writes()[0]!).content, 'green', '已答复', 'done_outlined', '已答复 · 来自 GUI\n答复：只检查文档')
  })

  it('preserves literal authorization text and falls back to the entire scope when a confirmation exceeds the card budget', async () => {
    const literal = '<at id=all>**scope** [local](/private)', detail = `${literal}\n`.repeat(1_100)
    const { port } = harness([{ id: 'literal', kind: 'pending', pending: { ...confirmation, detail: literal } },
      { id: 'oversized', kind: 'pending', pending: { ...confirmation, detail } },
      { id: 'oversized-guard', kind: 'pending-update', cardMessageId: 'om_guard', pending: {
        ...confirmation, ...guard, detail, state: 'resolved', answer: GUARD_PENDING_CHOICES[0] } }])
    ;(await socket()).open()
    await vi.waitFor(() => expect(port.finish).toHaveBeenCalledTimes(3))
    const [card, full, settled] = writes().map(body)
    expect(JSON.parse(card!.content).body.elements).toContainEqual({ tag: 'div', text: { tag: 'plain_text', content: literal } })
    expect(card!.content).not.toContain('"tag":"markdown"')
    expect(full!.msg_type).toBe('text')
    expect(JSON.parse(full!.content).text).toContain(detail)
    expect(settled!.msg_type).toBe('text')
    expect(JSON.parse(settled!.content).text).toBe(`已取消任务 · Leader\n继续检查？（${guard.id}）\n任务：T-20261210-01\n\n答复：取消任务`)
  })

  it('has no choice buttons for expired, unsupported, or exact-card text questions', async () => {
    const { port } = harness([
      { id: 'unsupported', kind: 'pending', pending: { ...confirmation, mobile: 'unsupported' } },
      { id: 'expired', kind: 'pending', pending: { ...confirmation, state: 'expired' } },
      { id: 'question', kind: 'pending', pending: { ...confirmation, kind: 'question', mobile: 'topic', acceptsText: true } },
      { id: 'blocked', kind: 'pending', pending: { ...confirmation, kind: 'blocked', mobile: 'unsupported' } },
    ])
    ;(await socket()).open()
    await vi.waitFor(() => expect(port.finish).toHaveBeenCalledTimes(4))
    const cards = writes().map(request => body(request).content)
    expectPendingStatus(cards[0]!, 'blue', '待你确认', 'info_outlined', '可直接回复这条消息说「批准」或「拒绝」，或在私聊用文字明确说明事项和决定。')
    expectPendingStatus(cards[1]!, 'grey', '已失效', 'time_outlined', '此事项已失效，不能再处理。')
    expectPendingStatus(cards[2]!, 'blue', '待你处理', 'info_outlined', '请在话题里直接回复这张卡片，Studio 才能将文字登记到此问题。')
    expectPendingStatus(cards[3]!, 'blue', '仍待确认', 'info_outlined', '仍待确认：需要按该任务原有的控制流程处理。')
    expect(cards.every(card => !card.includes('"tag":"button"'))).toBe(true)
  })

  it('bounds and drains input handlers; uncertain writes are neither resent nor flattened', async () => {
    installHttp(request => {
      if (request.method === 'patch') return { code: 123, msg: 'raw vendor diagnostics' }
      throw new Error('raw vendor diagnostics')
    })
    const input = Promise.withResolvers<void>()
    const { adapter, port, stop, done, warn } = harness([
      { id: 'uncertain-reply', kind: 'message', channel: 'studio', parentId: 'om_exact', text: 'Reply' },
      { id: 'uncertain-update', kind: 'pending-update', cardMessageId: 'om_card', pending: { ...confirmation, state: 'expired' } },
    ])
    port.receive.mockReturnValue(input.promise)
    const ws = await socket()
    ws.open()
    try {
      await vi.waitFor(() => expect(port.next.mock.calls.length).toBeGreaterThanOrEqual(3))
      expect(port.finish.mock.calls).toEqual([['uncertain-reply'], ['uncertain-update']])
      const calls = port.next.mock.calls.length
      adapter.wake()
      await vi.waitFor(() => expect(port.next.mock.calls.length).toBeGreaterThan(calls))
      expect(writes().map(path)).toEqual(['/open-apis/im/v1/messages/om_exact/reply', '/open-apis/im/v1/messages/om_card'])
      expect(JSON.stringify(warn.mock.calls)).not.toContain('raw vendor diagnostics')
      for (let i = 0; i < 16; i++) await invoke(ws, message({ message_id: `om_input_${i}` }))
      await expect(invoke(ws, message({ message_id: 'om_overflow' }))).rejects.toThrow('event was not handled')
      expect(port.receive).toHaveBeenCalledTimes(16)
      let drained = false
      void done.then(() => { drained = true })
      stop.abort()
      await vi.waitFor(() => expect(adapter.state).toBe('offline'))
      expect(drained).toBe(false)
      expect(port.receive.mock.lastCall?.[1].aborted).toBe(true)
      input.resolve()
      await done
      expect(drained).toBe(true)
    } finally { input.resolve() }
  })
})

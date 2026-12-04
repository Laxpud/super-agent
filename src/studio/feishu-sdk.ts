import { AsyncLocalStorage } from 'node:async_hooks'
import { Agent } from 'node:https'
import { setTimeout as delay } from 'node:timers/promises'
import { StudioError } from './pending.ts'
import { AppType, Client, DefaultCache, Domain, EventDispatcher, LoggerLevel, WSClient, defaultHttpInstance, type HttpInstance } from '@larksuiteoapi/node-sdk'

const REQUEST_TIMEOUT_MS = 15_000
const CONNECTION_CHECK_MS = 250
const chatIdPattern = /^oc_[a-zA-Z0-9]+$/
const messageIdPattern = /^om_[a-zA-Z0-9_-]+$/
const openIdPattern = /^ou_[a-zA-Z0-9]+$/
const noLog = () => {}
const quiet = { logger: { error: noLog, warn: noLog, info: noLog, debug: noLog, trace: noLog }, loggerLevel: LoggerLevel.fatal }

/** Keep credentials out of inherited proxies and redirects without changing the SDK's shared HTTP defaults. */
function directHttp(agent: Agent, signal: () => AbortSignal | undefined): HttpInstance {
  const http = defaultHttpInstance.create({ proxy: false, httpsAgent: agent, maxRedirects: 0 })
  http.interceptors.request.use(config => {
    config.signal = signal() ?? AbortSignal.abort()
    return config
  }, undefined, { synchronous: true })
  // Match the SDK's default response body, which Axios's instance type does not infer from an interceptor.
  http.interceptors.response.use(response => response.data)
  return http as unknown as HttpInstance
}

/** The SDK only stores the socket after it opens; an owned agent also lets us close a pending handshake. */
class ConnectionAgent extends Agent {
  readonly #signal: AbortSignal

  constructor(signal: AbortSignal) {
    super()
    this.#signal = signal
  }

  override createConnection(...args: Parameters<Agent['createConnection']>) {
    // Abort may land after endpoint discovery but before the SDK starts the handshake.
    if (this.#signal.aborted) throw new Error('Studio Feishu connection was cancelled')
    return super.createConnection(...args)
  }
}

/** Count a successful receipt only when Feishu returns a message ID for the configured chat. */
function messageReceipt(result: { code?: number; data?: { chat_id?: string; message_id?: string } }, chatId: string): string | undefined {
  const id = result?.data?.message_id
  if (result?.code === 0 && result.data?.chat_id === chatId && typeof id === 'string' && messageIdPattern.test(id)) return id
}

type ReactionFailure = { ok: false; permissionDenied: boolean }
const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' ? value as Record<string, unknown> : {}

/** SDK 的业务错误可能直接返回，也可能藏在 Axios 的 response.data 中。只暴露权限分类，不转发远端诊断。 */
function reactionFailure(error: unknown): ReactionFailure {
  const value = object(error), response = object(value.response), body = object(response.data)
  const permissionDenied = [value.status, response.status].includes(403) || [value, body].some(row =>
    [99991672, 99991679, 230027].includes(Number(row.code)) || [row.msg, row.message].some(text => typeof text === 'string' && /im:message\.reactions?\b/u.test(text)))
  return { ok: false, permissionDenied }
}

/** 只把删除接口明确报告的目标消失视为成功；通用 404、无权访问或坐标无效都不足以丢弃本地记录。 */
function deletionFailure(error: unknown) {
  const failure = reactionFailure(error)
  const value = object(error), body = object(object(value.response).data ?? value)
  const notFound = !failure.permissionDenied && ([230110, 231003, 231005].includes(Number(body.code))
    || (typeof body.msg === 'string' && /^(?:the )?(?:reaction|message) (?:is not found|not found|does not exist|has been deleted)\.?$/iu.test(body.msg)))
  return { ...failure, notFound }
}

export interface StudioFeishuCardResponse {
  toast: { type: 'success' | 'warning'; content: string }
}

export interface StudioFeishuCallbacks {
  ready(): void
  problem(): void
  receive(value: unknown): void
  /** 同步返回长连接应答；后续通过普通消息 API 更新卡片。 */
  card?(value: unknown): StudioFeishuCardResponse | undefined
}

/** Transport for one Studio self-built application; the caller authorizes and normalizes received events. */
export class StudioFeishuSdk {
  readonly #restSignal = new AsyncLocalStorage<AbortSignal>()
  readonly #client: Client
  readonly #credentials: { appId: string; appSecret: string }

  constructor(appId: string, appSecret: string) {
    if (!/^cli_[0-9a-fA-F]{16}$/.test(appId) || !appSecret) throw new Error('Studio Feishu application credentials are invalid')
    this.#credentials = { appId, appSecret }
    this.#client = new Client({ ...this.#credentials, ...quiet, appType: AppType.SelfBuild, domain: Domain.Feishu,
      cache: new DefaultCache(), httpInstance: directHttp(new Agent(), () => this.#restSignal.getStore()) })
  }

  /** Apply one deadline and cancellation signal to token acquisition as well as the SDK operation itself. */
  private async rest<T>(signal: AbortSignal, failure: string, request: () => Promise<T>): Promise<T> {
    if (signal.aborted) throw new Error(failure)
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
    try {
      const value = await this.#restSignal.run(deadline, request)
      if (!deadline.aborted) return value
    } catch { /* SDK errors can contain URLs, credentials or response bodies. */ }
    throw new Error(failure)
  }

  /** Read the bot's open ID from a successful bot info response. */
  async botOpenId(signal: AbortSignal): Promise<string> {
    const failure = 'Studio Feishu bot identity was not confirmed'
    const result = await this.rest(signal, failure, () => this.#client.request<{ code?: number; bot?: { open_id?: string } }>({
      method: 'GET', url: '/open-apis/bot/v3/info',
    }))
    const id = result?.bot?.open_id
    if (result?.code !== 0 || typeof id !== 'string' || !openIdPattern.test(id)) throw new Error(failure)
    return id
  }

  /** 只读查询指定消息 ID；调用方按已验证的私聊、所有者和绑定分界继续核验。 */
  async getMessage(messageId: string, signal: AbortSignal) {
    if (!messageIdPattern.test(messageId)) throw new StudioError('INVALID_INPUT', 'Expected an exact Feishu message ID.')
    const messages = this.#client.im?.v1?.message
    if (typeof messages?.get !== 'function') throw new StudioError('FEISHU_LOOKUP_UNAVAILABLE', 'This Feishu SDK cannot look up an exact message.', 503)
    const failure = 'Feishu did not confirm the exact message. Check the ID and the application message-read scope.'
    try {
      const result = await this.rest(signal, failure, () => messages.get({ path: { message_id: messageId }, params: { user_id_type: 'open_id' } }))
      const items = result?.data?.items
      if (result?.code === 0 && items?.length === 1 && items[0]?.message_id === messageId) return items[0]
    } catch { signal.throwIfAborted() }
    throw new StudioError('FEISHU_MESSAGE_UNVERIFIED', failure, 422)
  }

  /** Own one connection attempt. Report handshake success, then let the caller reverify before retrying a disconnect. */
  async listen(signal: AbortSignal, callbacks: StudioFeishuCallbacks): Promise<void> {
    if (signal.aborted) return
    const stop = new AbortController()
    const active = AbortSignal.any([signal, stop.signal])
    const agent = new ConnectionAgent(active)
    let ws: WSClient | undefined
    let ready = false
    try {
      const dispatcher = new EventDispatcher(quiet).unregister('app_ticket').register({
        'im.message.receive_v1': data => {
          if (!ready || active.aborted) return
          try { callbacks.receive(data) } catch { throw new Error('Studio Feishu event was not handled') }
        },
      })
      // 1.76.0 将 V2 header 和 event 铺在同一个对象上，并把处理器返回值写回长连接。
      // 旧 Inbox 不传 card 回调，因此仍只订阅原有的文本事件。
      if (callbacks.card) dispatcher.register({
        'card.action.trigger': (data: unknown) => {
          if (!ready || active.aborted) return
          try { return callbacks.card?.(data) } catch { throw new Error('Studio Feishu card event was not handled') }
        },
      })
      const discovery = AbortSignal.any([active, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
      ws = new WSClient({ ...this.#credentials, ...quiet, domain: Domain.Feishu, agent,
        httpInstance: directHttp(agent, () => discovery), autoReconnect: false, handshakeTimeoutMs: REQUEST_TIMEOUT_MS,
        onReady: () => {
          if (active.aborted) return
          ready = true
          try { callbacks.ready() } catch { stop.abort() }
        },
        onError: () => stop.abort(),
      })
      await ws.start({ eventDispatcher: dispatcher })
      // In 1.76.0 start returns before the handshake; with autoReconnect off there is no disconnect hook.
      while (!active.aborted && ws.getConnectionStatus().state === (ready ? 'connected' : 'connecting')) {
        await delay(CONNECTION_CHECK_MS, undefined, { signal: active, ref: false })
      }
    } catch {
      // Timeout, abort and SDK failures all close the attempt without exposing SDK diagnostics.
    } finally {
      stop.abort()
      try { ws?.close({ force: true }) } catch { /* Still destroy the agent. */ }
      agent.destroy()
    }
    if (!signal.aborted) {
      try { callbacks.problem() } catch { throw new Error('Studio Feishu listener failed') }
    }
  }

  /** Address the configured owner directly, never a chat ID that might refer to a group; confirm the intended DM in the receipt. */
  private async send(ownerOpenId: string, chatId: string, msgType: 'text' | 'interactive', body: object, key: string,
    signal: AbortSignal): Promise<string | undefined> {
    if (!openIdPattern.test(ownerOpenId) || !chatIdPattern.test(chatId)) return
    const result = await this.rest(signal, 'Studio Feishu notice was not confirmed', () => this.#client.im.v1.message.create({
      params: { receive_id_type: 'open_id' },
      data: { receive_id: ownerOpenId, msg_type: msgType, content: JSON.stringify(body), uuid: key },
    }))
    return messageReceipt(result, chatId)
  }

  sendText(ownerOpenId: string, chatId: string, text: string, key: string, signal: AbortSignal): Promise<string | undefined> {
    return this.send(ownerOpenId, chatId, 'text', { text }, key, signal)
  }

  /** 直接以机器人身份向配置的所有者发送卡片，返回指定私聊的消息 ID。 */
  sendCard(ownerOpenId: string, chatId: string, card: object, key: string, signal: AbortSignal): Promise<string | undefined> {
    return this.send(ownerOpenId, chatId, 'interactive', card, key, signal)
  }

  /** 只回复已经归属到当前私聊的消息；由飞书在该消息的话题中投递并返回回执。 */
  private async reply(chatId: string, messageId: string, msgType: 'text' | 'interactive', body: object, key: string,
    signal: AbortSignal, inThread = true): Promise<string> {
    const failure = 'Studio Feishu reply was not confirmed'
    if (!chatIdPattern.test(chatId) || !messageIdPattern.test(messageId)) throw new Error(failure)
    const result = await this.rest(signal, failure, () => this.#client.im.v1.message.reply({
      path: { message_id: messageId },
      data: { msg_type: msgType, content: JSON.stringify(body), reply_in_thread: inThread, uuid: key },
    }))
    const receipt = messageReceipt(result, chatId)
    if (!receipt) throw new Error(failure)
    return receipt
  }

  /** 保留旧 Inbox 的纯文本回复契约；它只关心投递确认，不保存消息 ID。 */
  async replyText(chatId: string, messageId: string, text: string, key: string, signal: AbortSignal): Promise<void> {
    await this.replyTextReceipt(chatId, messageId, text, key, signal)
  }

  /** 返回原生话题回复的远端消息 ID，供 Studio 将两端的消息位置绑定起来。 */
  replyTextReceipt(chatId: string, messageId: string, text: string, key: string, signal: AbortSignal, inThread = true): Promise<string> {
    return this.reply(chatId, messageId, 'text', { text }, key, signal, inThread)
  }

  /** 回复指定私聊消息；主时间线显式传 false，不把普通问答变成话题。 */
  replyCard(chatId: string, messageId: string, card: object, key: string, signal: AbortSignal, inThread = true): Promise<string> {
    return this.reply(chatId, messageId, 'interactive', card, key, signal, inThread)
  }

  async addReaction(messageId: string, emojiType: string, signal: AbortSignal): Promise<{ ok: true; reactionId: string } | ReactionFailure> {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
    if (!messageIdPattern.test(messageId) || deadline.aborted) return { ok: false, permissionDenied: false }
    try {
      const result = await this.#restSignal.run(deadline, () => this.#client.im.v1.messageReaction.create({
        path: { message_id: messageId }, data: { reaction_type: { emoji_type: emojiType } },
      }))
      return result?.code === 0 && result.data?.reaction_id ? { ok: true, reactionId: result.data.reaction_id } : reactionFailure(result)
    } catch (error) { return reactionFailure(error) }
  }

  async deleteReaction(messageId: string, reactionId: string, signal: AbortSignal): Promise<{ ok: boolean; permissionDenied: boolean; notFound?: boolean }> {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
    if (!messageIdPattern.test(messageId) || !reactionId || deadline.aborted) return { ok: false, permissionDenied: false }
    try {
      const result = await this.#restSignal.run(deadline, () => this.#client.im.v1.messageReaction.delete({
        path: { message_id: messageId, reaction_id: reactionId },
      }))
      return result?.code === 0 ? { ok: true, permissionDenied: false } : deletionFailure(result)
    } catch (error) { return deletionFailure(error) }
  }

  /** 更新已绑定的原卡片。此 API 不返回新消息 ID，仅用业务状态码确认成功。 */
  async patchCard(messageId: string, card: object, signal: AbortSignal): Promise<void> {
    const failure = 'Studio Feishu card update was not confirmed'
    if (!messageIdPattern.test(messageId)) throw new Error(failure)
    const result = await this.rest(signal, failure, () => this.#client.im.v1.message.patch({
      path: { message_id: messageId }, data: { content: JSON.stringify(card) },
    }))
    if (result?.code !== 0) throw new Error(failure)
  }
}

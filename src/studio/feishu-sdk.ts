import { AsyncLocalStorage } from 'node:async_hooks'
import { Agent } from 'node:https'
import { extname } from 'node:path'
import { addAbortSignal, Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { StudioError } from './pending.ts'
import { AppType, Client, DefaultCache, Domain, EventDispatcher, LoggerLevel, WSClient, defaultHttpInstance, type HttpInstance } from '@larksuiteoapi/node-sdk'

export const FEISHU_IMAGE_MAX_BYTES = 10 * 1024 * 1024
export const FEISHU_FILE_MAX_BYTES = 10 * 1024 * 1024
const FEISHU_FILE_HARD_LIMIT = 30 * 1024 * 1024
const MEDIA_TIMEOUT_MS = 30_000
const REQUEST_TIMEOUT_MS = 15_000
const CONNECTION_CHECK_MS = 250
const chatIdPattern = /^oc_[a-zA-Z0-9]+$/
const messageIdPattern = /^om_[a-zA-Z0-9_-]+$/
const openIdPattern = /^ou_[a-zA-Z0-9]+$/
const noLog = () => {}
const quiet = { logger: { error: noLog, warn: noLog, info: noLog, debug: noLog, trace: noLog }, loggerLevel: LoggerLevel.fatal }

const sensitiveName = /secret|credential|password|(?:^|[._-])(?:tokens?|(?:api|private)[_-]?key)(?:[._-]|$)|^id_(?:rsa|ed25519|dsa|ecdsa)(?:\.|$)/iu
const sensitiveExtension = /(?:^|\.)env(?:\.|$)|\.(?:pem|key|p12|pfx|jks|keystore|kdbx)(?:\.|$)|^\.(?:ssh|aws|netrc|npmrc)$/iu
const fileExtension = /\.(?:md|csv|pdf|patch|diff|txt|json|ya?ml|tsv|log|xlsx?|docx?|pptx?|zip|tar\.gz)$/iu
const fileMimeTypes = new Set(['text/plain', 'text/markdown', 'text/csv', 'text/tab-separated-values', 'text/x-patch', 'text/x-diff',
  'application/pdf', 'application/json', 'application/yaml', 'application/x-yaml', 'text/yaml', 'text/x-yaml', 'application/zip',
  'application/msword', 'application/vnd.ms-excel', 'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation'])

/** 自动回传先排除不可用和敏感资产，再按类型及字节数分流；文件阈值可调，但不能突破飞书的 30 MB 上限。 */
export function classifyFeishuOutboundAsset(asset: { filename: string; mimeType: string; sizeBytes: number; state: string },
  fileMaxBytes = FEISHU_FILE_MAX_BYTES): { mode: 'image' | 'file' | 'summary_only'; reason?: string } {
  const { filename, sizeBytes, state } = asset
  if (state !== 'available') return { mode: 'summary_only', reason: 'unavailable' }
  if (filename.split(/[/\\]/u).some(part => sensitiveName.test(part) || sensitiveExtension.test(part))) return { mode: 'summary_only', reason: 'sensitive' }
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0) return { mode: 'summary_only', reason: 'invalid_size' }
  const mime = asset.mimeType.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  if (/^image\/(?:png|jpeg|webp|gif)$/u.test(mime)) {
    return sizeBytes <= FEISHU_IMAGE_MAX_BYTES ? { mode: 'image' } : { mode: 'summary_only', reason: 'too_large' }
  }
  if (fileExtension.test(filename) || fileMimeTypes.has(mime)) {
    return sizeBytes <= Math.min(fileMaxBytes, FEISHU_FILE_HARD_LIMIT) ? { mode: 'file' } : { mode: 'summary_only', reason: 'too_large' }
  }
  return { mode: 'summary_only', reason: 'unsupported' }
}

/** 飞书将同系列 Office 格式归为一类，没有专属类型的交付物按普通文件上传。 */
export function feishuFileType(filename: string): 'opus' | 'mp4' | 'pdf' | 'doc' | 'xls' | 'ppt' | 'stream' {
  switch (extname(filename).toLowerCase()) {
    case '.opus': return 'opus'
    case '.mp4': return 'mp4'
    case '.pdf': return 'pdf'
    case '.doc': case '.docx': return 'doc'
    case '.xls': case '.xlsx': return 'xls'
    case '.ppt': case '.pptx': return 'ppt'
    default: return 'stream'
  }
}

/** Keep credentials out of inherited proxies and redirects without changing the SDK's shared HTTP defaults. */
function directHttp(agent: Agent, signal: () => AbortSignal | undefined): HttpInstance {
  const http = defaultHttpInstance.create({ proxy: false, httpsAgent: agent, maxRedirects: 0 })
  http.interceptors.request.use(config => {
    config.signal = signal() ?? AbortSignal.abort()
    return config
  }, undefined, { synchronous: true })
  http.interceptors.response.use(response => {
    const withHeaders = '$return_headers' in response.config && response.config.$return_headers === true
    // SDK 1.76 的上传方法只返回业务包的 data；在剥掉 code/msg 前保留失败信息，供调用者区分缺权限和无效回执。
    if (withHeaders || /\/im\/v1\/(?:files|images)$/u.test(response.config.url ?? '')) {
      const { code } = object(response.data)
      if (code !== undefined && code !== 0) throw response.data
    }
    // 与 SDK 默认拦截器一致：资源下载需同时保留流和响应头，其他接口仍只取响应正文。
    return withHeaders ? { data: response.data, headers: response.headers } : response.data
  })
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
function missingPermission(error: unknown, scope: RegExp): boolean {
  const value = object(error), response = object(value.response), body = object(response.data)
  return [value.status, response.status].includes(403) || [value, body].some(row =>
    [99991672, 99991679, 230027].includes(Number(row.code)) || [row.msg, row.message].some(text => typeof text === 'string' && scope.test(text)))
}

function reactionFailure(error: unknown): ReactionFailure {
  return { ok: false, permissionDenied: missingPermission(error, /im:message\.reactions?\b/u) }
}

type MediaFailure = ReactionFailure & { reason: string; tooLarge?: boolean }
type MediaResult<T> = ({ ok: true } & T) | MediaFailure
type MediaOperation = 'download' | 'upload' | 'send'
const resourceKeyPattern = /^[a-zA-Z0-9_-]+$/u
const mediaScope = { download: /\bim:(?:resource|message:readonly)\b/u, upload: /\bim:resource\b/u,
  send: /\bim:(?:message(?::send_as_bot)?|resource)\b/u }
/** Internal sentinel thrown when a Feishu media stream exceeds the caller's byte limit. */
class MediaTooLarge extends Error {}

/** 不信任 Content-Length。先检查每块的实际字节数，再扩容；超限立即销毁流，不保留部分文件。 */
async function readMediaBytes(source: unknown, maxBytes: number, signal: AbortSignal): Promise<Buffer> {
  if (source instanceof Uint8Array) {
    signal.throwIfAborted()
    if (source.byteLength > maxBytes) throw new MediaTooLarge()
    return Buffer.isBuffer(source) ? source : Buffer.from(source)
  }
  if (!(source instanceof Readable)) throw source
  addAbortSignal(signal, source)
  let data = Buffer.alloc(0), size = 0
  for await (const chunk of source) {
    if (!(chunk instanceof Uint8Array) && typeof chunk !== 'string') throw new Error('Invalid media chunk')
    const length = typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.byteLength
    const needed = size + length
    if (needed > maxBytes) {
      source.destroy()
      throw new MediaTooLarge()
    }
    // 几何扩容限制小块数目带来的内存开销，同时不为小文件预分配整个下载额度。
    if (needed > data.length) {
      const next = Buffer.allocUnsafe(Math.min(maxBytes, Math.max(needed, data.length * 2)))
      data.copy(next, 0, 0, size)
      data = next
    }
    if (typeof chunk === 'string') data.write(chunk, size)
    else data.set(chunk, size)
    size = needed
  }
  signal.throwIfAborted()
  return data.subarray(0, size)
}

type SdkResource = Awaited<ReturnType<Client['im']['v1']['messageResource']['get']>>

/** 兼容 SDK 的下载包装器、直接返回的字节/流和 Axios 响应；只把实际响应头作为内容类型。 */
async function readMessageResource(result: SdkResource | Uint8Array | Readable | { data: unknown; headers?: unknown }, maxBytes: number, signal: AbortSignal) {
  if ('code' in result && result.code !== 0) throw result
  if ('status' in result && typeof result.status === 'number' && result.status >= 400) throw { response: result }
  const source = 'getReadableStream' in result ? result.getReadableStream() : 'data' in result ? result.data : result
  const headers = object('headers' in result ? result.headers : undefined)
  const type = Object.entries(headers).find(([name]) => name.toLowerCase() === 'content-type')?.[1]
  const data = await readMediaBytes(source, maxBytes, signal)
  return typeof type === 'string' ? { data, contentType: type } : { data }
}

/** 403 无需读正文；其他 HTTP 下载错误可能以流返回 JSON 业务码，最多读 16 KiB，且沿用原请求截止时间。 */
async function mediaFailure(error: unknown, operation: MediaOperation, signal: AbortSignal): Promise<MediaFailure> {
  if (error instanceof MediaTooLarge) return { ok: false, permissionDenied: false, tooLarge: true, reason: 'Feishu media exceeds the byte limit' }
  const scope = mediaScope[operation]
  let denied = missingPermission(error, scope)
  const body = object(object(error).response).data
  if (body instanceof Readable) {
    if (denied || signal.aborted) body.destroy()
    else try { denied = missingPermission(JSON.parse((await readMediaBytes(body, 16 * 1024, signal)).toString()), scope) }
    catch { /* 非 JSON 或超限的错误正文不能作为权限证据。 */ }
  }
  return { ok: false, permissionDenied: denied, reason: denied ? `Feishu media ${operation} permission denied`
    : signal.aborted ? `Feishu media ${operation} cancelled or timed out` : `Feishu media ${operation} was not confirmed` }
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

  /** 凭据获取、媒体请求和流读取共用一个截止时间；失败只返回可用于当前绑定降级的分类。 */
  private async media<T>(operation: MediaOperation, signal: AbortSignal | undefined, request: (deadline: AbortSignal) => Promise<T>): Promise<MediaResult<T>> {
    const timeout = AbortSignal.timeout(MEDIA_TIMEOUT_MS), deadline = signal ? AbortSignal.any([signal, timeout]) : timeout
    try {
      deadline.throwIfAborted()
      const value = await this.#restSignal.run(deadline, request, deadline)
      deadline.throwIfAborted()
      return { ok: true, ...value }
    } catch (error) { return mediaFailure(error, operation, deadline) }
  }

  /** 仅按消息与资源的精确坐标下载；超过调用方的字节上限或在读取中取消时，不交付部分内容。 */
  downloadMessageResource(input: { messageId: string; fileKey: string; type: 'image' | 'file'; maxBytes: number }, signal?: AbortSignal):
    Promise<MediaResult<{ data: Buffer; contentType?: string }>> {
    return this.media('download', signal, async deadline => {
      if (!messageIdPattern.test(input.messageId) || !resourceKeyPattern.test(input.fileKey)
        || !Number.isSafeInteger(input.maxBytes) || input.maxBytes < 0) throw new Error('Invalid Feishu resource request')
      const result = await this.#client.im.v1.messageResource.get({ path: { message_id: input.messageId, file_key: input.fileKey }, params: { type: input.type } })
      return readMessageResource(result, input.maxBytes, deadline)
    })
  }

  /** 上传消息图片；SDK 的 image 接口直接接受 Buffer，不接收文件名。 */
  uploadImage(data: Buffer, _filename: string, signal?: AbortSignal): Promise<MediaResult<{ imageKey: string }>> {
    return this.media('upload', signal, async () => {
      if (data.byteLength > FEISHU_IMAGE_MAX_BYTES) throw new MediaTooLarge()
      if (!data.byteLength) throw new Error('Empty Feishu image')
      const result = await this.#client.im.v1.image.create({ data: { image_type: 'message', image: data } })
      const key = result?.image_key
      if (typeof key !== 'string' || !resourceKeyPattern.test(key)) throw result
      return { imageKey: key }
    })
  }

  /** 文件上传保留原文件名；调用方先执行自动回传策略，此处仍检查平台硬上限。 */
  uploadFile(data: Buffer, filename: string, signal?: AbortSignal): Promise<MediaResult<{ fileKey: string }>> {
    return this.media('upload', signal, async () => {
      if (data.byteLength > FEISHU_FILE_HARD_LIMIT) throw new MediaTooLarge()
      if (!data.byteLength || !filename.trim()) throw new Error('Empty Feishu file or filename')
      const result = await this.#client.im.v1.file.create({ data: { file_type: feishuFileType(filename), file_name: filename, file: data } })
      const key = result?.file_key
      if (typeof key !== 'string' || !resourceKeyPattern.test(key)) throw result
      return { fileKey: key }
    })
  }

  /** 接收方必须是调用者已验证的私聊；指定回复坐标时只能原地回复，不在失败后改投主时间线。 */
  private sendMedia(chatId: string, type: 'image' | 'file', key: string, parent: string | undefined, signal?: AbortSignal):
    Promise<MediaResult<{ messageId: string }>> {
    return this.media('send', signal, async () => {
      if (!chatIdPattern.test(chatId) || !resourceKeyPattern.test(key) || (parent !== undefined && !messageIdPattern.test(parent))) {
        throw new Error('Invalid Feishu media coordinate')
      }
      const data = { msg_type: type, content: JSON.stringify(type === 'image' ? { image_key: key } : { file_key: key }) }
      const message = this.#client.im.v1.message
      const result = parent === undefined ? await message.create({ params: { receive_id_type: 'chat_id' }, data: { ...data, receive_id: chatId } })
        : await message.reply({ path: { message_id: parent }, data: { ...data, reply_in_thread: true } })
      const id = messageReceipt(result, chatId)
      if (!id) throw result
      return { messageId: id }
    })
  }

  sendImage(chatId: string, imageKey: string, replyToMessageId?: string, signal?: AbortSignal): Promise<MediaResult<{ messageId: string }>> {
    return this.sendMedia(chatId, 'image', imageKey, replyToMessageId, signal)
  }

  sendFile(chatId: string, fileKey: string, replyToMessageId?: string, signal?: AbortSignal): Promise<MediaResult<{ messageId: string }>> {
    return this.sendMedia(chatId, 'file', fileKey, replyToMessageId, signal)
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

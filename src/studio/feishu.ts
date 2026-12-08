/** 在同一个已验证的机器人私聊中收发 Studio Assistant 消息与待办。 */
import { createHash } from 'node:crypto'
import { win32 } from 'node:path'
import { setImmediate as yieldToHost, setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { feishuSourceScope, validateFeishuInbox, type FeishuBindingConfig } from './feishu-binding.ts'
import { CARD_CONTENT_BYTES, messageCards } from './feishu-message.ts'
import { isFeishuCheck } from './owner-text.ts'
import { StudioError } from './pending.ts'
import { classifyFeishuOutboundAsset, FEISHU_FILE_MAX_BYTES, FEISHU_IMAGE_MAX_BYTES, type StudioFeishuCardResponse, type StudioFeishuSdk } from './feishu-sdk.ts'
import { isSensitiveAssetFilename, type StudioAssetManager } from './assets.ts'
import { ASSISTANT_CONVERSATION, GUARD_PENDING_PREFIX, GUARD_PENDING_TEXT_HINT, STUDIO_TEXT_LIMIT, type FeishuState, type StudioAssetSummary, type StudioPending } from './protocol.ts'
import type { FeishuReactionKey, StudioFeishuDelivery, StudioFeishuInput, StudioStore } from './store.ts'
export type { StudioFeishuDelivery, StudioFeishuInput } from './store.ts'

export const FEISHU_PROCESSING_EMOJI = 'OnIt'
const MAX_ACTIVE_INPUTS = 16
const MAX_CARD_CHOICES = 8
const HEALTH_POLL_MS = 1_000
const RETRY_MAX_MS = 60_000
const messageId = /^om_[a-zA-Z0-9_-]+$/
const threadId = /^omt?_[a-zA-Z0-9_-]+$/
const messageCoordinate = z.string().regex(messageId).or(z.literal('')).optional()

// Node SDK 1.76.0 将 V2 header 与 event 合并；保留应用和事件类型字段做精确校验。
const messageEvent = z.object({
  schema: z.literal('2.0'), event_type: z.literal('im.message.receive_v1'), app_id: z.string(),
  sender: z.object({ sender_type: z.literal('user'), sender_id: z.object({ open_id: z.string() }) }),
  message: z.object({
    message_id: z.string().regex(messageId), chat_id: z.string(), chat_type: z.literal('p2p'),
    create_time: z.string().regex(/^\d{13}$/), message_type: z.enum(['text', 'image', 'file', 'post']),
    // 一个 UTF-16 单元最多占 6 个 JSON 转义字符；限制 JSON.parse 之前的输入大小。
    content: z.string().max(6 * STUDIO_TEXT_LIMIT + 1024),
    parent_id: messageCoordinate, root_id: messageCoordinate,
    thread_id: z.string().regex(threadId).or(z.literal('')).optional(),
  }),
})
const plainMessage = z.object({ text: z.string().max(STUDIO_TEXT_LIMIT) })
const callbackChoice = z.string().min(1).max(100).refine(value => !!value.trim() && value.isWellFormed() && !value.includes('\0'))
const cardEvent = z.object({
  schema: z.literal('2.0'), event_type: z.literal('card.action.trigger'), app_id: z.string(),
  operator: z.object({ open_id: z.string() }),
  // 卡片 V2 的坐标在 context 内；不使用旧版顶层别名，也不从按钮值读取坐标。
  context: z.object({ open_message_id: z.string().regex(messageId), open_chat_id: z.string() }),
  action: z.object({ tag: z.literal('button'), value: z.object({
    studio: z.literal('pending-answer'), appId: z.string(), pendingId: z.string().min(1).max(128), value: callbackChoice,
  }) }),
})

type FeishuLedger = Pick<StudioStore, 'feishuBindingGeneration' | 'findMessageByFeishuRemoteId' | 'upsertFeishuReaction'
  | 'listActiveFeishuReactions' | 'listPendingDeleteFeishuReactions' | 'markFeishuReactionPendingDelete'
  | 'recordFeishuReactionAttempt' | 'removeFeishuReaction' | 'recordFeishuDeliveryPart' | 'message'>

type ReactionSession = { generation: number; signal: AbortSignal; cleanup: Promise<void> }
const DELETE_RETRY_MS = [250, 1_000] as const

export interface StudioFeishuPort {
  /** 试运行和已封存的宿主不能启动新的飞书写入。 */
  ledger(): FeishuLedger | undefined
  /** 启用已验证的绑定，返回持久化的毫秒时间分界；重连不得改变同一绑定的分界。 */
  activate(scope: string, now: number): number
  /** 登记源消息并处理话题归属；只有直接关联到原卡片的文字回复可回答待办。 */
  receive(source: StudioFeishuInput, signal: AbortSignal): Promise<void>
  /** 同步核对已保存的卡片、有效待办与当前授权，在返回 true 前保存处理结果。 */
  answer(input: { scope: string; messageId: string; pendingId: string; value: string }): boolean
  /** 返回并持久认领下一条可见投递。未确认的认领不能再次被取出。 */
  next(scope: string): StudioFeishuDelivery | undefined
  /** 仅当前绑定中已受理、未终结的用户消息可以贴表情（包括已确认投递的 GUI 卡片）。 */
  processing(scope: string, remoteId: string): boolean
  onChange(listener: () => void): () => void
  reactionPermission(missing: boolean): void
  /** 只在当前宿主允许资产读写时提供存储。纯文本适配器可不提供媒体能力。 */
  assets?(): Pick<StudioAssetManager, 'maxFileBytes' | 'storeManagedBuffer' | 'readContentBuffer' | 'get'> | undefined
  mediaPermission?(missing: boolean): void
  /** 全部送达才绑定主回执；部分送达按未确认结算，独立保存的已确认分片仍可寻址。 */
  finish(id: string, remoteId?: string): boolean
}

interface Resource { type: 'image' | 'file'; fileKey: string; filename?: string }
interface ParsedMessage { source: StudioFeishuInput; resources: Resource[]; warnings: string[] }
const object = (raw: unknown): Record<string, unknown> => raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {}
const malformedMedia = '附件格式不支持或数据损坏，未读取。'
const tooLargeMedia = '附件超过单文件大小限制，未读取。'
const missingDownloadScope = '缺少飞书消息资源读取权限，请在应用设置中检查 im:resource / im:message:readonly；未读取附件。'

/** 在已认证的消息内提取资源坐标，不把文件名、资源键或另一种语言的译文当作用户指令。 */
function parseMedia(type: 'image' | 'file' | 'post', content: unknown, parsed: ParsedMessage): void {
  const body = object(content), seen = new Set<string>()
  const add = (type: Resource['type'], node: Record<string, unknown>) => {
    const fileKey = node[type === 'image' ? 'image_key' : 'file_key']
    if (typeof fileKey !== 'string' || !/^[a-zA-Z0-9_-]{1,512}$/u.test(fileKey)) { parsed.warnings.push(malformedMedia); return }
    if (seen.has(fileKey)) return
    seen.add(fileKey)
    const filename = typeof node.file_name === 'string' ? win32.basename(node.file_name).trim() : undefined
    parsed.resources.push({ type, fileKey, filename })
  }
  if (type !== 'post') { add(type, body); return }
  // 接收事件通常是单个正文；发送形态则按语言包裹。只选一个正文，避免重复执行译文。
  const post = Array.isArray(body.content) ? body : [body.zh_cn, body.en_us, ...Object.values(body)].map(object).find(item => Array.isArray(item.content))
  if (!post || !Array.isArray(post.content)) { parsed.warnings.push(malformedMedia); return }
  const lines = typeof post.title === 'string' && post.title ? [post.title] : []
  for (const row of post.content) {
    if (!Array.isArray(row)) { parsed.warnings.push(malformedMedia); continue }
    let text = ''
    for (const value of row) {
      const node = object(value)
      if (node.tag === 'img' || node.tag === 'image') add('image', node)
      else if (node.tag === 'file' || node.tag === 'media') add('file', node)
      else if (typeof node.tag === 'string' && ['text', 'a', 'md', 'code_block'].includes(node.tag) && typeof node.text === 'string') text += node.text
      else if (node.tag === 'at' && typeof node.user_name === 'string') text += `@${node.user_name}`
    }
    if (text) lines.push(text)
  }
  parsed.source.text = lines.join('\n')
}

/** 先核对私聊、发送人和绑定分界，再解析正文；无效的回复坐标不能被重新解释为主时间线消息。 */
function readMessageEvent(raw: unknown, config: FeishuBindingConfig, scope: string, cutover: number): ParsedMessage | undefined {
  const event = messageEvent.safeParse(raw)
  if (!event.success) return
  const { app_id, sender, message } = event.data
  const sourceTimeMs = Number(message.create_time)
  if (app_id !== config.appId || sender.sender_id.open_id !== config.ownerOpenId || message.chat_id !== config.chatId
    || sourceTimeMs <= cutover) return
  const source = { scope, id: message.message_id, sourceTimeMs, text: '',
    ...(message.parent_id ? { parentId: message.parent_id } : {}), ...(message.root_id ? { rootId: message.root_id } : {}),
    ...(message.thread_id ? { threadId: message.thread_id } : {}),
  }
  const parsed: ParsedMessage = { source, resources: [], warnings: [] }
  let data: unknown
  try { data = JSON.parse(message.content) } catch { /* 媒体消息报告解析失败，损坏的纯文本不作为指令。 */ }
  if (message.message_type === 'text') {
    const body = plainMessage.safeParse(data)
    if (!body.success || !body.data.text.trim()) return
    source.text = body.data.text
  } else parseMedia(message.message_type, data, parsed)
  if (source.text.length > STUDIO_TEXT_LIMIT || !source.text.isWellFormed() || source.text.includes('\0')) return
  return parsed
}

const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex'), pngEnd = Buffer.from('0000000049454e44ae426082', 'hex')
const jpegEnd = Buffer.from([0xff, 0xd9])
/** 图片下载可能只有通用 MIME。按容器签名和结束标记排除错误页、未知格式和明显截断；这里只登记字节，不声称已解码内容。 */
function imageExtension(bytes: Buffer): 'png' | 'jpeg' | 'gif' | 'webp' | undefined {
  if (bytes.length >= 45 && bytes.subarray(0, 8).equals(pngSignature) && bytes.toString('latin1', 12, 16) === 'IHDR'
    && bytes.includes(pngEnd, 33)) return 'png'
  if (bytes.length >= 6 && bytes.readUIntBE(0, 3) === 0xffd8ff && bytes.includes(jpegEnd, 3)) return 'jpeg'
  if (bytes.length >= 14 && /^GIF8[79]a$/u.test(bytes.toString('latin1', 0, 6)) && bytes.at(-1) === 0x3b) return 'gif'
  if (bytes.length >= 20 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.readUInt32LE(4) + 8 === bytes.length
    && bytes.toString('latin1', 8, 12) === 'WEBP') return 'webp'
}

const summaryReasons: Record<string, string> = {
  sensitive: '敏感文件，不自动外发', too_large: '超过飞书回传大小限制', unsupported: '不支持自动回传的格式', invalid_size: '大小无效',
  unavailable: '文件不可用或未通过内容校验', source_missing: '源文件缺失', source_changed: '源文件已变更', expired: '受管副本已过期',
  permission: '缺少飞书媒体权限，请检查 im:resource 和机器人消息发送权限', upload_failed: '飞书未确认上传', send_failed: '飞书未确认发送，不自动重试',
}

/** 展示名不能替来源文件解除限制；两次分类任一要求仅摘要，都不能打开内容或上传。 */
function outboundPolicy(asset: StudioAssetSummary): ReturnType<typeof classifyFeishuOutboundAsset> {
  const display = classifyFeishuOutboundAsset(asset)
  if (display.mode === 'summary_only') return display
  if (isSensitiveAssetFilename(asset.filename)) return { mode: 'summary_only', reason: 'sensitive' }
  if (asset.sourcePath) {
    if (isSensitiveAssetFilename(win32.basename(asset.sourcePath))) return { mode: 'summary_only', reason: 'sensitive' }
    // SDK 对每一段路径（包括 basename）检查敏感模式，因此副本目录中的 .ssh/config 也不能被标签掩盖。
    const source = classifyFeishuOutboundAsset({ ...asset, filename: asset.sourcePath })
    if (source.mode === 'summary_only') return source
  }
  return display
}

/** 摘要仅展示名称、字节数与白名单原因，不在飞书中展开本机路径或远端诊断。 */
function outputSummary(asset: StudioAssetSummary, reason: string): string {
  const name = excerpt(win32.basename(asset.filename), 160)
  return `${name}（${asset.sizeBytes} B）：${summaryReasons[reason] ?? summaryReasons.unavailable}`
}

function* summaryPages(lines: string[]) {
  const heading = '附件回传摘要 · 在 Web Studio 查看/下载'
  let text = heading
  for (const line of lines) {
    if (Buffer.byteLength(text) + Buffer.byteLength(line) > 12_000) { yield text; text = heading }
    text += `\n${line}`
  }
  if (text !== heading) yield text
}

const plain = (content: string) => ({ tag: 'plain_text', content })
const block = (content: string) => ({ tag: 'div', text: plain(content) })

/** 限制通知的显示长度；用码点而非字节截断，不拆开代理对。 */
function excerpt(text: string, limit: number): string {
  const characters = Array.from(text)
  return characters.length <= limit ? text : `${characters.slice(0, limit).join('')}…`
}

/** 按实际答复选择标题、图标与说明。Guard 的首选项是取消任务，不代表批准执行。 */
function pendingCardStatus(pending: StudioPending, hasChoices: boolean) {
  const guard = pending.id.startsWith(GUARD_PENDING_PREFIX)
  if (pending.state === 'pending') {
    const waiting = { template: 'blue', token: 'info_outlined' }
    if (pending.kind === 'confirmation') return { ...waiting, subtitle: '待你确认',
      note: guard ? `${GUARD_PENDING_TEXT_HINT}\n待办 ID：${pending.id}` : '可直接回复这条消息说「批准」或「拒绝」，或在私聊用文字明确说明事项和决定。' }
    if (pending.mobile === 'topic' && pending.kind === 'question' && pending.acceptsText) {
      return { ...waiting, subtitle: '待你处理', note: '请在话题里直接回复这张卡片，Studio 才能将文字登记到此问题。' }
    }
    return hasChoices ? { ...waiting, subtitle: '待你处理', note: '请选择明确的答复。' }
      : { ...waiting, subtitle: '仍待确认', note: '仍待确认：需要按该任务原有的控制流程处理。' }
  }
  if (pending.state === 'expired') return { template: 'grey', token: 'time_outlined', subtitle: '已失效', note: '此事项已失效，不能再处理。' }
  const { answer, options } = pending
  const reply = answer ? `答复：${excerpt(answer, 800)}` : ''
  if (guard) return { template: 'grey', token: 'close_outlined', subtitle: !answer ? '已处理' : answer === options[0] ? '已取消任务' : '已解除等待', note: reply }
  if (pending.kind !== 'confirmation') return { template: 'green', token: 'done_outlined', subtitle: '已答复', note: reply }
  if (answer && answer === options[0]) return { template: 'green', token: 'done_outlined', subtitle: '已批准', note: '已记录批准，动作结果另行回报。' }
  const cancelled = answer?.startsWith('取消') || options[1]?.startsWith('取消')
  return { template: 'grey', token: 'close_outlined', subtitle: cancelled ? '已取消' : '已拒绝', note: '已记录拒绝。' }
}

const guardRisk = (pending: StudioPending) => pending.kind === 'confirmation' && pending.guardSummary ? `Guard 风险说明：${pending.guardSummary}` : ''

/** 卡片只使用事项摘要；自由文本不作为 Markdown，交互控件保留全部原始选项或完全不展示。 */
function renderPending(pending: StudioPending, appId: string): object {
  const choices = pending.state === 'pending' && pending.mobile === 'card'
    && pending.options.length <= MAX_CARD_CHOICES && pending.options.every(choice => callbackChoice.safeParse(choice).success)
    ? pending.options : []
  const context = pending.conversationId === ASSISTANT_CONVERSATION ? 'Assistant 对话' : `项目对话：${excerpt(pending.conversationId, 120)}`
  const who = `发起人：${excerpt(pending.requester, 120)}`
  const where = pending.taskId ? `${context}\n任务：${excerpt(pending.taskId, 120)}` : context
  const { subtitle, template, token, note } = pendingCardStatus(pending, choices.length > 0), risk = guardRisk(pending)
  const source = pending.answeredBy ? ` · 来自 ${pending.answeredBy === 'gui' ? 'GUI' : '飞书'}` : ''
  const resolution = pending.state === 'resolved' ? [subtitle + source, note].filter(Boolean).join('\n') : note
  // 将范围分段显示，不把原先用于限制卡片按钮的简短摘要当作完整确认信息。
  const detailChars = Array.from(pending.kind === 'confirmation' ? pending.detail : excerpt(pending.detail, 2_000))
  const details: string[] = []
  for (let i = 0; i < detailChars.length; i += 1_500) details.push(detailChars.slice(i, i + 1_500).join(''))
  return {
    schema: '2.0', config: { update_multi: true, enable_forward: false },
    header: {
      title: plain(excerpt(pending.title || '待我处理', 100)), subtitle: plain(subtitle),
      template, icon: { tag: 'standard_icon', token },
    },
    body: { direction: 'vertical', vertical_spacing: 'medium', elements: [
      { tag: 'column_set', background_style: 'grey-50', columns: [
        { tag: 'column', width: 'weighted', weight: 1, padding: '8px', elements: [block(where), block(who)] },
      ] },
      ...(pending.kind === 'confirmation' ? [block(pending.title)] : []),
      ...(risk ? [block(risk)] : []), ...details.map(block),
      block(resolution),
      ...choices.map((value, index) => ({
        tag: 'button', text: plain(value), type: index === 0 ? 'primary_filled' : 'default', width: 'fill',
        behaviors: [{ type: 'callback', value: { studio: 'pending-answer', appId, pendingId: pending.id, value } }],
      })),
    ] },
  }
}

/** 正文超过卡片容量时直接发完整文字，不能让批准只覆盖一份截断的摘要。 */
function confirmationText(item: StudioPending): string {
  const { subtitle, note } = pendingCardStatus(item, false), risk = guardRisk(item)
  return `${subtitle} · ${item.requester}\n${item.title}（${item.id}）${item.taskId ? `\n任务：${item.taskId}` : ''}`
    + (risk ? `\n\n${risk}` : '') + (item.state === 'pending' ? `\n\n${item.detail}` : '') + (note ? `\n\n${note}` : '')
}

type DeliveryCard = { body: { elements: unknown[] } }

/** 先按原规则切分表格与围栏，末片才附 Guard 页脚；末片已满则整片改发文字，不截正文、不另发通知。 */
function* deliveryParts(text: string, gui: boolean, approvals: number): Generator<{ card: DeliveryCard } | { text: string }> {
  const cards = messageCards(text, gui)
  if (!approvals) { for (const card of cards) yield { card }; return }
  const parts = Array.from(cards), last = parts.pop()!
  for (const card of parts) yield { card }
  const footer = `已由 Guard 自动放行 ${approvals} 项动作，详见任务收据`
  const card = { ...last, body: { elements: [...last.body.elements, block(footer)] } }
  if (Buffer.byteLength(JSON.stringify(card)) <= CARD_CONTENT_BYTES) yield { card }
  else {
    const body = last.body.elements[0]!
    yield { text: `${body.content ?? body.columns![0]!.elements[1]!.text.content}\n\n${footer}` }
  }
}

/** 为一个已配置的所有者私聊管理长连接；输入和投递结果均由宿主账本登记。 */
export class StudioFeishuConversation {
  readonly scope: string
  private readonly config: FeishuBindingConfig
  private status: FeishuState = 'connecting'
  private running = false
  private wakeDelivery: (() => void) | undefined

  constructor(private readonly sdk: StudioFeishuSdk, config: FeishuBindingConfig, private readonly port: StudioFeishuPort,
    private readonly ready: () => boolean, private readonly warn: (message: string) => void,
    private readonly verificationMessage?: (value: unknown) => boolean) {
    validateFeishuInbox(config)
    this.config = { ...config }
    this.scope = feishuSourceScope(this.config)
  }

  get state(): FeishuState { return this.status }

  /** 仅唤醒等待中的投递循环；离线积压继续由持久队列保管。 */
  wake(): void { this.wakeDelivery?.() }

  /** 手动补交仅允许查询指定消息；长连接离线时仍可验证 REST 机器人身份，不会拉取任何历史列表。 */
  async verifiedMessage(id: string, cutover: number, signal: AbortSignal): Promise<StudioFeishuInput> {
    const available = () => this.ready() && this.state !== 'identity-mismatch'
    if (!available()) throw new StudioError('FEISHU_LOOKUP_UNAVAILABLE', 'The configured Feishu binding is not available.', 503)
    let bot: string
    try { bot = await this.sdk.botOpenId(signal) }
    catch { signal.throwIfAborted(); throw new StudioError('FEISHU_LOOKUP_UNAVAILABLE', 'Could not verify the configured Feishu bot.', 503) }
    if (bot !== this.config.botOpenId) throw new StudioError('FEISHU_LOOKUP_UNAVAILABLE', 'The configured Feishu bot identity does not match.', 503)
    const item = await this.sdk.getMessage(id, signal)
    signal.throwIfAborted()
    if (!available()) throw new StudioError('FEISHU_LOOKUP_UNAVAILABLE', 'The configured Feishu binding is no longer available.', 503)
    // 私聊已在绑定时验证；精确匹配 chat_id 和 open_id，不将 REST 展开的其他记录、应用发送或编辑消息当作原始请求。
    // 此入口也供只读的状态查询使用；保持仅补交纯文本的契约，不能因查询历史状态而下载、落盘或回复媒体消息。
    const input = item.deleted !== true && item.updated !== true && item.sender?.id_type === 'open_id' && item.msg_type === 'text' ? readMessageEvent({
      schema: '2.0', event_type: 'im.message.receive_v1', app_id: this.config.appId,
      sender: { sender_type: item.sender.sender_type, sender_id: { open_id: item.sender.id } },
      message: { message_id: item.message_id, chat_id: item.chat_id, chat_type: 'p2p', create_time: item.create_time,
        message_type: item.msg_type, content: item.body?.content, parent_id: item.parent_id, root_id: item.root_id, thread_id: item.thread_id },
    }, this.config, this.scope, cutover)?.source : undefined
    if (!input || input.id !== id) throw new StudioError('FEISHU_MESSAGE_UNVERIFIED', 'Expected a post-binding text message from the owner in the configured Feishu private chat.', 422)
    return input
  }

  private reactionSession?: ReactionSession
  private permissionGeneration?: number
  private reactionPermissionMissing = false
  private mediaPermissionMissing = false
  private readonly receivingMedia = new Set<string>()
  private readonly adding = new Set<string>()
  private readonly reactionRequests = new Set<Promise<void>>()

  private permissionMissing(generation: number): void {
    if (this.permissionGeneration !== generation || this.reactionPermissionMissing) return
    this.reactionPermissionMissing = true
    this.port.reactionPermission(true)
    this.warn('Studio Feishu processing reactions are disabled: missing reaction permission')
  }

  private track(operation: Promise<void>): void {
    this.reactionRequests.add(operation)
    void operation.catch(() => this.warn('Studio Feishu reaction state was not confirmed')).finally(() => this.reactionRequests.delete(operation))
  }

  /** 清理走独立串行队列；失败坐标留在 SQLite，三次均未确认则只在下次连接就绪时再尝试。 */
  private queueDelete(session: ReactionSession, key: FeishuReactionKey): void {
    const run = session.cleanup.then(async () => {
      for (let attempt = 0; ; attempt++) {
        const ledger = this.port.ledger()
        if (session.signal.aborted || this.reactionPermissionMissing || !this.ready() || !ledger
          || ledger.feishuBindingGeneration(this.scope) !== key.bindingGeneration) return
        const result = await this.sdk.deleteReaction(key.remoteMessageId, key.reactionId, session.signal)
          .catch(() => ({ ok: false, permissionDenied: false, notFound: false }))
        if (result.ok || result.notFound) { ledger.removeFeishuReaction(key); return }
        if (!ledger.recordFeishuReactionAttempt(key)) return
        if (result.permissionDenied) { this.permissionMissing(key.bindingGeneration); return }
        const wait = DELETE_RETRY_MS[attempt]
        if (wait === undefined || session.signal.aborted) return
        await delay(wait, undefined, { signal: session.signal }).catch(() => {})
      }
    })
    session.cleanup = run.catch(() => {})
    this.track(run)
  }

  /** 先保存终态清理意图，再发起 REST 删除。断线不代表轮次结束，离线时只记账。 */
  private settleReaction(ledger: FeishuLedger, key: FeishuReactionKey & { studioMessageId: string }): void {
    const status = ledger.message(ASSISTANT_CONVERSATION, key.studioMessageId)?.status
    if (status === 'queued' || status === 'running' || !ledger.markFeishuReactionPendingDelete(key)) return
    const session = this.reactionSession
    if (session?.generation === key.bindingGeneration && !session.signal.aborted) this.queueDelete(session, key)
  }

  private markProcessing(id: string, signal: AbortSignal): void {
    const session = this.reactionSession, ledger = this.port.ledger()
    if (signal.aborted || !session || !ledger || this.reactionPermissionMissing || !this.port.processing(this.scope, id)) return
    const generation = session.generation, coordinate = JSON.stringify([generation, id])
    if (this.adding.has(coordinate) || ledger.listActiveFeishuReactions(generation).some(row => row.remoteMessageId === id)) return
    const studioMessageId = ledger.findMessageByFeishuRemoteId(id, this.scope)?.id
    if (!studioMessageId || ledger.feishuBindingGeneration(this.scope) !== generation) return
    this.adding.add(coordinate)
    this.track((async () => {
      try {
        // 贴表情的回执可能晚于终态或断线，仍按发起时的绑定代持久化，绝不因断线撤掉仍在处理的表情。
        const result = await this.sdk.addReaction(id, FEISHU_PROCESSING_EMOJI, AbortSignal.timeout(15_000))
        if (!result.ok) { if (result.permissionDenied) this.permissionMissing(generation); return }
        const row = { bindingGeneration: generation, remoteMessageId: id, reactionId: result.reactionId, studioMessageId, emoji: FEISHU_PROCESSING_EMOJI }
        if (ledger.upsertFeishuReaction(row)) this.settleReaction(ledger, row)
      } finally { this.adding.delete(coordinate) }
    })())
  }

  /** 连接首次可写时恢复本代遗留清理；普通状态更新只推进新终态，不会重启已用完预算的重试循环。 */
  private refreshReactions(signal: AbortSignal): void {
    if (signal.aborted) return
    const ledger = this.port.ledger(), generation = ledger?.feishuBindingGeneration(this.scope)
    if (!ledger || generation === undefined) { this.reactionSession = undefined; return }
    if (this.permissionGeneration !== generation) {
      this.permissionGeneration = generation
      this.reactionPermissionMissing = false
      this.port.reactionPermission(false)
      this.setMediaPermission(false)
    }
    if (this.reactionSession?.signal !== signal || this.reactionSession.generation !== generation) {
      const session = this.reactionSession = { generation, signal, cleanup: Promise.resolve() }
      for (const key of ledger.listPendingDeleteFeishuReactions(generation)) this.queueDelete(session, key)
    }
    for (const key of ledger.listActiveFeishuReactions(generation)) this.settleReaction(ledger, key)
  }

  /** 每次重连先验证机器人身份。断开或停止后，不接收新输入，等本次工作全部退出。 */
  async run(signal: AbortSignal): Promise<void> {
    if (this.running) throw new Error('Studio Feishu conversation is already running')
    this.running = true
    let backoff = 0
    try {
      while (!signal.aborted) {
        if (!this.ready()) {
          this.status = 'offline'
          await delay(HEALTH_POLL_MS, undefined, { signal }).catch(() => {})
          continue
        }
        const started = Date.now()
        const connection = new AbortController()
        const active = AbortSignal.any([signal, connection.signal])
        const inputs = new Set<Promise<void>>()
        let unsubscribe: (() => void) | undefined
        let cutover: number | undefined
        let delivery: Promise<void> | undefined
        try {
          this.status = 'connecting'
          const bot = await this.sdk.botOpenId(active)
          if (active.aborted) break
          if (bot !== this.config.botOpenId) {
            this.status = 'identity-mismatch'
            return
          }
          if (!this.ready()) continue
          await this.sdk.listen(active, {
            ready: () => {
              if (active.aborted || cutover !== undefined) return
              if (!this.ready()) { connection.abort(); return }
              try {
                const bindingTime = this.port.activate(this.scope, Date.now())
                if (!Number.isSafeInteger(bindingTime) || bindingTime < 0) throw new Error('Invalid Feishu binding time')
                cutover = bindingTime
                this.status = 'online'
                this.refreshReactions(active)
                unsubscribe = this.port.onChange(() => this.refreshReactions(active))
                delivery = this.deliver(active, connection).catch(() => {
                  if (!active.aborted) this.warn('Studio Feishu could not confirm the delivery queue')
                  connection.abort()
                })
              } catch {
                this.warn('Studio Feishu could not activate the owner binding')
                connection.abort()
              }
            },
            problem: () => {
              if (active.aborted) return
              this.status = 'offline'
              connection.abort()
              this.warn('Studio Feishu long connection is unavailable')
            },
            receive: raw => {
              if (cutover !== undefined && !active.aborted && this.ready()) this.receive(raw, cutover, active, inputs)
            },
            card: raw => cutover !== undefined && !active.aborted && this.ready() ? this.answer(raw) : undefined,
          })
        } catch {
          if (!active.aborted) this.warn('Studio Feishu could not verify or connect to the configured bot')
        } finally {
          connection.abort()
          if (this.status !== 'identity-mismatch') this.status = 'offline'
          unsubscribe?.()
          this.reactionSession = undefined
          await Promise.all([delivery, ...inputs])
        }
        if (signal.aborted) break
        // 只重连，不重发未确认写入；短时间故障使用有上限的退避。
        backoff = Date.now() - started >= RETRY_MAX_MS ? HEALTH_POLL_MS
          : Math.min(Math.max(HEALTH_POLL_MS, backoff * 2), RETRY_MAX_MS)
        await delay(backoff, undefined, { signal }).catch(() => {})
      }
    } finally {
      // 普通重连不等待 REST；宿主真正退出时才排空回执，以免关闭数据库后再写。
      while (this.reactionRequests.size) await Promise.allSettled(this.reactionRequests)
      this.running = false
      if (this.status !== 'identity-mismatch') this.status = 'offline'
    }
  }

  private setMediaPermission(missing: boolean): void {
    if (this.mediaPermissionMissing === missing) return
    this.mediaPermissionMissing = missing
    this.port.mediaPermission?.(missing)
  }

  private mediaActive(generation: number, signal: AbortSignal): boolean {
    return !signal.aborted && this.ready() && this.port.ledger()?.feishuBindingGeneration(this.scope) === generation
  }

  /** 每份材料独立拉取、登记。只交付仍可用的资产 ID；单份失败不影响其他材料或原文。 */
  private async receiveMedia({ source, resources, warnings }: ParsedMessage, generation: number, signal: AbortSignal): Promise<void> {
    const ids: string[] = []
    for (const [index, resource] of resources.entries()) {
      if (!this.mediaActive(generation, signal)) return
      const { type, fileKey } = resource, name = resource.filename || `${type === 'image' ? '图片' : '文件'} ${index + 1}`
      const failed = (reason: string) => warnings.push(`${excerpt(name, 100)}：${reason}`)
      try {
        const assets = this.port.assets?.()
        if (!assets) { failed('Studio 资产存储不可用，未读取附件。'); continue }
        const result = await this.sdk.downloadMessageResource({ messageId: source.id, fileKey, type, maxBytes: assets.maxFileBytes }, signal)
        if (!this.mediaActive(generation, signal)) return
        if (!result.ok) {
          if (result.permissionDenied) this.setMediaPermission(true)
          failed(result.permissionDenied ? missingDownloadScope : result.tooLarge ? tooLargeMedia : '未能下载附件，未读取。')
          continue
        }
        this.setMediaPermission(false)
        const ext = type === 'image' ? imageExtension(result.data) : undefined
        if (type === 'image' && !ext) { failed(malformedMedia); continue }
        const storage = this.port.assets?.()
        if (!storage) { failed('Studio 资产存储不可用，未读取附件。'); continue }
        const filename = ext ? `image-${index + 1}.${ext}` : resource.filename || `file-${index + 1}`
        const asset = storage.storeManagedBuffer({ buffer: result.data, filename, direction: 'input', originChannel: 'feishu',
          mimeType: ext ? `image/${ext}` : result.contentType, conversationId: ASSISTANT_CONVERSATION, projectId: null })
        ids.push(asset.assetId)
      } catch (error) {
        failed(error instanceof StudioError && error.code === 'STUDIO_ASSET_TOO_LARGE' ? tooLargeMedia : '附件下载或保存失败，未读取。')
      }
    }
    if (!this.mediaActive(generation, signal)) return
    // 后一份材料触发配额清理时，前一份尚未绑定的副本也可能被回收，不能让它使整条文字登记失败。
    const storage = this.port.assets?.()
    const assetIds = ids.filter(id => storage?.get(id).state === 'available')
    if (assetIds.length < ids.length) warnings.push('部分附件未能保留（存储不可用或超过配额），未读取。')
    try {
      if (source.text.trim() || assetIds.length) {
        await this.port.receive({ ...source, ...(assetIds.length && { assetIds }) }, signal)
        this.markProcessing(source.id, signal)
      }
    } finally {
      if (warnings.length && this.mediaActive(generation, signal)) {
        const key = createHash('sha256').update(JSON.stringify([this.scope, generation, source.id, 'media-warning'])).digest('hex').slice(0, 32)
        await this.sdk.replyText(this.config.chatId, source.id, excerpt([...new Set(warnings)].join('\n'), 2_000), `studio-${key}`, signal)
      }
    }
  }

  private receive(raw: unknown, cutover: number, signal: AbortSignal, inputs: Set<Promise<void>>): void {
    if (this.verificationMessage?.(raw)) return
    const parsed = readMessageEvent(raw, this.config, this.scope, cutover)
    if (!parsed || isFeishuCheck(parsed.source.text)) return
    const { source } = parsed, media = parsed.resources.length > 0 || parsed.warnings.length > 0
    if (!media && !source.text.trim()) return
    const ledger = this.port.ledger(), generation = ledger?.feishuBindingGeneration(this.scope)
    if (media && (generation === undefined || this.receivingMedia.has(source.id) || ledger?.findMessageByFeishuRemoteId(source.id, this.scope))) return
    if (inputs.size >= MAX_ACTIVE_INPUTS) {
      // 尚未登记，不发送成功回执；SDK 将处理器失败应答给飞书。
      this.warn('Studio Feishu input capacity was reached')
      throw new Error('Studio Feishu input capacity was reached')
    }
    if (media) this.receivingMedia.add(source.id)
    const handle = (async () => {
      try {
        if (media) await this.receiveMedia(parsed, generation!, signal)
        else { await this.port.receive(source, signal); this.markProcessing(source.id, signal) }
      } catch { if (!signal.aborted) this.warn('Studio Feishu input registration was not confirmed') }
      finally { if (media) this.receivingMedia.delete(source.id); this.wake() }
    })().finally(() => { inputs.delete(handle) })
    inputs.add(handle)
  }

  /** 在长连接的应答时限内只做本地核对和登记；更新原卡片由持久队列接续。 */
  private answer(raw: unknown): StudioFeishuCardResponse | undefined {
    const event = cardEvent.safeParse(raw)
    if (!event.success) return
    const { app_id, operator, context, action: { value } } = event.data
    if (app_id !== this.config.appId || value.appId !== this.config.appId || operator.open_id !== this.config.ownerOpenId
      || context.open_chat_id !== this.config.chatId) return
    try {
      if (this.port.answer({ scope: this.scope, messageId: context.open_message_id, pendingId: value.pendingId, value: value.value })) {
        this.wake()
        return { toast: { type: 'success', content: '已记录答复。' } }
      }
    } catch { this.warn('Studio Feishu card answer was not confirmed') }
    return { toast: { type: 'warning', content: '未确认此答复。请在 Studio 查看当前状态。' } }
  }

  /** 单条认领、投递并确认，避免后续回复/更新抢在原消息的回执之前。 */
  private async deliver(signal: AbortSignal, connection: AbortController): Promise<void> {
    while (!signal.aborted) {
      if (!this.ready()) { connection.abort(); return }
      const delivery = this.port.next(this.scope)
      if (!delivery) {
        const wake = new AbortController()
        this.wakeDelivery = () => wake.abort()
        try { await delay(HEALTH_POLL_MS, undefined, { signal: AbortSignal.any([signal, wake.signal]) }).catch(() => {}) }
        finally { this.wakeDelivery = undefined }
        continue
      }
      let receipt: string | undefined
      try {
        if (!signal.aborted && this.ready()) receipt = await this.send(delivery, signal)
      } catch { /* 远端写入可能已生效；保留未确认状态，不换地址、降级或重发。 */ }
      if (receipt) this.port.finish(delivery.id, receipt)
      else {
        this.port.finish(delivery.id)
        if (!signal.aborted) this.warn('Studio Feishu delivery was not confirmed; check Studio')
      }
      // 即使 SDK 或存储立即返回，也要让连接回调和取消信号获得执行机会。
      await yieldToHost(undefined, { signal }).catch(() => {})
    }
  }

  /** 仅在首片回执已入账后回传文件。读取/上传失败只发摘要；发送结果不明时也不尝试第二次发送。 */
  private async sendOutput(asset: StudioAssetSummary, generation: number, root: string, signal: AbortSignal): Promise<{ receipt?: string; reason?: string }> {
    const policy = outboundPolicy(asset)
    if (policy.mode === 'summary_only') return { reason: asset.state === 'available' ? policy.reason ?? 'unsupported' : asset.state }
    const assets = this.port.assets?.()
    if (!assets) return { reason: 'unavailable' }
    let bytes: Buffer
    try { bytes = assets.readContentBuffer(asset.assetId, policy.mode === 'image' ? FEISHU_IMAGE_MAX_BYTES : FEISHU_FILE_MAX_BYTES) }
    catch (error) {
      if (error instanceof StudioError && error.code === 'STUDIO_ASSET_TOO_LARGE') return { reason: 'too_large' }
      if (error instanceof StudioError && error.code === 'STUDIO_ASSET_UNAVAILABLE') return { reason: assets.get(asset.assetId).state }
      return { reason: 'unavailable' }
    }
    const upload = policy.mode === 'image' ? await this.sdk.uploadImage(bytes, asset.filename, signal) : await this.sdk.uploadFile(bytes, asset.filename, signal)
    if (!this.mediaActive(generation, signal)) return {}
    if (!upload.ok) {
      if (upload.permissionDenied) this.setMediaPermission(true)
      return { reason: upload.permissionDenied ? 'permission' : upload.tooLarge ? 'too_large' : 'upload_failed' }
    }
    this.setMediaPermission(false)
    const sent = 'imageKey' in upload ? await this.sdk.sendImage(this.config.chatId, upload.imageKey, root, signal)
      : await this.sdk.sendFile(this.config.chatId, upload.fileKey, root, signal)
    if (!this.mediaActive(generation, signal)) return {}
    if (sent.ok) return { receipt: sent.messageId }
    if (sent.permissionDenied) this.setMediaPermission(true)
    return { reason: sent.permissionDenied ? 'permission' : 'send_failed' }
  }

  private async send(delivery: StudioFeishuDelivery, signal: AbortSignal): Promise<string | undefined> {
    const { appId, ownerOpenId, chatId } = this.config
    const { id, parentId, cardMessageId, pending } = delivery
    const key = `studio-${createHash('sha256').update(this.scope).update('\0').update(id).digest('hex').slice(0, 32)}`
    if (delivery.kind === 'message') {
      if (delivery.text === undefined) return
      let first: string | undefined, firstCard: DeliveryCard | undefined, index = 0
      const generation = this.port.ledger()?.feishuBindingGeneration(this.scope)
      if (delivery.outputs?.length && generation === undefined) return
      for (const part of deliveryParts(delivery.text, delivery.channel === 'gui', delivery.guardApprovals?.length ?? 0)) {
        if (signal.aborted || !this.ready()) return
        const partKey = `${key}-${index}`
        const receipt = 'card' in part
          ? parentId === undefined ? await this.sdk.sendCard(ownerOpenId, chatId, part.card, partKey, signal)
            : await this.sdk.replyCard(chatId, parentId, part.card, partKey, signal, delivery.inThread)
          : parentId === undefined ? await this.sdk.sendText(ownerOpenId, chatId, part.text, partKey, signal)
            : await this.sdk.replyTextReceipt(chatId, parentId, part.text, partKey, signal, delivery.inThread)
        // 每片单独确权后才发送下一片。后片失败时整个投递不重发，但首片仍可挂回复和处理中表情。
        // 出箱已在 SQLite 一次性认领。若重放同一 UUID 又返回已入账首片，不能重新执行没有远端 UUID 的媒体发送。
        const ledger = this.port.ledger()
        if (!receipt || (index === 0 && delivery.outputs?.length && ledger?.findMessageByFeishuRemoteId(receipt, this.scope))
          || !ledger?.recordFeishuDeliveryPart(id, index, receipt)) return
        if (index++ === 0) {
          first = receipt; firstCard = 'card' in part ? part.card : undefined
          if (delivery.channel === 'gui') this.markProcessing(receipt, signal)
        }
      }
      if (!delivery.outputs?.length || !first || generation === undefined) return first
      const seen = new Set<string>(), summaries: string[] = []
      let uncertain = false
      for (const asset of delivery.outputs) {
        if (!this.mediaActive(generation, signal)) return
        if (seen.has(asset.assetId)) continue
        seen.add(asset.assetId)
        const { receipt, reason } = await this.sendOutput(asset, generation, first, signal)
        if (receipt) { if (!this.port.ledger()?.recordFeishuDeliveryPart(id, index++, receipt)) return }
        else if (reason) { summaries.push(outputSummary(asset, reason)); if (reason === 'send_failed') uncertain = true }
        else return
      }
      for (const [page, text] of Array.from(summaryPages(summaries)).entries()) {
        if (!this.mediaActive(generation, signal)) return
        if (page === 0 && firstCard) {
          const [body, ...footer] = firstCard.body.elements
          const card = { ...firstCard, body: { ...firstCard.body, elements: [body, block(text), ...footer] } }
          if (Buffer.byteLength(JSON.stringify(card)) <= CARD_CONTENT_BYTES) {
            try { await this.sdk.patchCard(first, card, signal); continue }
            catch { /* 没有卡片更新权限时，以同一根消息下的文字分片交付摘要。 */ }
          }
        }
        if (!this.mediaActive(generation, signal)) return
        const receipt = await this.sdk.replyTextReceipt(chatId, first, text, `${key}-${index}`, signal)
        if (!this.port.ledger()?.recordFeishuDeliveryPart(id, index++, receipt)) return
      }
      return uncertain ? undefined : first
    }
    if (!pending) return
    const card = renderPending(pending, appId)
    if (pending.kind === 'confirmation' && Buffer.byteLength(JSON.stringify(renderPending({ ...pending, state: 'pending' }, appId))) > CARD_CONTENT_BYTES) {
      if (delivery.kind === 'pending-update' && !cardMessageId) return
      const receipt = await this.sdk.sendText(ownerOpenId, chatId, confirmationText(pending), key, signal)
      // 纯文字不能原地更新。确认后另发状态消息，账本仍以原通知定位这一项决定。
      return receipt && (cardMessageId ?? receipt)
    }
    if (delivery.kind === 'pending-update') {
      if (!cardMessageId) return
      await this.sdk.patchCard(cardMessageId, card, signal)
      return cardMessageId
    }
    return parentId !== undefined ? this.sdk.replyCard(chatId, parentId, card, key, signal)
      : this.sdk.sendCard(ownerOpenId, chatId, card, key, signal)
  }
}

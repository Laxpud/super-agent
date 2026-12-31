/** 主时间线、话题页、回复详情页和跨分页的原消息入口。 */
import { Fragment, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { ASSISTANT_CONVERSATION, STUDIO_TEXT_LIMIT, type StudioActivity, type StudioAssetSummary, type StudioMessage, type StudioPending, type StudioReplyPreview,
  type StudioResult } from '../studio/protocol.ts'
import { registerAssetReference, uploadAsset } from './api.ts'
import { formatGuardApprovalTitle, parseLegacyReceiptText, summarizeGuardInterceptions } from '../studio/presentation.ts'
import { DeliveryReceipt } from './receipt.tsx'
import { AssetCard, formatBytes } from './assets.tsx'
import { GuardAudits, GuardInterceptions } from './guard-audits.tsx'
import { setSendKeyMode, useSendKeyMode } from './input-prefs.ts'
import { Markdown } from './markdown.tsx'
import { PendingCard } from './pending.tsx'
import { addressKey, reference, snippet, type Address } from './drafts.ts'
import { ProjectBar } from './projects.tsx'
import { createQuery, nextPage, useQuery } from './query.ts'
import { Button, chatTitle, FailureNotice, PageHeading, Pager, QueryStatus, SourceButton, Time, projectById, useStudio, type ChatView } from './ui.tsx'

/** 只取视图中决定收件范围的字段；缺省字段不写入，保持路由与草稿键稳定。 */
function addressOf({ conversationId, topicId, threadRootId }: Address): Address {
  return { conversationId, ...(topicId ? { topicId } : {}), ...(threadRootId ? { threadRootId } : {}) }
}

/** 引用不改变收件范围；回复留在当前对话页，由底部输入框带上回复对象，发送后由宿主归入该消息的话题。 */
function useMessageActions() {
  const { drafts, location, open, back } = useStudio()
  const current = location.view.kind === 'original' ? location.previous?.view : location.view
  const go = (address: Address) => {
    const same = current?.kind === 'chat' && addressKey(address) === addressKey(current)
    if (same && !current.cursors?.length) {
      if (location.view.kind === 'original') back()
      return
    }
    // 在同一对话的旧页选中引用或回复时回到最新页，以便编辑草稿。
    open({ kind: 'chat', ...address }, location.view.kind === 'original' || same)
  }
  return {
    reply(message: StudioMessage) {
      // 原消息页没有输入框，回到该对话的主时间线续写。
      const view = location.view
      const address = view.kind === 'chat' && view.conversationId === message.conversationId ? addressOf(view) : { conversationId: message.conversationId }
      drafts.edit(address, { reply: reference(message) }, true)
      go(address)
    },
    quote(message: StudioMessage) {
      const address = current?.kind === 'chat' && current.conversationId === message.conversationId ? addressOf(current)
        : { conversationId: message.conversationId, ...(message.topicId ? { topicId: message.topicId } : {}) }
      drafts.edit(address, { quote: reference(message) }, true)
      go(address)
    },
  }
}

/** 主时间线里点击打开所在话题；话题与详情页里打开被回复的原消息。 */
function ReplyContext({ message, preview, toTopic }: { message: StudioMessage; preview: StudioReplyPreview; toTopic: boolean }) {
  const { t, open } = useStudio()
  return <button type="button" className="as-reply-context" onClick={() => open(toTopic && message.topicId
    ? { kind: 'chat', conversationId: message.conversationId, topicId: message.topicId }
    : { kind: 'original', conversationId: message.conversationId, messageId: preview.messageId })}>
    <span className="as-visually-hidden">{t('openRepliedMessage')}. </span>
    {t('replyToAuthor', { author: t(`role.${preview.role}`) })}: {snippet(preview.text, 120) || t('noOutput')}
  </button>
}

function RepliesIcon() {
  return <svg aria-hidden="true" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round">
    <path d="M2.5 3h11v7.5h-6l-3 2.5v-2.5h-2Z" />
  </svg>
}

/** 摘录快照不含作者。本页找不到原消息时只按 ID 读取，不翻页，也不从摘录猜测作者。 */
function QuotedAuthor({ conversationId, id }: { conversationId: string; id: string }) {
  const { call, t } = useStudio()
  const query = useMemo(() => createQuery(signal => call('message', { conversationId, id }, signal)), [call, conversationId, id])
  const { data } = useQuery(query)
  return data ? t(`role.${data.role}`) : t('original')
}

function QuoteJump({ conversationId, id, text, role, drafting = false }: {
  conversationId: string; id: string; text: string; role?: StudioMessage['role']; drafting?: boolean
}) {
  const { t, open } = useStudio()
  return <button type="button" className="as-quote" onClick={() => open({ kind: 'original', conversationId, messageId: id })}>
    <span className="as-visually-hidden">{t('openOriginal')}. </span>
    {drafting ? t('quoting') : role ? t(`role.${role}`) : <QuotedAuthor conversationId={conversationId} id={id} />}: {snippet(text) || t('noOutput')}
  </button>
}

function Avatar({ role }: { role: StudioMessage['role'] }) {
  return <svg aria-hidden="true" className="as-avatar" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinejoin="round">
    {role === 'user' ? <><circle cx="10" cy="6" r="3" /><path d="M3 17a7 7 0 0 1 14 0" /></>
      : role === 'assistant' ? <><rect x="2" y="6" width="16" height="11" rx="3" /><path d="M10 2v4M6 10v3m8-3v3" /></>
      : <><path d="m2 6 4 3 4-6 4 6 4-3-2 9H4Z" /><path d="M5 18h10" /></>}
  </svg>
}

type MessageGroup = 'single' | 'start' | 'middle' | 'end'
type PinReceipt = (asset: StudioAssetSummary) => void
function updateMessageAsset(message: StudioMessage, receipt: StudioAssetSummary): StudioMessage {
  return message.assets?.some(asset => asset.assetId === receipt.assetId)
    ? { ...message, assets: message.assets.map(asset => asset.assetId === receipt.assetId ? receipt : asset) } : message
}
function Message({ message, group = 'single', quoteRole, inTopic = false, replyContext = false, focused = false, readOnly = false, showSynced = true, onPinned, children }: {
  showSynced?: boolean; onPinned: PinReceipt; replyContext?: boolean
  message: StudioMessage; group?: MessageGroup; quoteRole?: StudioMessage['role']; inTopic?: boolean; focused?: boolean; readOnly?: boolean; children?: ReactNode
}) {
  const { t, open } = useStudio()
  const { reply, quote } = useMessageActions()
  const original = useRef<HTMLElement>(null)
  useEffect(() => { if (focused) original.current?.focus() }, [focused, message.id])
  const first = group === 'single' || group === 'start'
  const author = t(`role.${message.role}`)
  const replies = message.directReplyCount ?? message.replyCount
  const delivery = message.feishuDelivery === 'sent' && !showSynced ? undefined : message.feishuDelivery
  const hasTools = !readOnly || !!message.source, hasStatus = !!(message.status || delivery)
  const entries = message.guardInterceptions
  const interception = entries?.length ? summarizeGuardInterceptions(entries) : undefined
  // 用户粘贴的旧收据是对话内容，不应被误认成宿主证据。
  const legacy = !message.receipt && message.role !== 'user' ? parseLegacyReceiptText(message.text) : undefined
  const body = legacy?.bodyText ?? message.text
  const text = (legacy || message.receipt) && !body.trim() ? t('receiptOnly') : body
  // 直接转发的 Worker 交付正文已完整展示且底栏已有来源入口，仅在转述或来源不同时展示原始结果折叠条。
  const visibleArtifacts = message.artifacts?.filter(artifact => !(artifact.text.trim() === body.trim()
    && (!artifact.source || (!!message.source && artifact.source.sessionId === message.source.sessionId
      && artifact.source.eventSeq === message.source.eventSeq))))
  return <article ref={original} className="as-message" aria-label={author} data-role={message.role} data-message-id={message.id}
    data-group={group} data-channel={message.channel} data-focused={focused || undefined} tabIndex={focused ? -1 : undefined}>
    {first && <Avatar role={message.role} />}
    <div className="as-message-column">
      {first && <header className="as-meta as-byline">
        <strong>{author}</strong>
        {message.role === 'user' && message.channel !== 'gui' && <span className="as-channel">{t(`channel.${message.channel}`)}</span>}
        <Time value={message.createdAt} />
      </header>}
      <div className="as-bubble-wrap">
        <div className="as-bubble" data-card-tone={interception?.template}>
          {replyContext && message.replyPreview && <ReplyContext message={message} preview={message.replyPreview} toTopic={!inTopic} />}
          {interception && entries && <>
            <header className="as-card-header">
              <svg aria-hidden="true" viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round">
                <circle cx="10" cy="10" r="8" /><path d={interception.severity === 'error' ? 'M4.5 4.5l11 11' : 'M10 6v5m0 3v.1'} />
              </svg>
              <h3>{interception.title}</h3><span>{interception.subtitle}</span>
            </header>
            <GuardInterceptions entries={entries} />
            <hr />
          </>}
          {message.quote && <QuoteJump conversationId={message.conversationId} id={message.quote.messageId} text={message.quote.text} role={quoteRole} />}
          {children ?? (text && (message.role === 'user' ? <div className="as-message-text">{text}</div> : <Markdown text={text} t={t} />))}
          {message.assets?.map(asset => <AssetCard key={asset.assetId} asset={asset}
            onPinned={!readOnly && asset.storageMode === 'managed' && asset.state === 'available' ? onPinned : undefined} />)}
          {message.error && <p className="as-error">{message.error}</p>}
          {!!visibleArtifacts?.length && <div className="as-artifacts">
            {visibleArtifacts.map((artifact, index) => <details key={index} className="as-artifact">
              <summary>{artifact.title}</summary>
              <div className="as-artifact-body" tabIndex={0} role="region" aria-label={artifact.title}><Markdown text={artifact.text} t={t} /></div>
              <SourceButton source={artifact.source} />
            </details>)}
          </div>}
          {(message.receipt || legacy) && <DeliveryReceipt receipt={message.receipt} legacyHeader={legacy?.legacyReceiptHeader} />}
          {!!message.guardApprovals?.length && <details className="as-guard-disclosure">
            <summary>{formatGuardApprovalTitle(message.guardApprovals.length)}</summary>
            <GuardAudits entries={message.guardApprovals} />
          </details>}
        </div>
      </div>
      {(hasTools || hasStatus) && <div className="as-message-foot" data-has-status={hasStatus}>
        <div className="as-message-foot-row">
          {hasTools && <div className="as-message-tools"><div className="as-actions" role="group" aria-label={t('messageActions')}>
            {!readOnly && <><Button onClick={() => quote(message)}>{t('quote')}</Button>
              <Button onClick={() => reply(message)}>{t('reply')}</Button></>}
            {message.source && <SourceButton source={message.source} />}
          </div></div>}
          {hasStatus && <div className="as-meta as-message-status">
            {message.status && <span className="as-pill" data-tone={message.status === 'failed' ? 'error'
              : message.status === 'interrupted' ? 'warn' : undefined}>{t(`status.${message.status}`)}</span>}
            {delivery && <span className="as-delivery" data-tone={delivery === 'unconfirmed' ? 'error' : delivery === 'pending' ? 'warn' : undefined}>
              {t(`delivery.${delivery}`)}</span>}
          </div>}
        </div>
      </div>}
      {!inTopic && !message.topicId && replies > 0 && <Button className="as-replies" onClick={() => open({ kind: 'chat',
        conversationId: message.conversationId, threadRootId: message.id })}>
        <RepliesIcon />{replies === 1 ? t('openTopicOne') : t('openTopic', { count: replies })}
      </Button>}
    </div>
  </article>
}

function Composer({ address, refresh, addFiles, placeholder }: { address: Address; refresh: () => void; addFiles: (files: File[]) => void; placeholder: string }) {
  const { drafts, call, t } = useStudio()
  const draft = useSyncExternalStore(drafts.subscribe, () => drafts.get(address), () => drafts.get(address))
  const inputId = useId()
  const input = useRef<HTMLTextAreaElement>(null)
  const picker = useRef<HTMLInputElement>(null), [showPath, setShowPath] = useState(false), [path, setPath] = useState('')
  const addPath = async () => {
    if (!path.trim() || draft.attaching || draft.sending) return
    if (await drafts.attach(address, [{ name: path, load: () => registerAssetReference(path.trim(), address.conversationId) }], t('assetLimit'))) {
      setPath(''); setShowPath(false)
    }
  }
  const mode = useSendKeyMode(), switchLabel = t('changeSendKey', { mode: t(`sendKey.${mode}`) })
  const composingRef = useRef(false), compositionEndAtRef = useRef(-Infinity)
  useLayoutEffect(() => {
    const node = input.current
    if (!node) return
    node.style.height = 'auto'
    if (draft.text) node.style.height = `${node.scrollHeight + node.offsetHeight - node.clientHeight}px`
  }, [draft.text])
  useEffect(() => { if (drafts.consumeFocus(address)) input.current?.focus() }, [address, draft.version, drafts])
  return <form className="as-composer" onSubmit={async event => {
    event.preventDefault()
    if (await drafts.send(address, call)) refresh()
  }}>
    {draft.quote && <div className="as-reference">
      <QuoteJump conversationId={address.conversationId} id={draft.quote.id} text={draft.quote.text} drafting />
      <Button onClick={() => drafts.edit(address, { quote: undefined })}>{t('removeQuote')}</Button>
    </div>}
    {draft.reply && <div className="as-reply-bar">
      <button type="button" className="as-reply-close" aria-label={t('cancelReply')} title={t('cancelReply')}
        onClick={() => drafts.edit(address, { reply: undefined }, true)}>×</button>
      <span className="as-reply-bar-text">
        {t('replyToAuthor', { author: draft.reply.role ? t(`role.${draft.reply.role}`) : t('original') })}: {snippet(draft.reply.text, 120) || t('noOutput')}
      </span>
    </div>}
    {draft.failure !== undefined && <FailureNotice failure={draft.failure} summary={t('sendFailed')} />}
    {draft.attachmentErrors?.map(({ name, failure }, index) => <FailureNotice key={index} failure={failure} summary={name ? t('assetAttachFailed', { name }) : undefined} />)}
    <label htmlFor={inputId} className="as-meta">{t('composer')}</label>
    <textarea ref={input} id={inputId} placeholder={placeholder} rows={1} maxLength={STUDIO_TEXT_LIMIT}
      value={draft.text} onChange={event => drafts.edit(address, { text: event.currentTarget.value })}
      onPaste={event => {
        if (draft.sending) return
        const images = Array.from(event.clipboardData.items ?? []).filter(item => item.kind === 'file' && item.type.startsWith('image/'))
          .map(item => item.getAsFile()).filter((file): file is File => file !== null)
        const files = images.length ? images : Array.from(event.clipboardData.files ?? []).filter(file => file.type.startsWith('image/'))
        if (files.length) { if (!event.clipboardData.getData('text/plain')) event.preventDefault(); void addFiles(files) }
      }}
      onCompositionStart={() => { composingRef.current = true }}
      onCompositionEnd={() => { composingRef.current = false; compositionEndAtRef.current = performance.now() }}
      onKeyDown={event => {
        // 有些输入法先结束组合，再派发同一次选词的 Enter；这 10 ms 内连默认行为也留给输入法。
        if (event.defaultPrevented || event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229 || composingRef.current
          || performance.now() - compositionEndAtRef.current < 10 || event.altKey || event.getModifierState('AltGraph')) return
        const send = event.ctrlKey || event.metaKey ? event.ctrlKey !== event.metaKey && !event.shiftKey : event.shiftKey === (mode === 'shift-enter')
        if (!send) return
        event.preventDefault()
        if (!event.repeat) event.currentTarget.form?.requestSubmit()
      }} />
    {!!draft.assets?.length && <ul className="as-pending-assets" aria-label={t('assetAttachments')}>
      {draft.assets.map(asset => <li key={asset.assetId}><strong>{asset.filename}</strong><span>{formatBytes(asset.sizeBytes)}</span>
        <span className="as-pill">{t(asset.storageMode === 'reference' ? 'assetMode.reference' : 'assetUploadBadge')}</span>
        <Button aria-label={t('assetRemove', { name: asset.filename })} disabled={draft.sending}
          onClick={() => drafts.edit(address, { assets: draft.assets?.filter(item => item.assetId !== asset.assetId) })}>×</Button></li>)}
    </ul>}
    {!!draft.attaching && <p className="as-muted" role="status">{t('assetAttaching', { count: draft.attaching })}</p>}
    {showPath && <div className="as-actions as-path-attach"><input aria-label={t('assetLocalPath')} placeholder={t('assetLocalPath')}
      value={path} autoFocus disabled={draft.sending || !!draft.attaching} onChange={event => setPath(event.currentTarget.value)}
      onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); void addPath() } }} />
      <Button disabled={!path.trim() || draft.sending || !!draft.attaching} onClick={() => void addPath()}>{t('assetAddReference')}</Button></div>}
    <div className="as-actions as-composer-tools">
      <input hidden ref={picker} type="file" multiple aria-label={t('assetChoose')} disabled={draft.sending} onChange={event => {
        const files = Array.from(event.currentTarget.files ?? []); event.currentTarget.value = ''; void addFiles(files)
      }} />
      <Button disabled={draft.sending} title={t('assetDropHint')} onClick={() => picker.current?.click()}>{t('assetChoose')}</Button>
      <Button disabled={draft.sending} aria-expanded={showPath} onClick={() => setShowPath(!showPath)}>{t('assetAttachPath')}</Button>
      <Button className="as-send-mode" title={switchLabel} aria-label={switchLabel} onClick={() => setSendKeyMode(mode === 'enter' ? 'shift-enter' : 'enter')}>
        {t(`sendKey.${mode}`)}</Button>
      <Button type="submit" primary disabled={draft.sending || !!draft.attaching || (!draft.text.trim() && !draft.assets?.length)}>{t(draft.sending ? 'sending' : 'send')}</Button>
    </div>
  </form>
}

function ArchivedComposer() {
  const { t } = useStudio()
  const notice = useId()
  return <div className="as-composer" aria-describedby={notice}>
    <p id={notice} className="as-muted">{t('archivedChat')}</p>
    <textarea aria-label={t('composer')} rows={2} disabled />
    <div className="as-actions as-end"><Button primary disabled>{t('send')}</Button></div>
  </div>
}

/** 话题页和详情页的顶部原消息；它不在回复分页里，由分隔线引出下方的回复。 */
function TopicRoot({ conversationId, rootId, thread, readOnly, showSynced }: {
  conversationId: string; rootId: string; thread: boolean; readOnly: boolean; showSynced: boolean
}) {
  const { call, t, observe } = useStudio()
  const query = useMemo(() => createQuery(signal => call('message', { conversationId, id: rootId }, signal)), [call, conversationId, rootId])
  const result = useQuery(query)
  // 话题起点不在回复页里；它的投递状态也要随该对话的更新重新读取。
  useEffect(() => observe(event => {
    if (event.kind === 'update' && (!event.conversationId || event.conversationId === conversationId)) query.reload()
  }), [observe, conversationId, query])
  const root = result.data, count = root ? root.directReplyCount ?? root.replyCount : 0
  return <section className="as-topic-root" aria-label={t(thread ? 'threadDetail' : 'topicRoot')}>
    <QueryStatus query={result} reload={query.reload} />
    {root && <Message message={root} readOnly={readOnly} inTopic showSynced={showSynced}
      onPinned={receipt => query.reconcile(current => current && updateMessageAsset(current, receipt))} />}
    {count > 0 && <div className="as-topic-divider" data-thread={thread || undefined}>
      {thread ? <span><RepliesIcon />{count === 1 ? t('openTopicOne') : t('openTopic', { count })}</span>
        : <span>{count === 1 ? t('topicRepliesOne') : t('topicReplies', { count })}</span>}
    </div>}
  </section>
}

function consecutive(a: StudioMessage, b: StudioMessage) {
  return a.role === b.role && a.channel === b.channel && a.topicId === b.topicId && b.createdAt >= a.createdAt
    && b.createdAt - a.createdAt <= 5 * 60_000 && new Date(a.createdAt).toDateString() === new Date(b.createdAt).toDateString()
}

/** 本页锚点保留待办及其决定：优先替换通知正文，否则挂在来源消息下。只有仍待处理的无锚点项留在输入框之前。 */
function TimelineItems({ items, pending = [], refresh, readOnly, inTopic, rootId, latestSyncedId, onPinned }: {
  latestSyncedId?: string; onPinned: PinReceipt; rootId?: string
  items: StudioMessage[]; pending?: StudioPending[]; refresh: () => void; readOnly: boolean; inTopic: boolean
}) {
  // 主时间线里冒泡的话题回复都带回复头；话题与详情页仅在回复顶部原消息之外的消息时显示。
  const hasContext = (message: StudioMessage) => !!message.replyPreview && (inTopic ? message.replyPreview.messageId !== rootId : !!message.topicId)
  const byId = new Map(items.map(message => [message.id, message]))
  const notices = new Map<string, StudioPending>(), attached = new Map<string, StudioPending[]>()
  const remaining: StudioPending[] = []
  for (const item of pending) {
    if (byId.has(item.id)) notices.set(item.id, item)
    else if (item.messageId && byId.has(item.messageId)) {
      const group = attached.get(item.messageId) ?? []
      group.push(item)
      attached.set(item.messageId, group)
    } else if (item.state === 'pending') remaining.push(item)
  }
  const card = (item: StudioPending) => <PendingCard key={item.id} item={item} refresh={refresh} />
  // 只有消息之后实际插入的兄弟卡片才断组，替换消息正文的内嵌卡片不改变相邻关系。带回复头的消息总是另起一组。
  const joinsPrevious = items.map((message, index) => {
    const previous = items[index - 1]
    return previous && !attached.has(previous.id) && !hasContext(message) && consecutive(previous, message)
  })
  return <>{items.map((message, index) => {
    const notice = notices.get(message.id), next = joinsPrevious[index + 1]
    const group = joinsPrevious[index] ? next ? 'middle' : 'end' : next ? 'start' : 'single'
    return <Fragment key={message.id}>
      <Message message={message} group={group} showSynced={message.id === latestSyncedId} onPinned={onPinned} replyContext={hasContext(message)}
        quoteRole={message.quote && byId.get(message.quote.messageId)?.role} readOnly={readOnly} inTopic={inTopic}>
        {notice && <PendingCard item={notice} refresh={refresh} inMessage />}
      </Message>
      {attached.get(message.id)?.map(card)}
    </Fragment>
  })}{remaining.map(card)}</>
}

/** 终态一到就从无障碍树移除占位，保留最后一帧淡出；从未活跃的时间线不预留空行。 */
function Working({ phase, role }: { phase?: StudioActivity['phase'] | 'queued'; role: 'leader' | 'assistant' }) {
  const { t } = useStudio()
  const [last, setLast] = useState(phase)
  useEffect(() => {
    if (phase) { setLast(phase); return }
    if (!last) return
    const timer = setTimeout(() => setLast(undefined), 160)
    return () => clearTimeout(timer)
  }, [phase, last])
  const label = phase ?? last
  if (!label) return null
  return <div className="as-working" role="status" aria-hidden={phase ? undefined : true}>
    <div className="as-message" data-role={role}><Avatar role={role} />
      <div className="as-message-column"><div className="as-meta as-byline"><strong>{t(`role.${role}`)}</strong></div>
        <div className="as-bubble-wrap"><div className="as-bubble"><div className="as-meta">
          <span className="as-dot" aria-hidden="true" />{t(`work.${label}`)}</div></div></div>
      </div>
    </div>
  </div>
}

/** 宿主能定位页外的活跃请求；旧宿主未提供该字段时，同样优先展示运行中而非刚排队的请求。 */
function activeWork(page?: StudioResult<'timeline'>) {
  if (page?.activeMessage !== undefined) return page.activeMessage
  return page?.items.findLast(item => item.role === 'user' && item.status === 'running')
    ?? page?.items.findLast(item => item.role === 'user' && item.status === 'queued')
}

/** 旧页固定在服务端游标上，但和最新页一样刷新卡片状态。原消息按 id 读取，不逐页遍历。话题页与详情页复用同一时间线。 */
export function Conversation({ view }: { view: ChatView }) {
  const { t, call, state, open, observe, drafts } = useStudio()
  const { conversationId, topicId, threadRootId, cursors = [] } = view
  const before = cursors.at(-1)
  const main = !topicId && !threadRootId, scope = topicId ?? threadRootId
  // 主时间线是否带话题回复由跨设备偏好决定；旧宿主省略偏好时按默认开启读取。
  const bubbling = main && (state?.uiPreferences?.showTopicRepliesInMain ?? true)
  const query = useMemo(() => createQuery(signal => call('timeline', topicId ? { conversationId, topicId, before }
    : threadRootId ? { conversationId, threadRootId, before } : { conversationId, includeTopics: bubbling, before }, signal), 4000),
  [call, conversationId, topicId, threadRootId, bubbling, before])
  const result = useQuery(query)
  const [activity, setActivity] = useState<{ signal: StudioActivity; snapshot: typeof result.data }>()
  const refreshed = useRef<string>(undefined)
  useEffect(() => observe(event => {
    if (event.conversationId !== undefined && event.conversationId !== conversationId) return
    if (event.kind === 'update') query.reload()
    else if (before === undefined && scope === event.topicId) {
      const snapshot = query.getSnapshot().data, current = activeWork(snapshot)
      // 工作阶段只细化当前请求；快照尚无活跃项时只接受未知消息，不让已结束的请求重新出现。
      if (current ? current.id === event.messageId : !snapshot?.items.some(item => item.id === event.messageId)) setActivity({ signal: event, snapshot })
    } else if (before === undefined && bubbling && event.topicId !== undefined) {
      // 话题内的工作阶段不占用主时间线的占位；冒泡时每个新阶段重读一次，让话题回复及时按时间出现。
      const key = `${event.messageId}:${event.phase}`
      if (refreshed.current !== key) { refreshed.current = key; query.reload() }
    }
  }), [observe, conversationId, scope, bubbling, before, query])
  const current = activeWork(result.data)
  const phase = activity && (current ? current.id === activity.signal.messageId : activity.snapshot === result.data)
    ? activity.signal.phase : current?.status === 'running' ? 'thinking' : current?.status === 'queued' ? 'queued' : undefined
  const role = conversationId === ASSISTANT_CONVERSATION ? 'assistant' : 'leader'
  const next = nextPage(cursors, result.data?.next)
  const scroll = useRef<HTMLDivElement>(null)
  const atBottom = useRef(true)
  useLayoutEffect(() => {
    if (before === undefined && result.data && atBottom.current && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight
  }, [before, result.data, phase])
  const title = chatTitle(t, state, conversationId)
  const project = projectById(state, conversationId)
  const archived = project?.state === 'archived'
  const writable = conversationId === ASSISTANT_CONVERSATION || project?.state === 'active'
  const latestSyncedId = result.data?.items.findLast(item => item.feishuDelivery === 'sent')?.id
  const canCompose = writable && before === undefined
  const addFiles = (files: File[]) => drafts.attach(view, files.map(file => ({ name: file.name,
    load: () => uploadAsset(file, conversationId) })), t('assetLimit'))
  const canDrop = () => canCompose && !drafts.get(view).sending
  // 拖过子元素也会触发进出事件；最后一次离开面板或松手时才撤去提示。
  const depth = useRef(0), [dragging, setDragging] = useState(false)
  return <section className="as-chat" onDragEnter={event => {
    if (!event.dataTransfer.types.includes('Files')) return
    event.preventDefault()
    if (canDrop() && ++depth.current === 1) setDragging(true)
  }} onDragOver={event => {
    if (!event.dataTransfer.types.includes('Files')) return
    event.preventDefault(); event.dataTransfer.dropEffect = canDrop() ? 'copy' : 'none'
  }} onDragLeave={event => {
    if (!event.dataTransfer.types.includes('Files') || !depth.current) return
    if (--depth.current === 0) setDragging(false)
  }} onDrop={event => {
    if (!event.dataTransfer.types.includes('Files')) return
    event.preventDefault(); depth.current = 0; setDragging(false)
    if (canDrop()) void addFiles(Array.from(event.dataTransfer.files))
  }}>
    {dragging && canCompose && <div className="as-drop-overlay" role="status"><strong>{t('assetDropHere')}</strong></div>}
    <PageHeading title={topicId ? t('topic') : threadRootId ? t('threadDetail') : title}
      detail={topicId ? t('topicFrom', { name: title }) : threadRootId ? title
        : archived ? undefined : t(conversationId === ASSISTANT_CONVERSATION ? 'assistantHint' : 'projectHint')}>
      {main && <Button className="as-topics-entry" onClick={() => open({ kind: 'topics', conversationId })}>
        {result.data?.topicCount ? t('topicsCount', { count: result.data.topicCount }) : t('topics')}
      </Button>}
    </PageHeading>
    {project && <ProjectBar project={project} refreshTimeline={query.reload} />}
    <Pager previous={cursors.length ? () => open({ ...view, cursors: cursors.slice(0, -1) }, true) : undefined}
      next={next !== undefined ? () => open({ ...view, cursors: [...cursors, next] }, true) : undefined}
      previousLabel={t('newerMessages')} nextLabel={t('olderMessages')} />
    <div className="as-timeline" aria-label={t('timeline')} role="region" tabIndex={0} ref={scroll} onScroll={event => {
      const node = event.currentTarget
      atBottom.current = node.scrollHeight - node.scrollTop - node.clientHeight < 64
    }}>
      {scope && <TopicRoot conversationId={conversationId} rootId={scope} thread={!topicId} readOnly={!writable} showSynced={latestSyncedId === undefined} />}
      <QueryStatus query={result} reload={query.reload} />
      {result.data && !result.data.items.length && !result.data.pending?.length && <p className="as-empty">{t(!main ? 'emptyTopic' : archived ? 'emptyArchivedChat' : 'emptyChat')}</p>}
      {result.data && <TimelineItems {...result.data} refresh={query.reload} readOnly={!writable} inTopic={!main} rootId={scope}
        latestSyncedId={latestSyncedId} onPinned={receipt => query.reconcile(current => current && { ...current,
          items: current.items.map(message => updateMessageAsset(message, receipt)) })} />}
      {before === undefined && <Working role={role} phase={phase} />}
    </div>
    {archived ? <ArchivedComposer /> : canCompose && <Composer address={view} refresh={query.reload} addFiles={addFiles}
      placeholder={t(topicId ? 'topicComposerPlaceholder' : threadRootId ? 'threadComposerPlaceholder' : 'composerPlaceholder')} />}
  </section>
}

/** 显示引用原文、待办关联消息或其来源；返回时保留来源页的分页位置。 */
export function Original({ conversationId, messageId }: { conversationId: string; messageId: string }) {
  const { t, state, call, open } = useStudio()
  const query = useMemo(() => createQuery(signal => call('message', { conversationId, id: messageId }, signal)), [call, conversationId, messageId])
  const result = useQuery(query)
  const message = result.data
  return <section className="as-detail">
    <PageHeading title={`${t('original')} · ${chatTitle(t, state, conversationId)}`} detail={t('originalHint')} />
    <QueryStatus query={result} reload={query.reload} />
    {message && <>
      <Message message={message} focused onPinned={receipt => query.reconcile(current => current && updateMessageAsset(current, receipt))}
        readOnly={conversationId !== ASSISTANT_CONVERSATION && projectById(state, conversationId)?.state !== 'active'} />
      <Button onClick={() => open({ kind: 'chat', conversationId, topicId: message.topicId }, true)}>
        {t(message.topicId ? 'topic' : 'openConversation')}
      </Button>
    </>}
  </section>
}

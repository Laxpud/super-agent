/** 主时间线、独立话题和跨分页的原消息入口。 */
import { Fragment, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { ASSISTANT_CONVERSATION, STUDIO_TEXT_LIMIT, type StudioActivity, type StudioMessage, type StudioPending, type StudioResult } from '../studio/protocol.ts'
import { Markdown } from './markdown.tsx'
import { PendingCard } from './pending.tsx'
import { addressKey, reference, snippet, type Address } from './drafts.ts'
import { ProjectBar } from './projects.tsx'
import { createQuery, nextPage, useQuery } from './query.ts'
import { Button, chatTitle, FailureNotice, PageHeading, Pager, QueryStatus, SourceButton, Time, projectById, useStudio, type ChatView } from './ui.tsx'

/** 引用不改变收件范围；回复才按原消息的话题发送。 */
function useMessageActions() {
  const { drafts, location, open, back } = useStudio()
  const current = location.view.kind === 'original' ? location.previous?.view : location.view
  const go = (address: Address) => {
    const same = current?.kind === 'chat' && addressKey(address) === addressKey(current)
    if (same && !current.cursors?.length) {
      if (location.view.kind === 'original') back()
      return
    }
    // 在同一对话的旧页选中引用时回到最新页，以便编辑草稿。开启话题保留原页作为返回位置。
    open({ kind: 'chat', ...address }, location.view.kind === 'original' || same)
  }
  return {
    reply(message: StudioMessage) {
      const topicId = message.topicId ?? message.id
      const address = { conversationId: message.conversationId, topicId }
      drafts.edit(address, { reply: message.topicId ? reference(message) : undefined }, true)
      go(address)
    },
    quote(message: StudioMessage) {
      const address = { conversationId: message.conversationId,
        topicId: current?.kind === 'chat' && current.conversationId === message.conversationId ? current.topicId : message.topicId }
      drafts.edit(address, { quote: reference(message) }, true)
      go(address)
    },
  }
}

function QuoteJump({ conversationId, id, text, drafting = false }: {
  conversationId: string; id: string; text: string; drafting?: boolean
}) {
  const { t, open } = useStudio()
  return <button type="button" className="as-quote" onClick={() => open({ kind: 'original', conversationId, messageId: id })}>
    <strong>{t(drafting ? 'quoting' : 'openOriginal')}</strong><span>{snippet(text) || t('noOutput')}</span>
  </button>
}

function Avatar({ role }: { role: StudioMessage['role'] }) {
  return <svg aria-hidden="true" className="as-avatar" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinejoin="round">
    {role === 'user' ? <><circle cx="10" cy="6" r="3" /><path d="M3 17a7 7 0 0 1 14 0" /></>
      : role === 'assistant' ? <><rect x="2" y="6" width="16" height="11" rx="3" /><path d="M10 2v4M6 10v3m8-3v3" /></>
      : <><path d="m2 6 4 3 4-6 4 6 4-3-2 9H4Z" /><path d="M5 18h10" /></>}
  </svg>
}

function Message({ message, inTopic = false, focused = false, readOnly = false, children }: {
  message: StudioMessage; inTopic?: boolean; focused?: boolean; readOnly?: boolean; children?: ReactNode
}) {
  const { t, open } = useStudio()
  const { reply, quote } = useMessageActions()
  const original = useRef<HTMLElement>(null)
  useEffect(() => { if (focused) original.current?.focus() }, [focused, message.id])
  return <article ref={original} className="as-message" data-role={message.role} data-message-id={message.id}
    data-focused={focused || undefined} tabIndex={focused ? -1 : undefined}>
    <header className="as-meta">
      <Avatar role={message.role} />
      <strong>{t(`role.${message.role}`)}</strong>{message.channel === 'feishu' && <span className="as-pill">{t('channel.feishu')}</span>}
      <Time value={message.createdAt} />
    </header>
    {message.quote && <QuoteJump conversationId={message.conversationId} id={message.quote.messageId} text={message.quote.text} />}
    {children ?? (message.text && (message.role === 'user' ? <div className="as-message-text">{message.text}</div> : <Markdown text={message.text} t={t} />))}
    {(message.status || message.feishuDelivery) && <div className="as-meta">
      {message.status && <span className="as-pill" data-tone={message.status === 'failed' ? 'error'
        : message.status === 'interrupted' ? 'warn' : undefined}>{t(`status.${message.status}`)}</span>}
      {message.feishuDelivery && <span className="as-pill" data-tone={message.feishuDelivery === 'unconfirmed' ? 'warn' : undefined}>
        {t(`delivery.${message.feishuDelivery}`)}</span>}
    </div>}
    {message.error && <p className="as-error">{message.error}</p>}
    {!!message.artifacts?.length && <div className="as-artifacts">
      {message.artifacts.map((artifact, index) => <details key={index} className="as-artifact">
        <summary>{artifact.title}</summary>
        <div className="as-artifact-body" tabIndex={0} role="region" aria-label={artifact.title}><Markdown text={artifact.text} t={t} /></div>
        <SourceButton source={artifact.source} />
      </details>)}
    </div>}
    <footer className="as-actions">
      {!readOnly && <><Button onClick={() => quote(message)}>{t('quote')}</Button>
        <Button onClick={() => reply(message)}>{t('reply')}</Button></>}
      {!inTopic && !message.topicId && message.replyCount > 0 && <Button onClick={() => open({ kind: 'chat',
        conversationId: message.conversationId, topicId: message.id })}>
        {message.replyCount === 1 ? t('openTopicOne') : t('openTopic', { count: message.replyCount })}
      </Button>}
      {message.source && <SourceButton source={message.source} />}
    </footer>
  </article>
}

function Composer({ address, refresh }: { address: Address; refresh: () => void }) {
  const { drafts, call, t } = useStudio()
  const draft = useSyncExternalStore(drafts.subscribe, () => drafts.get(address), () => drafts.get(address))
  const inputId = useId()
  const input = useRef<HTMLTextAreaElement>(null)
  useEffect(() => { if (drafts.consumeFocus(address)) input.current?.focus() }, [address, draft.version, drafts])
  return <form className="as-composer" onSubmit={async event => {
    event.preventDefault()
    if (await drafts.send(address, call)) refresh()
  }}>
    {draft.quote && <div className="as-reference">
      <QuoteJump conversationId={address.conversationId} id={draft.quote.id} text={draft.quote.text} drafting />
      <Button onClick={() => drafts.edit(address, { quote: undefined })}>{t('removeQuote')}</Button>
    </div>}
    {draft.reply && <div className="as-reference as-meta">
      <span>{t('replyingTo')}: {draft.reply.text}</span>
      <Button onClick={() => drafts.edit(address, { reply: undefined })}>{t('clearReply')}</Button>
    </div>}
    {draft.failure !== undefined && <FailureNotice failure={draft.failure} summary={t('sendFailed')} />}
    <label htmlFor={inputId} className="as-meta">{t('composer')}</label>
    <textarea ref={input} id={inputId} placeholder={t('composerPlaceholder')} rows={2} maxLength={STUDIO_TEXT_LIMIT}
      value={draft.text} onChange={event => drafts.edit(address, { text: event.currentTarget.value })} />
    <div className="as-actions as-end"><Button type="submit" primary disabled={draft.sending || !draft.text.trim()}>
      {t(draft.sending ? 'sending' : 'send')}</Button></div>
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

function TopicRoot({ conversationId, topicId, readOnly }: Required<Address> & { readOnly: boolean }) {
  const { call, t } = useStudio()
  const query = useMemo(() => createQuery(signal => call('message', { conversationId, id: topicId }, signal)), [call, conversationId, topicId])
  const result = useQuery(query)
  return <section className="as-topic-root" aria-label={t('topicRoot')}>
    <p className="as-meta">{t('topicRoot')}</p>
    <QueryStatus query={result} reload={query.reload} />
    {result.data && <Message message={result.data} readOnly={readOnly} inTopic />}
  </section>
}

/** 本页锚点保留待办及其决定：优先替换通知正文，否则挂在来源消息下。只有仍待处理的无锚点项留在输入框之前。 */
function TimelineItems({ items, pending = [], refresh, readOnly, inTopic }: {
  items: StudioMessage[]; pending?: StudioPending[]; refresh: () => void; readOnly: boolean; inTopic: boolean
}) {
  const ids = new Set(items.map(message => message.id))
  const notices = new Map<string, StudioPending>(), attached = new Map<string, StudioPending[]>()
  const remaining: StudioPending[] = []
  for (const item of pending) {
    if (ids.has(item.id)) notices.set(item.id, item)
    else if (item.messageId && ids.has(item.messageId)) {
      const group = attached.get(item.messageId) ?? []
      group.push(item)
      attached.set(item.messageId, group)
    } else if (item.state === 'pending') remaining.push(item)
  }
  const card = (item: StudioPending) => <PendingCard key={item.id} item={item} refresh={refresh} />
  return <>{items.map(message => {
    const notice = notices.get(message.id)
    return <Fragment key={message.id}>
      <Message message={message} readOnly={readOnly} inTopic={inTopic}>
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
    <div className="as-message" data-role={role}><div className="as-meta"><Avatar role={role} /><strong>{t(`role.${role}`)}</strong>
      <span className="as-dot" aria-hidden="true" />{t(`work.${label}`)}</div></div>
  </div>
}

/** 宿主能定位页外的活跃请求；旧宿主未提供该字段时，同样优先展示运行中而非刚排队的请求。 */
function activeWork(page?: StudioResult<'timeline'>) {
  if (page?.activeMessage !== undefined) return page.activeMessage
  return page?.items.findLast(item => item.role === 'user' && item.status === 'running')
    ?? page?.items.findLast(item => item.role === 'user' && item.status === 'queued')
}

/** 旧页固定在服务端游标上，但和最新页一样刷新卡片状态。原消息按 id 读取，不逐页遍历。 */
export function Conversation({ view }: { view: ChatView }) {
  const { t, call, state, open, observe } = useStudio()
  const { conversationId, topicId, cursors = [] } = view
  const before = cursors.at(-1)
  const query = useMemo(() => createQuery(signal => call('timeline', { conversationId, topicId, before }, signal), 4000), [call, conversationId, topicId, before])
  const result = useQuery(query)
  const [activity, setActivity] = useState<{ signal: StudioActivity; snapshot: typeof result.data }>()
  useEffect(() => observe(event => {
    if (event.conversationId !== undefined && event.conversationId !== conversationId) return
    if (event.kind === 'update') query.reload()
    else if (before === undefined && topicId === event.topicId) {
      const snapshot = query.getSnapshot().data, current = activeWork(snapshot)
      // 工作阶段只细化当前请求；快照尚无活跃项时只接受未知消息，不让已结束的请求重新出现。
      if (current ? current.id === event.messageId : !snapshot?.items.some(item => item.id === event.messageId)) setActivity({ signal: event, snapshot })
    }
  }), [observe, conversationId, topicId, before, query])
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
  return <section className="as-chat">
    <PageHeading title={topicId ? `${title} · ${t('topic')}` : title}
      detail={topicId || archived ? undefined : t(conversationId === ASSISTANT_CONVERSATION ? 'assistantHint' : 'projectHint')} />
    {project && <ProjectBar project={project} refreshTimeline={query.reload} />}
    <Pager previous={cursors.length ? () => open({ ...view, cursors: cursors.slice(0, -1) }, true) : undefined}
      next={next !== undefined ? () => open({ ...view, cursors: [...cursors, next] }, true) : undefined}
      previousLabel={t('newerMessages')} nextLabel={t('olderMessages')} />
    <div className="as-timeline" aria-label={t('timeline')} role="region" tabIndex={0} ref={scroll} onScroll={event => {
      const node = event.currentTarget
      atBottom.current = node.scrollHeight - node.scrollTop - node.clientHeight < 64
    }}>
      {topicId && <TopicRoot conversationId={conversationId} topicId={topicId} readOnly={!writable} />}
      <QueryStatus query={result} reload={query.reload} />
      {result.data && !result.data.items.length && !result.data.pending?.length && <p className="as-empty">{t(topicId ? 'emptyTopic' : archived ? 'emptyArchivedChat' : 'emptyChat')}</p>}
      {result.data && <TimelineItems {...result.data} refresh={query.reload} readOnly={!writable} inTopic={topicId !== undefined} />}
      {before === undefined && <Working role={role} phase={phase} />}
    </div>
    {archived ? <ArchivedComposer /> : before === undefined && writable && <Composer address={view} refresh={query.reload} />}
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
      <Message message={message} focused readOnly={conversationId !== ASSISTANT_CONVERSATION && projectById(state, conversationId)?.state !== 'active'} />
      <Button onClick={() => open({ kind: 'chat', conversationId, topicId: message.topicId }, true)}>
        {t(message.topicId ? 'topic' : 'openConversation')}
      </Button>
    </>}
  </section>
}

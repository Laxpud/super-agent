/** 待处理事项只对仍有效的明确选项或文本开放回答。 */
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { GUARD_PENDING_CHOICES, GUARD_PENDING_PREFIX, type StudioPending } from '../studio/protocol.ts'
import { StudioApiError } from './api.ts'
import { createQuery, nextPage, useQuery } from './query.ts'
import { Button, chatTitle, FailureNotice, PageHeading, Pager, QueryStatus, Time, useStudio } from './ui.tsx'

/** resolved 只表示已处理；只有实际批准或答复的徽标使用成功色。 */
function pendingBadge(item: StudioPending, guard: boolean) {
  if (item.state === 'expired') return { state: 'expired', tone: 'neutral' } as const
  if (item.state === 'pending') return { state: item.kind === 'confirmation' ? 'awaitingConfirmation' : 'pending', tone: 'info' } as const
  if (guard) return { state: item.answer === GUARD_PENDING_CHOICES[0] ? 'taskCancelled' : 'waitCleared', tone: 'neutral' } as const
  if (item.kind !== 'confirmation') return { state: 'answered', tone: 'success' } as const
  if (item.answer !== undefined && item.answer === item.options[0]) return { state: 'approved', tone: 'success' } as const
  return { state: item.answer?.startsWith('取消') ? 'cancelled' : 'rejected', tone: 'neutral' } as const
}

export function PendingCard({ item: snapshot, refresh, onAnswered, inMessage = false }: {
  item: StudioPending; refresh: () => void; onAnswered?: () => void; inMessage?: boolean
}) {
  const { t, state, open, call, reloadState } = useStudio()
  // 同一事项的写入回执优先于滞后的轮询结果，不能再次开放已经处理的选择。
  const [receipt, setReceipt] = useState<StudioPending>()
  const item = snapshot.state === 'pending' ? receipt ?? snapshot : snapshot
  const [text, setText] = useState('')
  const [failure, setFailure] = useState<unknown>()
  const [busy, setBusy] = useState(false)
  const running = useRef(false)
  const inputId = useId()
  const blocked = item.kind === 'blocked'
  const guard = item.id.startsWith(GUARD_PENDING_PREFIX)
  const badge = pendingBadge(item, guard)
  const answer = async (value: string) => {
    if (running.current || item.state !== 'pending' || !value.trim()) return
    running.current = true
    setBusy(true)
    setFailure(undefined)
    try {
      const result = await call('answer', { id: item.id, value })
      if (result.id !== item.id || result.state !== 'resolved') throw new StudioApiError('badResponse', 200)
      setReceipt(result)
      onAnswered?.()
      setText('')
    } catch (error) {
      setFailure(error)
    } finally {
      // 写入失败也可能是飞书已经处理。保留草稿，同时刷新当前页和全局徽标。
      refresh()
      reloadState()
      running.current = false
      setBusy(false)
    }
  }
  function source() {
    if (item.messageId) open({ kind: 'original', conversationId: item.conversationId, messageId: item.messageId })
    else if (item.recordSessionId) open({ kind: 'record', sessionId: item.recordSessionId })
    else open({ kind: 'chat', conversationId: item.conversationId, topicId: item.topicId })
  }
  const Container = inMessage ? 'section' : 'article'
  return <Container className={inMessage ? 'as-fields as-pending-item' : 'as-card as-pending-item'} data-pending-id={item.id}>
    <div className="as-meta">
      <span className="as-pill">{t(`pendingKind.${item.kind}`)}</span>
      <span className="as-pill as-pending-badge" data-state={badge.state} data-tone={badge.tone}>{t(`pendingState.${badge.state}`)}</span>
      {!inMessage && <Time value={item.createdAt} />}
    </div>
    <h3>{item.title}</h3>
    <div className="as-meta">
      <strong>{chatTitle(t, state, item.conversationId)}</strong><span>{t('requester', { name: item.requester })}</span>
      {item.taskId && <span>{t('task', { id: item.taskId })}</span>}
    </div>
    {item.detail && <p className="as-message-text">{item.detail}</p>}
    {item.guardSummary && <div className="as-warning"><strong>{t('guardRiskSummary')}</strong>
      <p className="as-message-text">{item.guardSummary}</p></div>}
    <div className="as-actions">
      <Button onClick={source}>{t(item.messageId || item.recordSessionId ? 'source' : item.topicId ? 'topic' : 'openConversation')}</Button>
      {item.state === 'pending' && <span className="as-pill" data-tone={item.kind !== 'confirmation' && item.mobile === 'unsupported' ? 'warn' : undefined}>
        {t(guard ? 'guardDecisionText' : item.kind === 'confirmation' ? 'decisionText' : `mobile.${item.mobile}`)}</span>}
    </div>
    {failure !== undefined && <FailureNotice failure={failure} />}
    {item.state === 'pending' ? <>
      {!!item.options.length && <div className="as-actions">
        {item.options.map(value => <Button key={value} disabled={busy} onClick={() => void answer(value)}>{value}</Button>)}
      </div>}
      {item.acceptsText && <form className="as-fields" onSubmit={event => { event.preventDefault(); void answer(text) }}>
        <label htmlFor={inputId}>{t(blocked ? 'unblockLabel' : 'answerLabel')}</label>
        {blocked && <p id={`${inputId}-help`} className="as-muted">{t('unblockHint')}</p>}
        <textarea id={inputId} rows={2} value={text} disabled={busy} maxLength={blocked ? 1_000 : 4_000} aria-describedby={blocked ? `${inputId}-help` : undefined}
          onChange={event => setText(event.currentTarget.value)} />
        <div className="as-actions"><Button type="submit" primary disabled={busy || !text.trim()}>{t(busy ? 'answering' : blocked ? 'unblockAction' : 'answer')}</Button></div>
      </form>}
      {busy && !item.acceptsText && <p className="as-muted" role="status">{t('answering')}</p>}
    </> : item.state === 'resolved' && <div className="as-fields">
      {item.answer && <p className="as-message-text">{item.answer}</p>}
      {item.answeredBy && <p className="as-meta">{t(`answerFrom.${item.answeredBy}`)}</p>}
    </div>}
  </Container>
}

export function Pending({ cursors = [] }: { cursors?: number[] }) {
  const { t, call, open, observe } = useStudio()
  const before = cursors.at(-1)
  const query = useMemo(() => createQuery(signal => call('pending', { before }, signal), before === undefined ? 4000 : undefined), [call, before])
  const result = useQuery(query)
  useEffect(() => observe(event => { if (event.kind === 'update') query.reload() }), [observe, query])
  const next = nextPage(cursors, result.data?.next)
  const [answered, setAnswered] = useState(false)
  return <section className="as-detail">
    <PageHeading title={t('pending')} detail={t('pendingIntro')} />
    <Pager previous={cursors.length ? () => open({ kind: 'pending', cursors: cursors.slice(0, -1) }, true) : undefined}
      next={next !== undefined ? () => open({ kind: 'pending', cursors: [...cursors, next] }, true) : undefined}
      previousLabel={t('newerItems')} nextLabel={t('olderItems')} />
    <QueryStatus query={result} reload={query.reload} />
    {answered && <p className="as-success" role="status">{t('answerSaved')}</p>}
    {result.data && !result.data.items.length && <p className="as-empty">{t('emptyPending')}</p>}
    {result.data?.items.map(item => <PendingCard key={item.id} item={item} refresh={query.reload} onAnswered={() => setAnswered(true)} />)}
  </section>
}

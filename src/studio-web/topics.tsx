/** 对话内的话题列表：按最近回复倒序，只是进入话题页的入口，不改变时间线的收件范围。 */
import { useEffect, useMemo } from 'react'
import type { StudioTopicSummary } from '../studio/protocol.ts'
import { snippet } from './drafts.ts'
import { createQuery, nextPage, useQuery } from './query.ts'
import { chatTitle, PageHeading, Pager, QueryStatus, Time, useStudio, type TopicsView } from './ui.tsx'

function TopicRow({ item }: { item: StudioTopicSummary }) {
  const { t, open } = useStudio()
  const { root, latestReply } = item
  return <li>
    <button type="button" className="as-topic-row" onClick={() => open({ kind: 'chat', conversationId: item.conversationId, topicId: item.topicId })}>
      <span className="as-meta as-topic-row-head">
        <strong>{t(`role.${root.role}`)}</strong><Time value={root.createdAt} />
        {item.hasActive && <span className="as-pill" data-tone="success">{t('topicState.active')}</span>}
        {item.hasPending && <span className="as-pill" data-tone="warn">{t('topicState.pending')}</span>}
      </span>
      <span className="as-topic-row-root">{snippet(root.text, 140) || t('noOutput')}</span>
      <span className="as-topic-row-latest">
        <strong>{t(`role.${latestReply.role}`)}</strong>: {snippet(latestReply.text, 120) || t('noOutput')}
      </span>
      <span className="as-meta as-topic-row-foot">
        <span>{item.replyCount === 1 ? t('topicRepliesOne') : t('topicReplies', { count: item.replyCount })}</span>
        <Time value={item.lastActivityAt} />
      </span>
    </button>
  </li>
}

export function Topics({ view }: { view: TopicsView }) {
  const { t, call, state, open, observe } = useStudio()
  const { conversationId, cursors = [] } = view
  const before = cursors.at(-1)
  const query = useMemo(() => createQuery(signal => call('topics', { conversationId, before }, signal)), [call, conversationId, before])
  const result = useQuery(query)
  // 新回复会改变排序与状态徽标，跟随本对话的更新重读当前页。
  useEffect(() => observe(event => {
    if (event.kind === 'update' && (!event.conversationId || event.conversationId === conversationId)) query.reload()
  }), [observe, conversationId, query])
  const next = nextPage(cursors, result.data?.next)
  const title = chatTitle(t, state, conversationId)
  return <section className="as-detail as-topics">
    <PageHeading title={t('topics')} detail={result.data ? t('topicsHint', { name: title, count: result.data.total }) : title} />
    <Pager previous={cursors.length ? () => open({ ...view, cursors: cursors.slice(0, -1) }, true) : undefined}
      next={next !== undefined ? () => open({ ...view, cursors: [...cursors, next] }, true) : undefined}
      previousLabel={t('newerTopics')} nextLabel={t('olderTopics')} />
    <QueryStatus query={result} reload={query.reload} />
    {result.data && !result.data.items.length && <p className="as-empty">{t('emptyTopics')}</p>}
    {!!result.data?.items.length && <ul className="as-topic-list" aria-label={t('topicList')}>
      {result.data.items.map(item => <TopicRow key={item.topicId} item={item} />)}
    </ul>}
  </section>
}

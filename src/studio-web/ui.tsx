/** Studio 子页共用的路由、作用域和主题化控件。 */
import { createContext, useContext, useEffect, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from 'react'
import { ASSISTANT_CONVERSATION, type StudioEvent, type StudioProjectSummary, type StudioSource, type StudioState, type StudioTaskScope } from '../studio/protocol.ts'
import { failureText, type StudioCall } from './api.ts'
import type { Address, Drafts } from './drafts.ts'
import type { T } from './locales.ts'
import type { QuerySnapshot } from './query.ts'
import type { SettingsSection } from './settings-fields.tsx'

/** threadRootId 打开某条消息的回复详情页，topicId 打开话题页；两者都缺省时是主时间线。 */
export interface ChatView extends Address { kind: 'chat'; cursors?: number[] }
export interface TopicsView { kind: 'topics'; conversationId: string; cursors?: number[] }
export interface TasksView { kind: 'tasks'; scope?: StudioTaskScope; conversationId?: string; pageCount?: number; taskId?: string }
export interface PreferencesView { kind: 'preferences'; projectId?: string; scope?: 'project' }
export type StudioView = ChatView | TopicsView | TasksView | PreferencesView
  | { kind: 'original'; conversationId: string; messageId: string }
  | { kind: 'pending'; cursors?: number[] }
  | { kind: 'records'; query?: string; cursors?: number[] }
  | { kind: 'record'; sessionId: string; focusSeq?: number; cursors?: number[] }
  | { kind: 'settings'; section?: SettingsSection }
interface Location { view: StudioView; previous?: Location }

interface StudioFace {
  t: T
  dates: Intl.DateTimeFormat
  call: StudioCall
  state?: StudioState
  observe: (listener: (event: StudioEvent) => void) => () => void
  reloadState: () => void
  applyProject: (project: StudioProjectSummary) => void
  drafts: Drafts
  location: Location
  open: (view: StudioView, replace?: boolean) => void
  back: () => void
}
export const StudioContext = createContext<StudioFace | undefined>(undefined)
export function useStudio() {
  const face = useContext(StudioContext)
  if (!face) throw new Error('Studio view rendered outside Agent Studio')
  return face
}

export function projectById(state: StudioState | undefined, id: string) {
  return state?.projects.find(project => project.id === id) ?? state?.archivedProjects?.find(project => project.id === id)
}

export function chatTitle(t: T, state: StudioState | undefined, id: string): string {
  return id === ASSISTANT_CONVERSATION ? t('assistant') : projectById(state, id)?.name ?? t('unknownProject')
}

/** 写入只响应明确操作；防止连续点击重复提交，失败后保留调用方的表单内容。 */
export function useAction() {
  const running = useRef(false)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<unknown>()
  return {
    busy, failure, clear: () => setFailure(undefined),
    async run(action: () => Promise<void>) {
      if (running.current) return false
      running.current = true
      setBusy(true)
      setFailure(undefined)
      try { await action(); return true } catch (error) { setFailure(error); return false }
      finally { running.current = false; setBusy(false) }
    },
  }
}

export function Button({ primary, className, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { primary?: boolean }) {
  return <button type="button" className={`as-button${primary ? ' as-primary' : ''}${className ? ` ${className}` : ''}`} {...props} />
}

/** 局域网 HTTP 或剪贴板权限受限时，提供可选中的原值供手动复制。 */
export function CopyTechId({ value }: { value: string }) {
  const { t } = useStudio()
  const [status, setStatus] = useState<'copied' | 'manualCopy'>()
  useEffect(() => {
    if (status !== 'copied') return
    const timer = setTimeout(() => setStatus(undefined), 1800)
    return () => clearTimeout(timer)
  }, [status])
  const copy = async () => {
    try { await navigator.clipboard.writeText(value); setStatus('copied') }
    catch { setStatus('manualCopy') }
  }
  return <>
    <Button className="as-copy-id" aria-live="polite" onClick={() => void copy()}>{t(status === 'copied' ? 'copied' : 'copyTechId')}</Button>
    {status === 'manualCopy' && <label className="as-setting-field">{t('manualCopy')}
      <input readOnly value={value} onFocus={event => event.currentTarget.select()} />
    </label>}
  </>
}

export function TechDetails({ fields }: { fields: Record<string, string | null | undefined> }) {
  const { t } = useStudio()
  return <details className="as-tech as-muted">
    <summary>{t('techDetails')}</summary>
    <dl className="as-facts">{Object.entries(fields).map(([label, value]) => value && <div key={label}>
      <dt>{label}</dt><dd><code>{value}</code><CopyTechId key={value} value={value} /></dd>
    </div>)}</dl>
  </details>
}

export function PageHeading({ title, detail, children, back = true, focusKey }: {
  title: string; detail?: string; children?: ReactNode; back?: boolean; focusKey?: string
}) {
  const studio = useStudio()
  const heading = useRef<HTMLHeadingElement>(null)
  const focus = focusKey ?? studio.location.view
  // 子页替换后为键盘和读屏用户提供定位点；普通轮询与同页按钮不得抢走焦点。
  useEffect(() => { heading.current?.focus() }, [focus])
  return <header className="as-view-heading">
    {back && studio.location.previous && <Button className="as-back" onClick={studio.back}>
      <span aria-hidden="true">←</span> {studio.t('back')}
    </Button>}
    <div className="as-heading-copy"><h2 ref={heading} tabIndex={-1}>{title}</h2>{detail && <p>{detail}</p>}</div>
    {children}
  </header>
}

export function FailureNotice({ failure, retry, summary }: { failure: unknown; retry?: () => void; summary?: string }) {
  const { t } = useStudio()
  return <div className="as-error" role="alert">
    <span>{summary && <strong>{summary} </strong>}{failureText(t, failure)}</span>
    {retry && <Button onClick={retry}>{t('retry')}</Button>}
  </div>
}

export function QueryStatus<T>({ query, reload }: { query: QuerySnapshot<T>; reload: () => void }) {
  const { t } = useStudio()
  if (query.failure !== undefined) return <FailureNotice failure={query.failure} retry={reload} />
  if (query.data === undefined) return <p className="as-muted" role="status">{t('loading')}</p>
  return null
}

export function Time({ value }: { value: number | string }) {
  const { dates } = useStudio()
  const date = new Date(value)
  return Number.isFinite(date.getTime()) ? <time dateTime={date.toISOString()}>{dates.format(date)}</time> : null
}

export function SourceButton({ source }: { source: StudioSource }) {
  const { open, t } = useStudio()
  return <Button onClick={() => open({ kind: 'record', sessionId: source.sessionId, focusSeq: source.eventSeq })}>{t('source')}</Button>
}

export function Pager({ previous, next, previousLabel, nextLabel }: {
  previous?: () => void; next?: () => void; previousLabel: string; nextLabel: string
}) {
  if (!previous && !next) return null
  return <div className="as-pager">
    {previous && <Button onClick={previous}>{previousLabel}</Button>}
    {next && <Button onClick={next}>{nextLabel}</Button>}
  </div>
}

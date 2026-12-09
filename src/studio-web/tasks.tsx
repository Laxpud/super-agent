/** 任务账本以对话和生命周期筛选；宿主收据与原请求和交付正文分开展示。 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ASSISTANT_CONVERSATION, isStudioTaskActive, type StudioCheckResult, type StudioConsultation, type StudioPage, type StudioTaskConcurrencySummary, type StudioTaskScope, type StudioTaskSummary } from '../studio/protocol.ts'
import { AssetCard } from './assets.tsx'
import { StudioApiError } from './api.ts'
import { snippet } from './drafts.ts'
import { GuardAudits } from './guard-audits.tsx'
import { createQuery, nextPage, useQuery, type StudioQuery } from './query.ts'
import { Button, FailureNotice, PageHeading, QueryStatus, Time, projectById, useAction, useStudio, type TasksView } from './ui.tsx'

const scopes = ['all', 'active', 'terminal'] as const satisfies readonly StudioTaskScope[]
type TaskListItem = Pick<StudioTaskSummary, 'taskId' | 'title' | 'status' | 'requestText' | 'projectId' | 'projectName' | 'permission' | 'updatedAt' | 'workspacePath' | 'authorizationVersion'>
const inScope = (task: TaskListItem, scope: StudioTaskScope): boolean => scope === 'all' || isStudioTaskActive(task.status) === (scope === 'active')

function TaskStatus({ status }: { status: StudioTaskSummary['status'] }) {
  const { t } = useStudio()
  const tone = status === 'blocked' || status === 'waiting_approval' || status === 'interrupted' ? 'warn'
    : status === 'delivered' ? 'success' : undefined
  return <span className="as-pill" data-tone={tone}><span className="as-dot" aria-hidden="true" />{t(`taskStatus.${status}`)}</span>
}

function ProjectName({ task }: { task: TaskListItem }) {
  const { t, state } = useStudio()
  return task.projectId ? task.projectName ?? projectById(state, task.projectId)?.name ?? task.projectId : t('unassignedProject')
}

function TaskRow({ task, selected, choose }: { task: TaskListItem; selected: boolean; choose: () => void }) {
  const { t } = useStudio()
  return <button className="as-record-row as-task-row" type="button" aria-pressed={selected} onClick={choose}>
    <span className="as-task-row-title"><strong>{task.title || t('task', { id: task.taskId })}</strong><TaskStatus status={task.status} /></span>
    {task.requestText && <span className="as-task-snippet">{snippet(task.requestText)}</span>}
    <span className="as-meta"><strong><ProjectName task={task} /></strong><span>{t(`permission.${task.permission}`)}</span>
      <Time value={task.updatedAt} /></span>
    <span className="as-muted">{task.workspacePath ?? t('noWorkspace')}</span>
  </button>
}

function CheckStatus({ status }: { status: StudioCheckResult['overallCheckStatus'] }) {
  const { t } = useStudio()
  return <span className="as-pill" data-tone={status === 'passed' ? 'success' : status === 'failed' ? 'error' : undefined}>
    <span className="as-dot" aria-hidden="true" />{t(`checkStatus.${status}`)}</span>
}

function CheckReceipt({ value }: { value: StudioTaskSummary['checkResult'] }) {
  const { t } = useStudio()
  return <section className="as-fields as-task-section">
    <h4>{t('checkReceipt')}</h4>
    {value === null ? <p className="as-muted">{t('noReceipt')}</p> : typeof value === 'string'
      ? <p className="as-message-text">{value}</p> : <>
        <div className="as-meta">{t('overallCheckStatus')} <CheckStatus status={value.overallCheckStatus} /></div>
        <strong>{t('changedFiles')}</strong>
        {value.changedFiles.length ? <ul className="as-task-files">{value.changedFiles.map((file, index) => <li key={index}>
          <code>{file.path}</code> <span className="as-muted">{t(`fileAction.${file.action}`)}</span>
        </li>)}</ul> : <p className="as-muted">{t('noChangedFiles')}</p>}
        {!!value.omittedChangedFiles && <p className="as-muted">{t('omittedFiles', { count: value.omittedChangedFiles })}</p>}
        <strong>{t('commandChecks')}</strong>
        {!value.checks.length && <p className="as-muted">{t('noChecks')}</p>}
        {value.checks.map((check, index) => <details key={index} className="as-artifact">
          <summary><code>{check.command}</code> <CheckStatus status={check.status} />
            <span className="as-muted"> {t('checkExitCode', { code: check.exitCode ?? t('unknownValue') })}</span></summary>
          <div className="as-meta">
            <span>{t('checkWorkdir')}: <code>{check.workdir}</code></span>
            {check.signal && <span>{t('checkSignal', { signal: check.signal })}</span>}
            {check.timedOut && <span>{t('checkTimedOut')}</span>}
            {check.aborted && <span>{t('checkAborted')}</span>}
          </div>
          <pre className="as-message-text as-check-output" tabIndex={0} aria-label={t('checkOutput')}>{check.output || t('noOutput')}</pre>
        </details>)}
        {!!value.omittedChecks && <p className="as-muted">{t('omittedChecks', { count: value.omittedChecks })}</p>}
      </>}
  </section>
}

function ShortCommit({ sha }: { sha: string }) {
  return <code title={sha} aria-label={sha}>{sha.slice(0, 8)}</code>
}

function ConcurrencyReceipt({ value, patchName, focusPatch }: {
  value: StudioTaskConcurrencySummary; patchName?: string; focusPatch: () => void
}) {
  const { t } = useStudio()
  if (value.mode === 'dir-lock') return value.waitingOnTaskId && <p><span className="as-pill" data-tone="warn">
    {t('waitingOnWriter', { id: value.waitingOnTaskId })}</span></p>
  const { mergeStatus, mergeCommit, conflictReason, conflictFiles } = value
  const tone = mergeStatus === 'conflict' ? 'error' : mergeStatus === 'merged' ? 'success'
    : mergeStatus === 'aborted' || mergeStatus === 'kept_branch' ? 'warn' : undefined
  return <section className="as-fields as-task-section" aria-label={t('concurrencyTitle')}>
    <div className="as-task-row-title"><h4>{t('concurrencyTitle')}</h4>
      {mergeStatus && <span className="as-pill" data-tone={tone}><span className="as-dot" aria-hidden="true" />{t(`mergeStatus.${mergeStatus}`)}</span>}</div>
    <dl className="as-facts">
      {value.branchName && <div><dt>{t('taskBranch')}</dt><dd><code>{value.branchName}</code></dd></div>}
      {value.mergeMode && <div><dt>{t('gitConcurrentMergeMode')}</dt><dd><code>{value.mergeMode}</code></dd></div>}
      {value.targetBranch && <div><dt>{t('targetBranch')}</dt><dd><code>{value.targetBranch}</code></dd></div>}
      {value.baseCommit && <div><dt>{t('baseCommit')}</dt><dd><ShortCommit sha={value.baseCommit} /></dd></div>}
      {mergeStatus === 'merged' && mergeCommit && <div><dt>{t('mergeCommit')}</dt><dd><ShortCommit sha={mergeCommit} /></dd></div>}
    </dl>
    {mergeStatus === 'conflict' && <>
      {conflictReason && <p className="as-message-text"><strong>{t('conflictReason')}: </strong>{conflictReason}</p>}
      {!!conflictFiles?.length && <><strong>{t('conflictFiles')}</strong><ul className="as-task-files">
        {conflictFiles.map(path => <li key={path}><code>{path}</code></li>)}</ul></>}
    </>}
    {value.patchAssetId && <div className="as-actions">{patchName
      ? <Button onClick={focusPatch}>{t('viewTaskPatch', { name: patchName })}</Button>
      : <span className="as-pill">{t('taskPatch')}: <code>{value.patchAssetId}</code></span>}</div>}
  </section>
}

function ConsultationList({ entries }: { entries: StudioConsultation[] }) {
  const { t, open } = useStudio()
  return <>{entries.map(item => <details key={item.consultationId} className="as-artifact"><summary>{item.question}</summary>
    <p className="as-message-text">{item.adviceText}</p><div className="as-meta"><Time value={item.createdAt} />
      <span>{t(`role.${item.requesterRole}`)} · {item.model.provider} / {item.model.model} {item.model.reasoningEffort}</span>
      <Button onClick={() => open({ kind: 'record', sessionId: item.advisorSessionId })}>{t('source')}</Button></div>
  </details>)}</>
}

function ConsultationPage({ conversationId, taskId, before }: { conversationId: string; taskId?: string; before?: number }) {
  const { call, t } = useStudio()
  const query = useMemo(() => createQuery(signal => call('consultations', { conversationId, taskId, before }, signal)), [call, conversationId, taskId, before])
  const result = useQuery(query)
  return <><QueryStatus query={result} reload={query.reload} />{result.data && <><ConsultationList entries={result.data.items} />
    {!result.data.items.length && <p className="as-muted">{t('noConsultations')}</p>}
    {result.data.next && <MoreConsultations conversationId={conversationId} taskId={taskId} before={result.data.next} />}</>}</>
}
function MoreConsultations(props: { conversationId: string; taskId?: string; before?: number }) {
  const { t } = useStudio(), [expanded, setExpanded] = useState(false)
  return expanded ? <ConsultationPage {...props} /> : <Button onClick={() => setExpanded(true)}>{t(props.before ? 'olderItems' : 'consultations')}</Button>
}

function TaskDetail({ taskId, close, updated, stopped, refresh }: {
  taskId: string; close: () => void; updated: (task: StudioTaskSummary) => void; stopped: (task: StudioTaskSummary) => void; refresh: () => void
}) {
  const { t, call, open } = useStudio()
  const query = useMemo(() => createQuery(async signal => {
    const task = await call('task', { taskId }, signal)
    if (task.taskId !== taskId) throw new StudioApiError('badResponse', 200)
    return task
  }, 4000), [call, taskId])
  const result = useQuery(query)
  const action = useAction()
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => { heading.current?.focus() }, [])
  const task = result.data
  // 收据从资产 ID 定位补丁卡片；跳转只移动焦点，不下载文件或改变宿主页面地址。
  const patchCard = useRef<HTMLDivElement>(null)
  const patchId = task?.concurrency?.mode === 'git-worktree' ? task.concurrency.patchAssetId : undefined
  const patch = patchId ? task?.outputs?.find(asset => asset.assetId === patchId) : undefined
  useEffect(() => { if (task) updated(task) }, [task, updated])
  const sourceId = task?.workerSessionId || task?.sourceSessionId
  const focusSeq = task?.source?.sessionId === sourceId ? task?.source?.eventSeq : undefined
  const stop = () => action.run(async () => {
    try {
      const receipt = await call('stopTask', { taskId })
      if (receipt.taskId !== taskId || isStudioTaskActive(receipt.status)) throw new StudioApiError('badResponse', 200)
      query.reconcile(() => receipt)
      stopped(receipt)
    } catch (error) {
      // 另一个入口可能已经停止或交付任务；读取当前状态，不重发停止请求。
      query.reload()
      refresh()
      throw error
    }
  })
  return <article className="as-card as-task-detail" aria-label={t('taskDetails')}>
    <header className="as-task-row-title"><h3 ref={heading} tabIndex={-1}>{task?.title || t('taskDetails')}</h3>
      <Button onClick={close}>{t('closeDetails')}</Button></header>
    <QueryStatus query={result} reload={query.reload} />
    {action.failure !== undefined && <FailureNotice failure={action.failure} />}
    {task && <>
      <dl className="as-facts">
        <div><dt>{t('taskId')}</dt><dd><code>{task.taskId}</code></dd></div>
        <div><dt>{t('owningProject')}</dt><dd><ProjectName task={task} /></dd></div>
        <div><dt>{t('taskOwner')}</dt><dd>{t(task.projectId ? 'taskProjectLeader' : 'assistant')}</dd></div>
        <div><dt>{t('taskExecutor')}</dt><dd>{task.workerSessionId
          ? <>{t('taskWorker')} <code>{task.workerSessionId}</code></> : t('taskExecutorUnassigned')}</dd></div>
        <div><dt>{t('projectWorkspace')}</dt><dd><code>{task.workspacePath ?? t('noWorkspace')}</code></dd></div>
        <div><dt>{t('taskPermission')}</dt><dd>{t(`permission.${task.permission}`)} <code>{task.permission}</code></dd></div>
        <div><dt>{t('authorizationVersion')}</dt><dd>{task.authorizationVersion}</dd></div>
        {task.model && <div><dt>{t('taskRoute')}</dt><dd>{task.routeId ?? t('useDefault')} · <code>{task.model.provider} / {task.model.model} {task.model.reasoningEffort}</code></dd></div>}
        {!!task.failureStreak && <div><dt>{t('failureStreak')}</dt><dd>{task.failureStreak}</dd></div>}
        <div><dt>{t('taskState')}</dt><dd><TaskStatus status={task.status} /></dd></div>
        <div><dt>{t('updatedAt')}</dt><dd><Time value={task.updatedAt} /></dd></div>
      </dl>
      <div className="as-actions">
        {sourceId && <Button onClick={() => open({ kind: 'record', sessionId: sourceId, focusSeq })}>{t('source')}</Button>}
        {isStudioTaskActive(task.status) && <Button disabled={action.busy} onClick={() => void stop()}>{t(action.busy ? 'stoppingTask' : 'stopTask')}</Button>}
        {(task.status === 'waiting_approval' || task.status === 'blocked') && <Button onClick={() => open({ kind: 'pending' })}>{t('pending')}</Button>}
      </div>
      {task.concurrency && <ConcurrencyReceipt value={task.concurrency} patchName={patch?.filename} focusPatch={() => patchCard.current?.focus()} />}
      <section className="as-fields as-task-section"><h4>{t('originalRequest')}</h4><p className="as-message-text">{task.requestText}</p></section>
      {task.blockedReason && <section className="as-warning"><h4>{t('taskStatus.blocked')}</h4><p>{task.blockedReason.obstacle}</p>
        <strong>{t('attemptedPaths')}</strong><ul>{task.blockedReason.attemptedPaths.map((path, i) => <li key={i}>{path}</li>)}</ul>
        <strong>{t('resumeConditions')}</strong><p>{task.blockedReason.resumeConditions}</p></section>}
      {(['inputs', 'outputs'] as const).map(key => task[key] && <section key={key} className="as-fields as-task-section">
        <h4>{t(`assetSection.${key}`)}</h4>
        {task[key].length ? task[key].map(asset => <AssetCard key={asset.assetId} asset={asset} showSourcePath
          mergePatchRef={key === 'outputs' && asset.assetId === patchId ? patchCard : undefined} onPinned={receipt => {
            query.reconcile(current => current && { ...current, [key]: current[key]?.map(item => item.assetId === receipt.assetId ? receipt : item) })
          }} />) : <p className="as-muted">{t('assetNone')}</p>}
      </section>)}
      <CheckReceipt value={task.checkResult} />
      {!!task.guardAudits?.length && <section className="as-task-section"><h4>{t('guardAudits')}</h4>
        <GuardAudits entries={task.guardAudits} /></section>}
      {task.consultations && <section className="as-fields as-task-section"><h4>{t('consultations')}</h4><ConsultationList entries={task.consultations.items} />
        {task.consultations.next && <MoreConsultations conversationId={task.conversationId} taskId={taskId} before={task.consultations.next} />}</section>}
      <section className="as-fields as-task-section"><h4>{t('resultSummary')}</h4>
        <p className={task.resultSummary ? 'as-message-text' : 'as-muted'}>{task.resultSummary ?? t('noTaskResult')}</p>
      </section>
    </>}
  </article>
}

type TaskListQuery = StudioQuery<StudioPage<StudioTaskSummary>>
type LoadTasks = (before: number | undefined, signal: AbortSignal) => Promise<StudioPage<StudioTaskSummary>>

/** 返回时恢复已打开的页数。以相邻页的新游标为准，避免新任务挤占第一页后在两页间漏掉记录。 */
function TaskPage({ view, load, pages, refreshed, cursors = [], seen = new Set<string>() }: {
  view: TasksView; load: LoadTasks; pages: Set<TaskListQuery>; refreshed: ReadonlyMap<string, TaskListItem>; cursors?: number[]; seen?: ReadonlySet<string>
}) {
  const { t, open } = useStudio()
  const before = cursors.at(-1)
  const query = useMemo(() => createQuery(signal => load(before, signal), before === undefined ? 4000 : undefined), [load, before])
  const result = useQuery(query)
  useEffect(() => { pages.add(query); return () => { pages.delete(query) } }, [pages, query])
  // 单任务轮询覆盖历史页的快照，但不能覆盖带有更新任务版本或时间的列表数据。
  const items = result.data?.items.map(task => {
    const latest = refreshed.get(task.taskId)
    return latest && (latest.authorizationVersion > task.authorizationVersion
      || (latest.authorizationVersion === task.authorizationVersion && latest.updatedAt >= task.updatedAt)) ? latest : task
  }).filter(task => !seen.has(task.taskId) && inScope(task, view.scope ?? 'all')) ?? []
  const next = nextPage(cursors, result.data?.next)
  const pageCount = view.pageCount ?? 1
  return <>
    <QueryStatus query={result} reload={query.reload} />
    {before === undefined && result.data && !items.length && <p className="as-empty">{t('emptyTasks')}</p>}
    {!!items.length && <ul className="as-record-list">
      {items.map(task => <li key={task.taskId}><TaskRow task={task} selected={view.taskId === task.taskId}
        choose={() => open({ ...view, taskId: view.taskId === task.taskId ? undefined : task.taskId }, true)} /></li>)}
    </ul>}
    {next !== undefined && (cursors.length + 1 < pageCount
      ? <TaskPage view={view} load={load} pages={pages} refreshed={refreshed} cursors={[...cursors, next]} seen={new Set([...seen, ...items.map(task => task.taskId)])} />
      : <div className="as-actions"><Button onClick={() => open({ ...view, pageCount: pageCount + 1 }, true)}>{t('loadMoreTasks')}</Button></div>)}
  </>
}

export function Tasks({ view }: { view: TasksView }) {
  const { t, state, open, call, reloadState } = useStudio()
  const { conversationId, scope = 'all' } = view
  const load = useCallback<LoadTasks>((before, signal) => call('tasks', { scope, conversationId, before }, signal), [call, scope, conversationId])
  const pages = useMemo(() => new Set<TaskListQuery>(), [load])
  const [refreshed, setRefreshed] = useState(() => new Map<string, TaskListItem>())
  const updated = useCallback(({ taskId, title, status, requestText, projectId, projectName, permission, updatedAt, workspacePath, authorizationVersion }: StudioTaskSummary) => {
    setRefreshed(current => new Map(current).set(taskId, { taskId, title, status, requestText, projectId, projectName, permission, updatedAt, workspacePath, authorizationVersion }))
  }, [])
  const refresh = () => { for (const query of pages) query.reload(); reloadState() }
  const stopped = (task: StudioTaskSummary) => { updated(task); refresh() }
  const projects = [...(state?.projects ?? []), ...(state?.archivedProjects ?? [])]
  const list = useRef<HTMLDivElement>(null)
  const scopeFilter = useRef<HTMLSelectElement>(null)
  return <section className="as-detail">
    <PageHeading title={t('tasks')} detail={t('tasksIntro')} focusKey="tasks" />
    <div className="as-task-filters">
      <label className="as-setting-field">{t('taskScope')}
        <select ref={scopeFilter} value={scope} onChange={event => {
          const chosen = scopes.find(value => value === event.currentTarget.value)
          if (chosen) open({ kind: 'tasks', scope: chosen, conversationId }, true)
        }}>
          {scopes.map(value => <option key={value} value={value}>{t(`taskScope.${value}`)}</option>)}
        </select>
      </label>
      <label className="as-setting-field">{t('taskConversation')}
        <select value={conversationId ?? ''} onChange={event => open({ kind: 'tasks', scope, conversationId: event.currentTarget.value || undefined }, true)}>
          <option value="">{t('allConversations')}</option><option value={ASSISTANT_CONVERSATION}>{t('assistant')}</option>
          {conversationId && conversationId !== ASSISTANT_CONVERSATION && !projects.some(project => project.id === conversationId)
            && <option value={conversationId}>{conversationId}</option>}
          {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
        </select>
      </label>
    </div>
    {conversationId && <section className="as-fields"><MoreConsultations key={conversationId} conversationId={conversationId} /></section>}
    <div className="as-tasks-layout" data-selected={!!view.taskId || undefined}>
      <div ref={list} className="as-task-list"><TaskPage view={view} load={load} pages={pages} refreshed={refreshed} /></div>
      {view.taskId && <TaskDetail key={view.taskId} taskId={view.taskId} refresh={refresh} updated={updated} stopped={stopped}
        close={() => {
          const target = list.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"]') ?? scopeFilter.current
          open({ ...view, taskId: undefined }, true)
          target?.focus()
        }} />}
    </div>
  </section>
}

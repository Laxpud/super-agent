/** 对话与任务详情共用拦截解释，原始审计内容始终按纯文本展示。 */
import { formatGuardInterception } from '../studio/presentation.ts'
import type { StudioGuardAuditSummary } from '../studio/protocol.ts'
import { CopyTechId, Time, useStudio } from './ui.tsx'

function RiskAndReview({ entry }: { entry: StudioGuardAuditSummary }) {
  const { t } = useStudio()
  return <><span className="as-pill" data-tone={entry.riskLevel === 'high' ? 'error' : entry.riskLevel === 'medium' ? 'warn' : undefined}>
    {t(`guardRisk.${entry.riskLevel}`)}</span>
    {entry.isReview && <span className="as-pill">{t('guardReviewAttempt', { count: entry.reviewAttempt })}</span>}</>
}

function Interception({ entry, audit = false, showTitle = true }: { entry: StudioGuardAuditSummary; audit?: boolean; showTitle?: boolean }) {
  const { t } = useStudio()
  const info = formatGuardInterception(entry)
  // 只在摘要放文件名或命令类别，不能把可能包含参数的整条 shell 提议带回阅读区。
  const command = /(?:shell|bash|exec|run_command)/iu.test(info.toolName)
  const target = command ? t('guardCommand') : info.targetSummary.split(', ').map(path =>
    path.split(/[\\/]/u).filter(Boolean).at(-1)).filter(Boolean).join('、')
  return <>
    {(showTitle || info.severity === 'warn') && <div className="as-meta">
      {showTitle && <strong className="as-pill" data-tone={info.severity}>{t(info.severity === 'error' ? 'guardHardRedline' : 'guardDenied')}</strong>}
      {(audit || info.severity === 'warn') && <RiskAndReview entry={entry} />}
      {audit && <Time value={entry.createdAt} />}
    </div>}
    <strong>{info.summary}</strong>
    {target && <span className="as-muted">{t('guardTarget')}: {target.length > 48 ? `${target.slice(0, 47)}…` : target}</span>}
    <details className="as-tech">
      <summary>{t('viewTechDetails')}</summary>
      <div className="as-message-text">{info.technicalDetail}</div>
      {entry.summary !== info.summary && <div className="as-message-text">{entry.summary}</div>}
      {entry.requestedMode && <code>{entry.requestedMode}</code>}
      <div className="as-actions"><code>{entry.auditId}</code><CopyTechId value={entry.auditId} /></div>
    </details>
  </>
}

export function GuardInterceptions({ entries }: { entries: StudioGuardAuditSummary[] }) {
  return <ul className="as-guard-interceptions">{entries.map(entry => <li key={entry.auditId} className="as-interception"
    data-severity={entry.source === 'hard-redline' ? 'error' : 'warn'}>
    <Interception entry={entry} showTitle={entries.length > 1} />
  </li>)}</ul>
}

export function GuardAudits({ entries }: { entries: StudioGuardAuditSummary[] }) {
  const { t } = useStudio()
  return <ol className="as-guard-audits">{entries.map(entry => <li key={entry.auditId}>
    {entry.decision === 'deny' ? <Interception entry={entry} audit /> : <>
      <div className="as-meta">
        <span className="as-pill" data-tone={entry.decision === 'approve' ? 'success' : 'warn'}>
          <span className="as-dot" aria-hidden="true" />{t(`guardDecision.${entry.decision}`)}</span>
        <RiskAndReview entry={entry} />
        <Time value={entry.createdAt} />
      </div>
      <div><code>{entry.toolName}</code> · {entry.targetSummary}</div>
      <strong>{entry.summary}</strong>
      <p className="as-message-text">{entry.reason}</p>
    </>}
    {entry.authorizedByQuote && <figure><figcaption className="as-muted">{t('guardAuthorization')}</figcaption>
      <blockquote className="as-message-text">{entry.authorizedByQuote}</blockquote></figure>}
  </li>)}</ol>
}

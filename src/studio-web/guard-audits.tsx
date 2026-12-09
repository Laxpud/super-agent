/** 对话与任务收据只展示公开的裁决摘要；目标、理由和授权原话均按纯文本呈现。 */
import type { StudioGuardAuditSummary } from '../studio/protocol.ts'
import { Time, useStudio } from './ui.tsx'

function RiskAndReview({ entry }: { entry: StudioGuardAuditSummary }) {
  const { t } = useStudio()
  return <><span className="as-pill" data-tone={entry.riskLevel === 'high' ? 'error' : entry.riskLevel === 'medium' ? 'warn' : undefined}>
    {t(`guardRisk.${entry.riskLevel}`)}</span>
    {entry.isReview && <span className="as-pill">{t('guardReviewAttempt', { count: entry.reviewAttempt })}</span>}</>
}

export function GuardInterceptions({ entries }: { entries: StudioGuardAuditSummary[] }) {
  const { t } = useStudio()
  return <ul className="as-guard-interceptions">{entries.map(entry => {
    const hard = entry.source === 'hard-redline', tone = hard ? 'error' : 'warn'
    return <li key={entry.auditId} className="as-interception" data-severity={tone}>
      <div className="as-meta"><strong className="as-interception-label" data-tone={tone}>{t(hard ? 'guardHardRedline' : 'guardDenied')}</strong>
        {!hard && <RiskAndReview entry={entry} />}</div>
      <div><code>{entry.toolName}</code> · {entry.targetSummary}</div>
      <p className="as-message-text">{entry.reason}</p>
    </li>
  })}</ul>
}

export function GuardAudits({ entries }: { entries: StudioGuardAuditSummary[] }) {
  const { t } = useStudio()
  return <ol className="as-guard-audits">{entries.map(entry => <li key={entry.auditId}>
    <div className="as-meta">
      <span className="as-pill" data-tone={entry.source === 'hard-redline' || entry.decision === 'deny' ? 'error' : entry.decision === 'approve' ? 'success' : 'warn'}>
        <span className="as-dot" aria-hidden="true" />{t(entry.source === 'hard-redline' ? 'guardHardRedline' : `guardDecision.${entry.decision}`)}</span>
      <RiskAndReview entry={entry} />
      <Time value={entry.createdAt} />
    </div>
    <div><code>{entry.toolName}</code> · {entry.targetSummary}</div>
    <strong>{entry.summary}</strong>
    <p className="as-message-text">{entry.reason}</p>
    {entry.authorizedByQuote && <figure><figcaption className="as-muted">{t('guardAuthorization')}</figcaption>
      <blockquote className="as-message-text">{entry.authorizedByQuote}</blockquote></figure>}
  </li>)}</ol>
}

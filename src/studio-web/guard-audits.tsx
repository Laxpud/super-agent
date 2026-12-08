/** 对话折叠条与任务收据共用同一份裁决展示；工具、理由和授权原话均按纯文本呈现。 */
import type { StudioGuardAuditSummary } from '../studio/protocol.ts'
import { Time, useStudio } from './ui.tsx'

export function GuardAudits({ entries }: { entries: StudioGuardAuditSummary[] }) {
  const { t } = useStudio()
  return <ol className="as-guard-audits">{entries.map(entry => <li key={entry.auditId}>
    <div className="as-meta">
      <span className="as-pill" data-tone={entry.decision === 'approve' ? 'success' : entry.decision === 'deny' ? 'error' : 'warn'}>
        <span className="as-dot" aria-hidden="true" />{t(`guardDecision.${entry.decision}`)}</span>
      <span className="as-pill" data-tone={entry.riskLevel === 'high' ? 'error' : entry.riskLevel === 'medium' ? 'warn' : undefined}>
        {t(`guardRisk.${entry.riskLevel}`)}</span>
      {entry.isReview && <span className="as-pill">{t('guardReviewAttempt', { count: entry.reviewAttempt })}</span>}
      <Time value={entry.createdAt} />
    </div>
    <div><code>{entry.toolName}</code> · {entry.targetSummary}</div>
    <strong>{entry.summary}</strong>
    <p className="as-message-text">{entry.reason}</p>
    {entry.authorizedByQuote && <figure><figcaption className="as-muted">{t('guardAuthorization')}</figcaption>
      <blockquote className="as-message-text">{entry.authorizedByQuote}</blockquote></figure>}
  </li>)}</ol>
}

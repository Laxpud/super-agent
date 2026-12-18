/** 任务详情与对话复用同一份检查明细，避免展示时漏掉被省略的记录或异常退出信息。 */
import { formatReceiptOneLiner } from '../studio/presentation.ts'
import type { StudioCheckResult, StudioDeliveryReceiptSummary } from '../studio/protocol.ts'
import { CopyTechId, useStudio } from './ui.tsx'

function CheckStatus({ status }: { status: StudioCheckResult['overallCheckStatus'] }) {
  const { t } = useStudio()
  return <span className="as-pill" data-tone={status === 'passed' ? 'success' : status === 'failed' ? 'error' : undefined}>
    <span className="as-dot" aria-hidden="true" />{t(`checkStatus.${status}`)}</span>
}

export function CheckEvidence({ value, expanded = false }: { value: Omit<StudioCheckResult, 'version'>; expanded?: boolean }) {
  const { t } = useStudio()
  return <>
    <div className="as-meta">{t('overallCheckStatus')} <CheckStatus status={value.overallCheckStatus} /></div>
    <strong>{t('changedFiles')}</strong>
    {value.changedFiles.length ? <ul className="as-task-files">{value.changedFiles.map((file, index) => <li key={index}>
      <code>{file.path}</code> <span className="as-muted">{t(`fileAction.${file.action}`)}</span>
    </li>)}</ul> : <p className="as-muted">{t('noChangedFiles')}</p>}
    {!!value.omittedChangedFiles && <p className="as-muted">{t('omittedFiles', { count: value.omittedChangedFiles })}</p>}
    <strong>{t('commandChecks')}</strong>
    {!value.checks.length && <p className="as-muted">{t('noChecks')}</p>}
    {value.checks.map((check, index) => <details key={index} className="as-artifact" open={expanded}>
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
  </>
}

export function DeliveryReceipt({ receipt, legacyHeader }: { receipt?: StudioDeliveryReceiptSummary; legacyHeader?: string }) {
  const { t } = useStudio()
  const original = receipt?.legacySummary ?? legacyHeader
  return <details className="as-receipt" data-tone={receipt?.overallCheckStatus === 'failed' ? 'warn' : undefined}>
    <summary>{receipt ? formatReceiptOneLiner(receipt) : t('legacyReceipt')}</summary>
    <div className="as-fields">
      {original !== undefined ? <div className="as-message-text">{original}</div> : receipt && <>
        <div className="as-actions"><strong>{t('task', { id: receipt.taskDisplayCode })}</strong><CopyTechId value={receipt.taskId} /></div>
        <dl className="as-facts">
          <div><dt>{t('projectWorkspace')}</dt><dd><code>{receipt.workspacePath ?? t('noWorkspace')}</code></dd></div>
          <div><dt>{t('taskPermission')}</dt><dd>{t(`permission.${receipt.permission}`)} <code>{receipt.permission}</code></dd></div>
        </dl>
        <CheckEvidence value={receipt} expanded />
      </>}
    </div>
  </details>
}

/** 只用宿主收据判断进展。Worker 自述不是通过检查或实际文件变更的证据。 */
import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { StudioBlockedReason, StudioCheckResult, StudioModel, StudioTaskSummary } from '../studio/protocol.ts'

export const SAME_FAILURE_LIMIT = 2
export const NO_PROGRESS_LIMIT = 3
export const normalizeInstruction = (value?: string) => (value ?? '').normalize('NFC').trim().replace(/\s+/gu, ' ')
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export function strategyHash(request: string, permission: string, workspace: string | null, routeId?: string | null,
  model?: StudioModel, strategy?: string, evidence?: string) {
  return digest([normalizeInstruction(request), permission, workspace, routeId ?? null, model?.provider, model?.model, model?.reasoningEffort,
    normalizeInstruction(strategy), normalizeInstruction(evidence)])
}
export interface AttemptFailure { signature: string; summary: string }
export function runtimeFailure(error: unknown, category: string): AttemptFailure {
  const value = error as { code?: unknown; message?: unknown } | null
  const code = typeof value?.code === 'string' ? value.code : category
  // 提供方原始错误可能含凭据。参与签名但不写入摘要，也不经通知发往飞书。
  return { signature: digest(['runtime', code, typeof value?.code === 'string' ? null : normalizeInstruction(typeof value?.message === 'string' ? value.message : typeof error === 'string' ? error : '')]),
    summary: `Worker execution did not complete (${code.replace(/[^a-zA-Z0-9_.-]/gu, '').slice(0, 80)}).` }
}
export function checkFailure(receipt?: StudioCheckResult): AttemptFailure | undefined {
  if (receipt?.overallCheckStatus !== 'failed') return
  const check = receipt.checks.findLast(item => item.status === 'failed')
  return { signature: digest(['check', check?.workdir, check?.command, check?.exitCode, check?.signal, check?.timedOut, normalizeInstruction(check?.output)]),
    summary: check ? `Check failed: ${check.command} (exit ${check.exitCode ?? 'unknown'}).` : 'An observed command check failed.' }
}

const fileKey = (v: StudioCheckResult['changedFiles'][number]) => JSON.stringify([v.path, v.action])
const checkKey = (v: StudioCheckResult['checks'][number]) => JSON.stringify([v.workdir, v.command, v.status, v.exitCode, v.output, v.signal, v.timedOut, v.aborted])
function novel<T>(prior: T[], next: T[], key: (item: T) => string): T[] {
  const seen = new Set(prior.map(key))
  return next.filter(item => { const id = key(item); if (seen.has(id)) return false; seen.add(id); return true })
}
export function mergeReceipts(prior: StudioTaskSummary['checkResult'], next?: StudioCheckResult): StudioCheckResult | undefined {
  if (!prior || typeof prior === 'string') return next
  if (!next) return prior
  const omittedChecks = (prior.omittedChecks ?? 0) + (next.omittedChecks ?? 0)
  const omittedChangedFiles = (prior.omittedChangedFiles ?? 0) + (next.omittedChangedFiles ?? 0)
  return { ...next, changedFiles: [...prior.changedFiles, ...novel(prior.changedFiles, next.changedFiles, fileKey)],
    checks: [...prior.checks, ...novel(prior.checks, next.checks, checkKey)],
    overallCheckStatus: next.overallCheckStatus === 'not_run' ? prior.overallCheckStatus : next.overallCheckStatus,
    ...(omittedChecks && { omittedChecks }), ...(omittedChangedFiles && { omittedChangedFiles }) }
}

/** 执行事务内原子记录本轮失败。新文件或新通过的检查打断连续无进展，不把不断变化的错误输出计为进展。 */
export function recordFailure(db: DatabaseSync, task: StudioTaskSummary, epoch: number, failure: AttemptFailure, receipt?: StudioCheckResult) {
  const row = db.prepare('SELECT last_failure_signature, no_progress_streak FROM studio_task WHERE task_id = ?').get(task.taskId)!
  const prior = typeof task.checkResult === 'object' ? task.checkResult : null
  const progress = receipt && (novel(prior?.changedFiles ?? [], receipt.changedFiles, fileKey).length > 0
    || novel(prior?.checks ?? [], receipt.checks.filter(check => check.status === 'passed'), checkKey).length > 0)
  const streak = (task.failureStreak ?? 0) + 1, noProgress = progress ? 0 : Number(row.no_progress_streak) + 1
  db.prepare('UPDATE studio_task_execution SET failure_summary = ?, receipt_json = ? WHERE task_id = ? AND execution_epoch = ?')
    .run(failure.summary, receipt ? JSON.stringify(receipt) : null, task.taskId, epoch)
  let reason: StudioBlockedReason | undefined
  if ((!progress && streak >= SAME_FAILURE_LIMIT && row.last_failure_signature === failure.signature) || noProgress >= NO_PROGRESS_LIMIT) {
    const attempts = db.prepare(`SELECT execution_epoch, failure_summary FROM studio_task_execution WHERE task_id = ? AND failure_summary IS NOT NULL
      ORDER BY execution_epoch DESC LIMIT ?`).all(task.taskId, Math.min(streak, NO_PROGRESS_LIMIT)).reverse()
    reason = { obstacle: failure.summary, attemptedPaths: attempts.map(a => `#${a.execution_epoch}: ${a.failure_summary}`),
      resumeConditions: 'Resume this task with changed owner instructions, authorization, a different route or concrete new evidence or strategy.' }
  }
  db.prepare(`UPDATE studio_task SET failure_streak = ?, no_progress_streak = ?, last_failure_signature = ?, blocked_reason = ? WHERE task_id = ?`)
    .run(streak, noProgress, failure.signature, reason ? JSON.stringify(reason) : null, task.taskId)
  return reason
}

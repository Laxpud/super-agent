/** Web 与宿主共用的纯展示函数；短号之外的缩写仅用于阅读，不作为身份或授权凭据。 */
import type { StudioDeliveryReceiptSummary, StudioGuardAuditSummary, StudioSelfUpdateRecord, StudioSessionRecord, StudioTaskSummary } from './protocol.ts'

const pad = (value: number) => String(value).padStart(2, '0')

export function formatLocalTime(timestamp: number | string): string {
  const date = new Date(timestamp)
  if (!Number.isFinite(date.getTime())) return '—'
  return `${String(date.getFullYear()).padStart(4, '0')}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

// JSON Schema 只传递正则源码，不传递 i 标记；显式接受两种大小写。
export const taskDisplayCodePattern = /^[Tt]-\d{8}-(?:0[1-9]|[1-9]\d+)$/u

export function normalizeTaskCode(value: string): string | undefined {
  const code = value.trim()
  return taskDisplayCodePattern.test(code) ? code.toUpperCase() : undefined
}

export function formatTaskLabel(task: Pick<StudioTaskSummary, 'displayCode' | 'title'>): string {
  return [task.displayCode, task.title.trim()].filter(Boolean).join(' · ')
}

export function formatSessionRecord(record: StudioSessionRecord) {
  const role = record.role.split('-').map(part => part[0]!.toUpperCase() + part.slice(1)).join(' ')
  const time = formatLocalTime(record.createdAt), owner = record.projectName || 'Assistant'
  if (record.role === 'assistant') return { role, title: `${role} · ${time}`, subtitle: '归属：主对话' }
  const task = record.role === 'worker' && record.taskDisplayCode
    ? [record.taskDisplayCode, record.taskTitle].filter(Boolean).join(' ') : undefined
  return { role, title: `${role} · ${owner} · ${task ?? time}`,
    subtitle: task ? time : record.role === 'advisor' ? record.taskDisplayCode ?? '' : '' }
}

/** 仅展示提交首行，避免长摘要、控制字符或原始发布指纹挤占确认正文。 */
export function formatCommitSubject(text?: string): string {
  return text?.split(/[\r\n\u2028\u2029]/u, 1)[0]?.replace(/[\p{Cc}\p{Bidi_Control}]/gu, '').trim()
    .replace(/[a-f\d]{64}/giu, hash => hash.slice(0, 8)).slice(0, 120).toWellFormed() ?? ''
}

export function formatUpdateVersion(record: StudioSelfUpdateRecord, side: 'baseline' | 'candidate'): string {
  const baseline = side === 'baseline'
  const commit = baseline ? record.baselineCommit : record.candidateCommit ?? record.sourceHead
  const fingerprint = baseline ? record.baselineFingerprint : record.candidateFingerprint
  const version = commit && /^(?:[a-f\d]{7}|[a-f\d]{40}|[a-f\d]{64})$/iu.test(commit) ? commit.slice(0, 7) : fingerprint?.slice(0, 8) ?? '—'
  const subject = !baseline && formatCommitSubject(record.candidateSubject)
  if (subject) return `${version} · ${subject}`
  const time = baseline ? record.baselineBuiltAt : record.candidateBuiltAt
  return time === undefined ? version : `${version}（${formatLocalTime(time)}）`
}

export function formatUpdateConfirmation(record: StudioSelfUpdateRecord): string {
  const until = record.expiresAt === undefined ? '' : `有效期至 ${formatLocalTime(record.expiresAt)}。`
  return `当前版本：${formatUpdateVersion(record, 'baseline')}\n目标版本：${formatUpdateVersion(record, 'candidate')}\n批准后将排空并重启本服务。${until}`
}

const hardDenial = { title: '系统禁止此操作', severity: 'error', template: 'red' } as const
const guardDenial = { title: 'Guard 未批准', severity: 'warn', template: 'orange' } as const
const protectedData = '已禁止访问受保护的宿主数据或本机凭据'

export function formatGuardApprovalTitle(count: number): string {
  return `Guard 已自动放行 ${count} 项操作`
}

function interceptionReason(entry: StudioGuardAuditSummary): string {
  if (entry.source !== 'hard-redline') {
    for (const text of [entry.summary, entry.reason]) {
      const line = text.trim().split(/[\r\n]/u, 1)[0]!.replace(/^(?:Studio tool denied \()?STUDIO_[A-Z_0-9]+\)?\s*[:：]\s*/u, '')
      if (/\p{Script=Han}/u.test(line)) return line
    }
  }
  const detail = `${entry.reason} ${entry.summary}`
  // 宿主的通用越界错误同时提到 protected host location，优先用实际目标辨别凭据访问。
  if (/state[-_ ]?dir|sqlite|credentials?|\.ssh\b|\.dsh\b|DSH[_ ](?:token|key|secret)|凭据/iu.test(`${detail} ${entry.targetSummary}`)
    || /protected (?:host|path|location|data)/iu.test(detail) && !/outside .*workspace or in a protected/iu.test(detail)) return protectedData
  if (/outside[_ ](?:the )?(?:authorized )?workspace|(?:path|symlink) escape|escapes? .*workspace|symbolic link|path traversal|工作区外/iu.test(detail)) {
    return '目标路径超出了本次任务允许的工作区范围'
  }
  if (/read[-_ ]?only|\b(?:write|writing|delete|mutation)\b|只读/iu.test(detail)) return '当前任务仅允许只读操作，未授权写入或删除'
  if (/background|detached|daemon|forbidden tool|tool[_ ]forbidden|allowlist|受限工具/iu.test(detail)) return '系统不允许后台常驻命令或受限工具'
  return entry.source === 'hard-redline' ? '此操作触及系统安全限制' : 'Guard 未确认此操作符合本次任务的授权范围'
}

/** 仅翻译主阅读区；技术详情保留审计中的原始内容，不从翻译结果反推错误码。 */
export function formatGuardInterception(entry: StudioGuardAuditSummary) {
  const { toolName, targetSummary, reason } = entry
  const technicalCode = /\bSTUDIO_[A-Z_0-9]+\b/u.exec(reason)?.[0] ?? /\bSTUDIO_[A-Z_0-9]+\b/u.exec(entry.summary)?.[0]
  const { title, severity } = entry.source === 'hard-redline' ? hardDenial : guardDenial
  return { title, severity, summary: interceptionReason(entry), ...(technicalCode && { technicalCode }), toolName, targetSummary, reason,
    technicalDetail: [`工具：${toolName}`, `目标：${targetSummary}`, ...(technicalCode ? [`错误码：${technicalCode}`] : []), `原因：${reason}`].join('\n') }
}

export function summarizeGuardInterceptions(entries: readonly StudioGuardAuditSummary[]) {
  const hard = entries.some(entry => entry.source === 'hard-redline')
  const subject = hard && entries.every(entry => interceptionReason(entry) === protectedData) ? '受保护路径访问' : '操作'
  return { ...(hard ? hardDenial : guardDenial), subtitle: `已拦截 ${entries.length} 项${subject}` }
}

/** 省略的检查参与总体状态，但无法从总体失败推算出被省略的失败数。 */
export function formatReceiptOneLiner(receipt: StudioDeliveryReceiptSummary): string {
  if (receipt.legacySummary !== undefined) return '执行收据 · 历史记录'
  const files = new Set(receipt.changedFiles.map(file => file.path)).size + (receipt.omittedChangedFiles ?? 0)
  const checks = receipt.checks.length + (receipt.omittedChecks ?? 0)
  const parts = ['执行收据']
  if (receipt.permission === 'read-only') parts.push('只读')
  parts.push(files ? `已改 ${files} 个文件` : '未改文件')
  if (receipt.overallCheckStatus === 'failed') {
    const failed = receipt.checks.filter(check => check.status === 'failed').length
    parts.push(receipt.omittedChecks ? `${checks} 项检查中有失败` : failed ? `${failed} 项检查失败` : '检查失败')
  } else if (receipt.overallCheckStatus === 'passed') {
    // 重试收据保留之前的失败明细，最新一轮通过不等于历史每条命令均通过。
    if (receipt.checks.some(check => check.status === 'failed')) parts.push('最新检查通过（曾失败）')
    else parts.push(checks ? `${checks} 项检查通过` : '检查通过')
  }
  return parts.join(' · ')
}

/** 仅识别旧模板的首个分界符，保留正文内的重复标记、缩进及首尾空白。 */
export function parseLegacyReceiptText(text: string): { legacyReceiptHeader: string; bodyText: string } | undefined {
  if (!text.startsWith('宿主执行收据｜')) return
  const separator = '\n\nWorker 正文（不作为宿主证据）：\n'
  const boundary = text.indexOf(separator)
  return boundary < 0 ? { legacyReceiptHeader: text, bodyText: '' }
    : { legacyReceiptHeader: text.slice(0, boundary), bodyText: text.slice(boundary + separator.length) }
}

/** 普通消息卡的显示与分段独立于确认卡协议；不向正文注入按钮或回调数据。 */
import { posix, win32 } from 'node:path'
import { fenceEnd, fenceStart, localDestination, markdownDefinition, markdownLink, markdownReference } from './markdown-links.ts'
import { formatGuardApprovalTitle, formatGuardInterception, formatReceiptOneLiner, parseLegacyReceiptText, summarizeGuardInterceptions } from './presentation.ts'
import type { StudioDeliveryReceiptSummary, StudioGuardAuditSummary } from './protocol.ts'

export const CARD_CONTENT_BYTES = 28_000
const linesWithEndings = /[^\n]*\n|[^\n]+$/g

/** 仅返回围栏以外的正文区间。空行截断行内代码的查找范围，单个换行则可以出现在代码跨度内。 */
function* proseSections(text: string) {
  let start = 0, fence: string | undefined
  for (const match of text.matchAll(linesWithEndings)) {
    const line = match[0].replace(/\r?\n$/, '')
    if (fence) {
      if (fenceEnd(line, fence)) fence = undefined
    } else {
      fence = fenceStart.exec(line)?.[1]
      if (!fence && line.trim()) continue
      if (start < match.index) yield { start, prose: text.slice(start, match.index) }
    }
    start = match.index + match[0].length
  }
  if (start < text.length) yield { start, prose: text.slice(start) }
}

function inlineCode(label: string): string {
  let width = 1
  for (const run of label.matchAll(/`+/g)) width = Math.max(width, run[0].length + 1)
  const marker = '`'.repeat(width)
  return width === 1 ? `${marker}${label}${marker}` : `${marker} ${label} ${marker}`
}

const referenceKey = (label: string) => label.trim().replace(/\s+/g, ' ').toLowerCase()
const tokens = new RegExp([/\\[!-/:-@\[-`{-~]|`+/.source, markdownDefinition.source, markdownLink.source,
  markdownReference.source, /<((?:[a-zA-Z][a-zA-Z\d+.-]*:|\/|\\\\)[^<>\r\n]*)>/.source].join('|'), 'gm')

function* linkTokens(prose: string, references?: Map<string, boolean>) {
  // 相同长度的下一串反引号才是闭合标记。若开头的首个反引号被反斜杠转义，余下的短串也可以开启代码。
  const closing = new Map<number, number>(), codeEnds = new Map<number, number>()
  for (const run of Array.from(prose.matchAll(/`+/g)).reverse()) {
    const width = run[0].length, next = closing.get(width), shorter = closing.get(width - 1)
    if (next !== undefined) codeEnds.set(run.index, next)
    if (prose[run.index - 1] === '\\' && shorter !== undefined) codeEnds.set(run.index + 1, shorter)
    closing.set(width, run.index + width)
  }
  const scanner = new RegExp(tokens)
  for (let match; (match = scanner.exec(prose));) {
    const [token, definition, defWrapped, defBare, label, wrapped, bare, refLabel, refId, auto] = match
    const range = { start: match.index, end: scanner.lastIndex }
    if (token.startsWith('`')) scanner.lastIndex = codeEnds.get(match.index) ?? scanner.lastIndex
    else if (definition !== undefined) yield { ...range, definition, local: localDestination(defWrapped ?? defBare!) }
    else if (label !== undefined) yield { ...range, label, local: localDestination(wrapped ?? bare!) }
    else if (auto !== undefined) yield { ...range, label: auto, local: localDestination(auto) }
    else if (refLabel !== undefined) {
      const local = references?.get(referenceKey(refId || refLabel))
      // 未定义的首个方括号是普通文本；后面仍可能紧跟另一个有效链接，如 [注][日志](/tmp/log)。
      if (local === undefined) scanner.lastIndex = match.index + 1
      else yield { ...range, label: refLabel, local }
    }
  }
}

/** 只改写正文中的本机目标；先收集首个同名定义，再解析前向引用。原文切片保留示例、换行及远端链接。 */
export function formatFeishuMarkdown(text: string): string {
  if (!text.includes('[') && !text.includes('<')) return text
  const sections = Array.from(proseSections(text)), references = new Map<string, boolean>()
  for (const { prose } of sections) {
    if (!prose.includes(']:')) continue
    for (const token of linkTokens(prose)) {
      if (!('definition' in token)) continue
      const key = referenceKey(token.definition)
      if (!references.has(key)) references.set(key, token.local)
    }
  }
  let end = 0, definitionOnly = ''
  const parts: string[] = []
  for (const { start, prose } of sections) {
    for (const token of linkTokens(prose, references)) {
      if (!token.local) continue
      parts.push(text.slice(end, start + token.start))
      if ('label' in token) parts.push(inlineCode(token.label))
      // 定义不是可见正文。若整条消息只有定义，显示标签而不是空卡；两种情况都不暴露目标路径。
      else if (!definitionOnly) definitionOnly = inlineCode(token.definition)
      end = start + token.end
    }
  }
  const result = parts.join('') + text.slice(end)
  return definitionOnly && !result.trim() ? definitionOnly : result
}

const plainBlock = (content: string) => ({ tag: 'div', text: { tag: 'plain_text', content } })
function messageCard(content: string, gui: boolean) {
  const element = gui ? { tag: 'column_set', background_style: 'grey-50', columns: [
    { tag: 'column', width: 'weighted', weight: 1, padding: '8px', elements: [plainBlock('你 · 来自 Web'), plainBlock(content)] },
  ] } : { tag: 'markdown', content }
  return { schema: '2.0', config: { update_multi: true }, body: { elements: [element] } }
}

const jsonBytes = (text: string) => Buffer.byteLength(JSON.stringify(text)) - 2

/** 预算是 JSON 字符串的 UTF-8 字节，不是 JS 长度。优先在段末、其次行末切分，超长行只在完整码点间切开。 */
function* splitText(text: string, budget: number, continuation = budget): Generator<string> {
  for (let start = 0; start < text.length;) {
    let bytes = 0, end = start, paragraph = start, line = start
    while (end < text.length) {
      const char = String.fromCodePoint(text.codePointAt(end)!)
      bytes += jsonBytes(char)
      if (bytes > budget) break
      end += char.length
      if (char === '\n') {
        if (end - line === 1 || (end - line === 2 && text[line] === '\r')) paragraph = end
        line = end
      }
    }
    if (end < text.length) end = paragraph > start ? paragraph : line > start ? line : end
    yield text.slice(start, end)
    start = end
    budget = continuation
  }
}

/** 统计表格列数，不把反斜杠转义的竖线或首尾的可选竖线算成额外的列。无管道分隔符时返回零。 */
function pipeColumns(line: string): number {
  const row = line.trim()
  let pipes = 0, first = -1, last = -1
  for (let i = 0; i < row.length; i++) {
    if (row[i] === '\\') i++
    else if (row[i] === '|') {
      if (pipes === 0) first = i
      pipes++
      last = i
    }
  }
  return pipes ? pipes + 1 - Number(first === 0) - Number(last === row.length - 1) : 0
}

function tableStart(header: string, delimiter: string | undefined): boolean {
  if (!delimiter?.includes('-') || !header.includes('|')) return false
  const cells = delimiter.trim().replace(/^\||\|$/g, '').split('|')
  return cells.every(cell => /^:?-+:?$/.test(cell.trim())) && cells.length === pipeColumns(header)
}

/** 表头和分隔行按原样计入每片预算。数据区没有空段，splitText 会优先选整行，其次才切开超长行。 */
function* tableParts(header: string, rows: string, budget: number, continuation: number): Generator<string> {
  const space = budget - jsonBytes(header)
  if (space >= jsonBytes(rows)) yield header + rows
  // JSON 中一个码点最多占 6 字节；表头本身过长时不再重复它，以免挤掉整片正文、无法向前推进。
  else if (space < 6) yield* splitText(header + rows, budget, continuation)
  else for (const part of splitText(rows, space, continuation - jsonBytes(header))) yield header + part
}

/** 围栏优先于表格；能独占一张卡的结构块不拆分，跨卡时为每片正文补齐围栏或重复表头。 */
function* markdownParts(text: string, budget: number, continuation: number): Generator<string> {
  const lines = text.match(linesWithEndings) ?? []
  let start = 0
  for (let i = 0; i < lines.length;) {
    const open = lines[i]!, marker = fenceStart.exec(open.trimEnd())?.[1]
    if (!marker && !tableStart(open, lines[i + 1])) { i++; continue }
    if (i > start) yield* splitText(lines.slice(start, i).join(''), budget, continuation)
    if (i > 0) budget = continuation
    start = i
    if (!marker) {
      i += 2
      while (i < lines.length && !fenceStart.test(lines[i]!.trimEnd()) && pipeColumns(lines[i]!)) i++
      yield* tableParts(open + lines[start + 1]!, lines.slice(start + 2, i).join(''), budget, continuation)
    } else {
      i++
      while (i < lines.length && !fenceEnd(lines[i]!.trimEnd(), marker)) i++
      const body = lines.slice(start + 1, i).join(''), close = lines[i] ?? marker
      if (i < lines.length) i++
      const block = lines.slice(start, i).join('')
      const overhead = jsonBytes(open + '\n' + close), space = budget - overhead
      if (jsonBytes(block) <= budget) yield block
      else if (space < 6) yield* splitText(block, budget, continuation)
      else for (const part of splitText(body, space, continuation - overhead)) yield open + part + (part.endsWith('\n') ? '' : '\n') + close
    }
    start = i
  }
  if (start < lines.length) yield* splitText(lines.slice(start).join(''), start ? continuation : budget, continuation)
}

/** 先扣除完整卡片的固定 JSON 开销，再切分唯一的可变正文字段。短消息不进入分段扫描。 */
export function* messageCards(text: string, gui: boolean) {
  const content = gui ? text : formatFeishuMarkdown(text)
  yield* bodyCards(content, gui, 0)
}

function* bodyCards(content: string, gui: boolean, reserve: number) {
  // 仅首片预留拦截区，续片恢复原容量；否则长表格会为重复的空白预算多拆消息。
  const continuation = CARD_CONTENT_BYTES - Buffer.byteLength(JSON.stringify(messageCard('', gui)))
  let budget = continuation - reserve
  if (jsonBytes(content) <= budget) yield messageCard(content, gui)
  else {
    let chunk = '', bytes = 0
    for (const part of gui ? splitText(content, budget, continuation) : markdownParts(content, budget, continuation)) {
      const size = jsonBytes(part)
      if (bytes && bytes + size > budget) { yield messageCard(chunk, gui); chunk = ''; bytes = 0; budget = continuation }
      chunk += part; bytes += size
    }
    if (chunk) yield messageCard(chunk, gui)
  }
}

const riskLabel = { low: '低风险', medium: '中风险', high: '高风险' }
const PANEL_ITEM_LIMIT = 12

/** 审计字段是字面文本：折叠空白、在完整码点间截短，再按飞书富文本规则转义，以免引文变成链接或 @ 提醒。 */
function auditField(text: string, limit: number): string {
  const chars = Array.from(text.replace(/\s+/gu, ' ').trim().slice(0, limit * 2 + 2))
  const value = chars.length > limit ? `${chars.slice(0, limit - 1).join('')}…` : chars.join('')
  return literal(value)
}

function literal(value: string) {
  return value.replace(/[&<>@`\\*_~[\]()!:|#]/gu, char => `&#${char.charCodeAt(0)};`)
    .replace(/^([ \t]*)([-+=]|\d+\.)/gmu, (_, prefix: string, marker: string) => `${prefix}&#${marker.charCodeAt(0)};${marker.slice(1)}`)
}

const approvalFooter = (count: number) => `${formatGuardApprovalTitle(count)}，详见任务收据`

function approvalPanel(approvals: readonly StudioGuardAuditSummary[], compact: boolean) {
  const items = approvals.slice(0, compact ? 3 : PANEL_ITEM_LIMIT).map(entry => {
    const tool = auditField(entry.toolName, compact ? 16 : 48), target = auditField(entry.targetSummary, compact ? 24 : 96)
    const reason = auditField(entry.reason, compact ? 24 : 120), quote = auditField(entry.authorizedByQuote ?? '', compact ? 16 : 64)
    return `- ${tool} · ${target}（${riskLabel[entry.riskLevel]}）：${reason}${quote ? `；授权原话：「${quote}」` : ''}`
  })
  if (approvals.length > items.length) items.push(`另有 ${approvals.length - items.length} 项，详见任务收据。`)
  return panel(formatGuardApprovalTitle(approvals.length), items.join('\n'))
}

function panel(title: string, content: string) {
  return { tag: 'collapsible_panel', expanded: false, header: {
    title: { tag: 'plain_text', content: title }, icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', size: '16px 16px' },
    icon_position: 'right', icon_expanded_angle: -180,
  }, border: { color: 'grey', corner_radius: '6px' }, vertical_spacing: '4px', padding: '8px 10px 8px 10px',
  elements: [{ tag: 'markdown', content }] }
}

type Receipt = StudioDeliveryReceiptSummary | string
const receiptTitle = (receipt: Receipt) => typeof receipt === 'string' ? '执行收据 · 历史记录' : formatReceiptOneLiner(receipt)

/** 飞书只展示工作区名及其内部相对路径。按证据本身选择路径语法，不依赖当前宿主平台或进程工作目录。 */
function receiptPath(value: string | null, workspace?: string | null): string {
  if (!value) return '—'
  const path = /^(?:[a-z]:|[\\/]{2})/iu.test(value) || value.includes('\\') ? win32 : posix
  const normalized = path.normalize(value)
  if (normalized === path.parse(normalized).root) return '—'
  if (workspace && path.isAbsolute(workspace) && path.normalize(workspace) !== path.parse(workspace).root && path.isAbsolute(normalized)) {
    const relative = path.relative(workspace, normalized)
    if (!relative) return '.'
    if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`)) return relative.replaceAll('\\', '/')
  }
  return path.basename(normalized) || '—'
}

/** 旧收据和命令输出可能重复工作区绝对路径；先处理带引号（含空格）的路径，再处理独立路径，不改写远程 URL。 */
function redactReceiptPaths(text: string): string {
  return text.replace(/(工作区[ \t]*(?:[：:][ \t]*)?)((?:[a-z]:[\\/]|\/|\\\\)[^｜\r\n]*)/giu,
    (_, prefix: string, path: string) => prefix + receiptPath(path.trim()))
    .replace(/(["'`])((?:[a-z]:[\\/]|\/|\\\\)[^\r\n]*?)\1/giu,
      (_, quote: string, path: string) => `${quote}${receiptPath(path)}${quote}`)
    .replace(/(^|[\s：=｜（(])((?:[a-z]:[\\/]|\/|\\\\)[^\s｜，；、）)"'`]+)/gimu,
      (_, prefix: string, path: string) => prefix + receiptPath(path))
}

/** 完整档保留脱敏后的历史原文和命令输出换行；只有整卡超限才对各类证据分别限长并合计省略数。 */
function receiptPanel(receipt: Receipt, compact: boolean) {
  const title = receiptTitle(receipt)
  if (typeof receipt === 'string' || receipt.legacySummary !== undefined) {
    const raw = redactReceiptPaths(typeof receipt === 'string' ? receipt : receipt.legacySummary!)
    return panel(title, compact ? auditField(raw, 240) : literal(raw))
  }
  const field = (value: string) => compact ? auditField(value, 80) : literal(value)
  const files = compact ? receipt.changedFiles.slice(0, 4) : receipt.changedFiles
  const checks = compact ? receipt.checks.slice(0, 2) : receipt.checks
  const omittedFiles = receipt.changedFiles.length - files.length + (receipt.omittedChangedFiles ?? 0)
  const omittedChecks = receipt.checks.length - checks.length + (receipt.omittedChecks ?? 0)
  const lines = [`任务：${field(receipt.taskDisplayCode)}`, `工作区：${field(receiptPath(receipt.workspacePath))}`,
    `权限：${receipt.permission === 'read-only' ? '只读' : '工作区可写'}`, `改动文件：${files.length || omittedFiles ? '' : '无'}`]
  for (const file of files) {
    const name = win32.isAbsolute(file.path) ? receiptPath(file.path, receipt.workspacePath) : file.path
    lines.push(`- ${file.action === 'write' ? '写入' : '编辑'}：${field(name)}`)
  }
  if (omittedFiles) lines.push(`另有 ${omittedFiles} 个文件已省略。`)
  lines.push(`命令检查：${({ passed: '通过', failed: '失败', not_run: '未执行' })[receipt.overallCheckStatus]}`)
  for (const check of checks) {
    const result = [check.status === 'passed' ? '通过' : '失败', `退出码：${check.exitCode ?? '—'}`,
      check.signal && field(check.signal), check.timedOut && '超时', check.aborted && '已中止'].filter(Boolean).join(' · ')
    lines.push(`- ${field(redactReceiptPaths(check.command))}（${result}）`, `目录：${field(receiptPath(check.workdir, receipt.workspacePath))}`)
    if (check.output) lines.push(`输出：${field(redactReceiptPaths(check.output))}`)
  }
  if (omittedChecks) lines.push(`另有 ${omittedChecks} 项检查已省略。`)
  return panel(title, lines.join('\n'))
}

type Mode = 'full' | 'compact' | 'footer'
function interceptionBlocks(entries: readonly StudioGuardAuditSummary[], mode: Mode) {
  const compact = mode === 'compact'
  const items = (compact ? entries.slice(0, 3) : entries).map(formatGuardInterception)
  const summaries = items.map(item => `- ${auditField(item.summary, compact ? 48 : 160)} · ${auditField(item.targetSummary, compact ? 24 : 80)}`)
  const details = items.map(item => compact ? [`工具：${auditField(item.toolName, 24)}`, `目标：${auditField(item.targetSummary, 48)}`,
    ...(item.technicalCode ? [`错误码：${auditField(item.technicalCode, 64)}`] : []), `原因：${auditField(item.reason, 80)}`].join('\n') : literal(item.technicalDetail))
  if (items.length < entries.length) summaries.push(`另有 ${entries.length - items.length} 项已省略。`)
  return [{ tag: 'markdown', content: summaries.join('\n') }, panel('查看技术详情', details.join('\n\n'))]
}

export type DeliveryCard = { body: { elements: unknown[] } }
type DeliveryPart = { card: DeliveryCard; patch?: (text: string) => DeliveryCard | undefined } | { text: string }
type Evidence = { guardApprovals?: readonly StudioGuardAuditSummary[]; guardInterceptions?: readonly StudioGuardAuditSummary[]; receipt?: Receipt }
const fitsCard = (card: DeliveryCard) => Buffer.byteLength(JSON.stringify(card)) <= CARD_CONTENT_BYTES

/** 从未装饰的正文构卡；补写附件时重算同一组证据，不能用首元素猜测正文或把已折叠的面板重复追加。 */
function decorate(base: DeliveryCard, evidence: Evidence, mode: Mode, attachment?: string): DeliveryCard {
  const { guardApprovals: approvals = [], guardInterceptions: entries = [], receipt } = evidence
  const summary = entries.length ? summarizeGuardInterceptions(entries) : undefined
  const header = summary && { template: summary.template, title: { tag: 'plain_text', content: summary.title },
    subtitle: { tag: 'plain_text', content: summary.subtitle }, icon: { tag: 'standard_icon', token: summary.template === 'red' ? 'close_outlined' : 'warning_outlined' } }
  const elements: unknown[] = []
  if (summary) {
    if (mode === 'footer') elements.push({ tag: 'markdown', content: auditField(formatGuardInterception(entries[0]!).summary, 80) })
    else elements.push(...interceptionBlocks(entries, mode))
    elements.push({ tag: 'hr' })
  }
  elements.push(...base.body.elements)
  if (attachment) elements.push(plainBlock(attachment))
  if (mode === 'footer') {
    const footer = [receipt && receiptTitle(receipt), approvals.length && approvalFooter(approvals.length)].filter(Boolean).join(' · ')
    if (footer) elements.push(plainBlock(footer))
  } else {
    if (receipt) elements.push(receiptPanel(receipt, mode === 'compact'))
    if (approvals.length) elements.push(approvalPanel(approvals, mode === 'compact'))
  }
  return { ...base, ...(header && { header }), body: { ...base.body, elements } }
}

function boundedCard(base: DeliveryCard, evidence: Evidence, attachment?: string) {
  for (const mode of ['full', 'compact', 'footer'] as const) {
    const card = decorate(base, evidence, mode, attachment)
    if (fitsCard(card)) return card
  }
}

/** 纯文本也要按 SDK 序列化后的大小计费。极限正文优先保全，依次缩短附加状态而不新增消息。 */
function fallback(content: string, { guardApprovals: approvals = [], guardInterceptions: entries = [], receipt }: Evidence) {
  const summary = entries.length ? summarizeGuardInterceptions(entries) : undefined
  for (const compact of [false, true]) {
    const prefix = summary ? `${summary.title}${compact ? '' : ` · ${summary.subtitle}`}\n\n` : ''
    const footer = [receipt && (compact ? '执行收据' : receiptTitle(receipt)), approvals.length &&
      (compact ? formatGuardApprovalTitle(approvals.length) : approvalFooter(approvals.length))].filter(Boolean).join(' · ')
    const text = prefix + content + (footer ? `\n\n${footer}` : '')
    if (Buffer.byteLength(JSON.stringify({ text })) <= CARD_CONTENT_BYTES) return text
  }
  return content
}

/** 正文决定消息条数。多片时只在不增加片数的前提下重新分配空间，让首片容纳拦截、末片容纳收据和放行。 */
export function* deliveryParts(text: string, gui: boolean, evidence: Evidence = {}, attachments = false): Generator<DeliveryPart> {
  const legacy = gui ? undefined : parseLegacyReceiptText(text)
  const content = gui ? text : formatFeishuMarkdown(legacy?.bodyText || (legacy ? '详见下方执行收据。' : text))
  const { guardApprovals, guardInterceptions } = evidence, receipt = evidence.receipt ?? legacy?.legacyReceiptHeader
  let cards = Array.from(bodyCards(content, gui, 0))
  if (cards.length > 1 && guardInterceptions?.length) {
    const empty = messageCard('', gui)
    for (const mode of ['full', 'compact', 'footer'] as const) {
      const reserve = Buffer.byteLength(JSON.stringify(decorate(empty, { guardInterceptions }, mode))) - Buffer.byteLength(JSON.stringify(empty))
      if (reserve > CARD_CONTENT_BYTES / 2) continue
      const candidate = Array.from(bodyCards(content, gui, reserve))
      if (candidate.length <= cards.length) { cards = candidate; break }
    }
  }
  for (const [index, base] of cards.entries()) {
    const fields = { ...(index === 0 && { guardInterceptions }), ...(index === cards.length - 1 && { guardApprovals, receipt }) }
    const card = boundedCard(base, fields)
    if (card) {
      if (attachments && !index) yield { card, patch: summary => boundedCard(base, fields, summary) }
      else yield { card }
    } else {
      const body = base.body.elements[0]!
      yield { text: fallback(body.content ?? body.columns![0]!.elements[1]!.text.content, fields) }
    }
  }
}

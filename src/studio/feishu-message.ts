/** 普通消息卡的显示与分段独立于确认卡协议；不向正文注入按钮或回调数据。 */
import { fenceEnd, fenceStart, localDestination, markdownDefinition, markdownLink, markdownReference } from './markdown-links.ts'
import type { StudioGuardAuditSummary } from './protocol.ts'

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
function* splitText(text: string, budget: number): Generator<string> {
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
function* tableParts(header: string, rows: string, budget: number): Generator<string> {
  const space = budget - jsonBytes(header)
  if (space >= jsonBytes(rows)) yield header + rows
  // JSON 中一个码点最多占 6 字节；表头本身过长时不再重复它，以免挤掉整片正文、无法向前推进。
  else if (space < 6) yield* splitText(header + rows, budget)
  else for (const part of splitText(rows, space)) yield header + part
}

/** 围栏优先于表格；能独占一张卡的结构块不拆分，跨卡时为每片正文补齐围栏或重复表头。 */
function* markdownParts(text: string, budget: number): Generator<string> {
  const lines = text.match(linesWithEndings) ?? []
  let start = 0
  for (let i = 0; i < lines.length;) {
    const open = lines[i]!, marker = fenceStart.exec(open.trimEnd())?.[1]
    if (!marker && !tableStart(open, lines[i + 1])) { i++; continue }
    if (i > start) yield* splitText(lines.slice(start, i).join(''), budget)
    start = i
    if (!marker) {
      i += 2
      while (i < lines.length && !fenceStart.test(lines[i]!.trimEnd()) && pipeColumns(lines[i]!)) i++
      yield* tableParts(open + lines[start + 1]!, lines.slice(start + 2, i).join(''), budget)
    } else {
      i++
      while (i < lines.length && !fenceEnd(lines[i]!.trimEnd(), marker)) i++
      const body = lines.slice(start + 1, i).join(''), close = lines[i] ?? marker
      if (i < lines.length) i++
      const block = lines.slice(start, i).join('')
      const space = budget - jsonBytes(open + '\n' + close)
      if (jsonBytes(block) <= budget) yield block
      else if (space < 6) yield* splitText(block, budget)
      else for (const part of splitText(body, space)) yield open + part + (part.endsWith('\n') ? '' : '\n') + close
    }
    start = i
  }
  if (start < lines.length) yield* splitText(lines.slice(start).join(''), budget)
}

/** 先扣除完整卡片的固定 JSON 开销，再切分唯一的可变正文字段。短消息不进入分段扫描。 */
export function* messageCards(text: string, gui: boolean) {
  const content = gui ? text : formatFeishuMarkdown(text)
  const budget = CARD_CONTENT_BYTES - Buffer.byteLength(JSON.stringify(messageCard('', gui)))
  if (jsonBytes(content) <= budget) yield messageCard(content, gui)
  else {
    let chunk = '', bytes = 0
    for (const part of gui ? splitText(content, budget) : markdownParts(content, budget)) {
      const size = jsonBytes(part)
      if (bytes && bytes + size > budget) { yield messageCard(chunk, gui); chunk = ''; bytes = 0 }
      chunk += part; bytes += size
    }
    if (chunk) yield messageCard(chunk, gui)
  }
}

const riskLabel = { low: '低风险', medium: '中风险', high: '高风险' }
const PANEL_ITEM_LIMIT = 12

/** 审计字段是字面文本：折叠空白、在完整码点间截短，再按飞书富文本规则转义，以免引文变成链接或 @ 提醒。 */
function auditField(text: string, limit: number): string {
  const chars = Array.from(text.replace(/\s+/gu, ' ').trim())
  const value = chars.length > limit ? `${chars.slice(0, limit - 1).join('')}…` : chars.join('')
  return value.replace(/[&<>`\\*_~[\]()!:|#]/gu, char => `&#${char.charCodeAt(0)};`)
}

const approvalTitle = (count: number) => `已由 Guard 自动放行 ${count} 项动作`
const approvalFooter = (count: number) => `${approvalTitle(count)}，详见任务收据`

function approvalPanel(approvals: readonly StudioGuardAuditSummary[], compact: boolean) {
  const items = approvals.slice(0, PANEL_ITEM_LIMIT).map(entry => {
    const tool = auditField(entry.toolName, compact ? 16 : 48), target = auditField(entry.targetSummary, compact ? 24 : 96)
    const reason = auditField(entry.reason, compact ? 24 : 120), quote = auditField(entry.authorizedByQuote ?? '', compact ? 16 : 64)
    return `- ${tool} · ${target}（${riskLabel[entry.riskLevel]}）：${reason}${quote ? `；授权原话：「${quote}」` : ''}`
  })
  if (approvals.length > items.length) items.push(`另有 ${approvals.length - items.length} 项，详见任务收据。`)
  return { tag: 'collapsible_panel', expanded: false, header: {
    title: { tag: 'plain_text', content: approvalTitle(approvals.length) }, icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', size: '16px 16px' },
    icon_position: 'right', icon_expanded_angle: -180,
  }, border: { color: 'grey', corner_radius: '6px' }, vertical_spacing: '4px', padding: '8px 10px 8px 10px',
  elements: [{ tag: 'markdown', content: items.join('\n') }] }
}

export type DeliveryCard = { body: { elements: unknown[] } }
type DeliveryPart = { card: DeliveryCard } | { text: string }

const fitsCard = (card: DeliveryCard) => Buffer.byteLength(JSON.stringify(card)) <= CARD_CONTENT_BYTES

/** 首次投递与补写附件摘要共用整卡预算：依次尝试明细、短明细、单行摘要，均不合适时交给调用方降级。 */
export function cardWithApprovals(base: DeliveryCard, approvals: readonly StudioGuardAuditSummary[] = []): DeliveryCard | undefined {
  if (!approvals.length) return fitsCard(base) ? base : undefined
  for (const mode of ['full', 'compact', 'footer'] as const) {
    const element = mode === 'footer' ? plainBlock(approvalFooter(approvals.length)) : approvalPanel(approvals, mode === 'compact')
    const card = { ...base, body: { ...base.body, elements: [...base.body.elements, element] } }
    if (fitsCard(card)) return card
  }
}

/** 页脚不参与正文分页：只留住末片，按整卡 JSON 的 UTF-8 大小选择页脚，绝不为页脚新增消息。 */
export function* deliveryParts(text: string, gui: boolean, approvals: readonly StudioGuardAuditSummary[] = []): Generator<DeliveryPart> {
  const cards = messageCards(text, gui)
  if (!approvals.length) { for (const card of cards) yield { card }; return }
  let last: ReturnType<typeof messageCard> | undefined
  for (const card of cards) {
    if (last) yield { card: last }
    last = card
  }
  if (!last) return
  const card = cardWithApprovals(last, approvals)
  if (card) { yield { card }; return }
  const body = last.body.elements[0]!
  yield { text: `${body.content ?? body.columns![0]!.elements[1]!.text.content}\n\n${approvalFooter(approvals.length)}` }
}

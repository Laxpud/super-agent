/** 普通消息卡的显示与分段独立于确认卡协议；不向正文注入按钮或回调数据。 */
import { fenceEnd, fenceStart, localDestination, markdownLink } from './markdown-links.ts'

export const CARD_CONTENT_BYTES = 28_000
const inline = new RegExp([/`[^`\n]*`/.source, markdownLink.source].join('|'), 'g')

/** 保留围栏和行内代码中的示例；移动端不能打开的本机链接仅显示其标签。 */
export function formatFeishuMarkdown(text: string): string {
  let fence: string | undefined
  return text.split('\n').map(line => {
    const markerLine = line.replace(/\r$/, '')
    if (fence) {
      if (fenceEnd(markerLine, fence)) fence = undefined
    } else {
      fence = fenceStart.exec(markerLine)?.[1]
      if (!fence) return line.replace(inline, (token, label: string | undefined, wrapped: string | undefined, bare: string | undefined) => {
        if (label === undefined || !localDestination(wrapped ?? bare!)) return token
        let width = 1
        for (const run of label.matchAll(/`+/g)) width = Math.max(width, run[0].length + 1)
        const marker = '`'.repeat(width)
        return label.includes('`') ? `${marker} ${label} ${marker}` : `${marker}${label}${marker}`
      })
    }
    return line
  }).join('\n')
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

/** 能独占一张卡的代码块保持完整；更长的代码在各卡补齐同型围栏，避免后半段变成可点击的正文。 */
function* markdownParts(text: string, budget: number): Generator<string> {
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? []
  let start = 0
  for (let i = 0; i < lines.length;) {
    const open = lines[i]!, marker = fenceStart.exec(open.trimEnd())?.[1]
    if (!marker) { i++; continue }
    if (i > start) yield* splitText(lines.slice(start, i).join(''), budget)
    start = i++
    while (i < lines.length && !fenceEnd(lines[i]!.trimEnd(), marker)) i++
    const end = i, close = lines[i++] ?? marker
    const block = lines.slice(start, i).join('')
    if (jsonBytes(block) <= budget) yield block
    else {
      const space = budget - jsonBytes(open + '\n' + close)
      // 即使异常长的围栏本身无法放进卡片，也不能截断原文或产生空分片。
      if (space < 6) yield* splitText(block, budget)
      else for (const part of splitText(lines.slice(start + 1, end).join(''), space)) {
        yield open + part + (part.endsWith('\n') ? '' : '\n') + close
      }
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

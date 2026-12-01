/** 只生成 React 元素和文本节点；不把消息交给 HTML 解析器。 */
import { createElement, useState, type ReactNode } from 'react'
import { fenceEnd, fenceStart, localDestination, markdownLink } from '../studio/markdown-links.ts'
import type { T } from './locales.ts'

const inlineToken = new RegExp([
  /`[^`\n]+`/.source, markdownLink.source, /<[^<>\n]*>/.source,
  /\*\*[^\n]+?\*\*|~~[^\n]+?~~|\*[^*\n]+\*/.source, /https?:\/\/[^\s<>`]+/.source,
].join('|'), 'gi')

function link(target: string, label: string, key: number): ReactNode {
  if (localDestination(target)) return <code key={key}>{label}</code>
  if (/^https?:\/\//i.test(target) && URL.canParse(target)) {
    return <a key={key} href={target} target="_blank" rel="noopener noreferrer">{label}</a>
  }
  return label
}

function inline(text: string, depth = 0): ReactNode {
  if (depth >= 8) return text
  const nodes: ReactNode[] = []
  let end = 0
  for (const match of text.matchAll(inlineToken)) {
    const [token, label, wrapped, bare] = match, key = match.index
    if (key > end) nodes.push(text.slice(end, key))
    end = key + token.length
    if (label !== undefined) nodes.push(link(wrapped ?? bare!, label, key))
    else if (token.startsWith('`')) nodes.push(<code key={key}>{token.slice(1, -1)}</code>)
    else if (token.startsWith('<')) nodes.push(token)
    else if (token.startsWith('*') || token.startsWith('~')) {
      const tag = token.startsWith('**') ? 'strong' : token.startsWith('~~') ? 'del' : 'em'
      const width = tag === 'em' ? 1 : 2
      nodes.push(createElement(tag, { key }, inline(token.slice(width, -width), depth + 1)))
    } else {
      const target = token.replace(/[.,;:!?，。；：！？]+$/u, '')
      nodes.push(link(target, target, key), token.slice(target.length))
    }
  }
  nodes.push(text.slice(end))
  return nodes
}

function CodeBlock({ text, language, t }: { text: string; language: string; t: T }) {
  const [feedback, setFeedback] = useState<'copied' | 'copyFailed'>()
  return <div className="as-code-block">
    <div className="as-code-tools"><span>{language}</span>
      <span role="status">{feedback && t(feedback)}</span>
      <button type="button" className="as-button" onClick={async () => {
        try { await navigator.clipboard.writeText(text); setFeedback('copied') }
        catch { setFeedback('copyFailed') }
      }}>{t('copyCode')}</button>
    </div><pre tabIndex={0}><code>{text}</code></pre>
  </div>
}

const heading = /^ {0,3}(#{1,6})\s+(.+)$/
const divider = /^ {0,3}-{3,}\s*$/
const quote = /^ {0,3}> ?/
const list = /^\s*([-+*]|\d+\.)\s+(.+)$/
const cells = (line: string) => line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map(cell => cell.trim().replace(/\\\|/g, '|'))
function tableHeader(lines: string[], i: number): boolean {
  if (!lines[i]?.includes('|') || !lines[i + 1]?.includes('-')) return false
  const columns = cells(lines[i + 1]!)
  return columns.length === cells(lines[i]!).length && columns.every(cell => /^:?-{3,}:?$/.test(cell))
}

/** 每次向前消费一个块。围栏内不做行内解析，普通换行由排版保留。 */
export function Markdown({ text, t }: { text: string; t: T }) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n'), blocks: ReactNode[] = []
  const startsBlock = (line: string, i: number) => !line.trim() || fenceStart.test(line) || heading.test(line) || divider.test(line)
    || quote.test(line) || list.test(line) || tableHeader(lines, i)
  for (let i = 0; i < lines.length;) {
    const key = i, line = lines[i++]!
    if (!line.trim()) continue
    const fence = fenceStart.exec(line), title = heading.exec(line), first = list.exec(line)
    if (fence) {
      const start = i
      while (i < lines.length && !fenceEnd(lines[i]!, fence[1]!)) i++
      const code = lines.slice(start, i).join('\n')
      blocks.push(<CodeBlock key={key} text={code} language={fence[2]!.trim()} t={t} />)
      if (i < lines.length) i++
    } else if (title) blocks.push(createElement(`h${title[1]!.length}`, { key }, inline(title[2]!)))
    else if (divider.test(line)) blocks.push(<hr key={key} />)
    else if (quote.test(line)) {
      while (i < lines.length && quote.test(lines[i]!)) i++
      blocks.push(<blockquote key={key}>{inline(lines.slice(key, i).map(value => value.replace(quote, '')).join('\n'))}</blockquote>)
    } else if (first) {
      const ordered = first[1]!.endsWith('.'), entries = [first[2]!]
      while (i < lines.length) {
        const next = list.exec(lines[i]!)
        if (!next || next[1]!.endsWith('.') !== ordered) break
        entries.push(next[2]!); i++
      }
      const items = entries.map((value, j) => <li key={j}>{inline(value)}</li>)
      blocks.push(ordered ? <ol key={key} start={parseInt(first[1]!, 10)}>{items}</ol> : <ul key={key}>{items}</ul>)
    } else if (tableHeader(lines, key)) {
      const columns = cells(line), rows = []
      i++
      while (i < lines.length && lines[i]!.includes('|') && !fenceStart.test(lines[i]!)) {
        const row = cells(lines[i++]!)
        rows.push(<tr key={i}>{row.slice(0, columns.length).map((value, j) => <td key={j}>{inline(value)}</td>)}</tr>)
      }
      blocks.push(<div className="as-table-scroll" key={key} tabIndex={0}><table>
        <thead><tr>{columns.map((value, j) => <th key={j} scope="col">{inline(value)}</th>)}</tr></thead><tbody>{rows}</tbody>
      </table></div>)
    } else {
      while (i < lines.length && !startsBlock(lines[i]!, i)) i++
      blocks.push(<p key={key}>{inline(lines.slice(key, i).join('\n'))}</p>)
    }
  }
  return <div className="as-markdown">{blocks}</div>
}

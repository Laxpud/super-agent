import { describe, expect, it } from 'vitest'
import { CARD_CONTENT_BYTES, formatFeishuMarkdown, messageCards } from '../src/studio/feishu-message.ts'

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8')

/** 从真正发送的卡片取正文，同时核对外壳、JSON 转义及 UTF-8 编码后的总字节数。 */
function contents(text: string, gui = false): string[] {
  return Array.from(messageCards(text, gui), card => {
    expect(bytes(card)).toBeLessThanOrEqual(CARD_CONTENT_BYTES)
    const element = card.body.elements[0]!
    const body = gui ? element.columns![0]!.elements[1]!.text.content : element.content!
    expect(body.length).toBeGreaterThan(0)
    expect(body.isWellFormed()).toBe(true)
    return body
  })
}

describe('Feishu mobile Markdown', () => {
  it.each([
    '[日志](/tmp/build.log "构建日志")', "[日志](file:///tmp/a.txt '标题')", '[日志](/tmp/a.txt (标题))',
    '[日志](</tmp/a b(1).log> "带空格")', String.raw`[日志](C:\out\a.txt "带有 \" 转义")`,
    String.raw`[日志](\\host\share\a.txt 'title')`,
  ])('replaces a titled local destination with its label: %s', link => {
    expect(formatFeishuMarkdown(`读取 ${link}。`)).toBe('读取 `日志`。')
  })

  it('resolves forward, collapsed and shortcut references without publishing local definitions', () => {
    const lines = ['[日志][Build    log] / [Build Log][] / [BUILD LOG]', '', '[build log]: /tmp/build.log "构建日志"',
      '[log]: <file:///tmp/a b.log>', '[next]:', '  /tmp/next.log', '  (跨行标题)', '', '[结果][log] / [下一项][NEXT]']
    const output = formatFeishuMarkdown(lines.join('\r\n'))
    expect(output).toContain('`日志` / `Build Log` / `BUILD LOG`\r\n')
    expect(output).toContain('`结果` / `下一项`')
    expect(output).not.toMatch(/file:|\/tmp\/|构建日志|跨行标题|\]:/)
  })

  it('keeps remote links, remote definitions, unknown references and escaped Markdown literal', () => {
    const web = ['[网页](https://example.org/a_(b) "在线文档")', "[页面](<http://example.org/help> '帮助')",
      '[发送](mailto:user@example.org)', '<https://example.org/log>', '[线上][id] [未定义][other]',
      '[id]: https://example.org "网站"', String.raw`\[转义](/tmp/build.log) \<file:///tmp/literal>`].join('\n')
    expect(formatFeishuMarkdown(web)).toBe(web)
    // 同名定义先出现的是 Web 目标，后出现的本机定义不能改变引用处的语义。
    expect(formatFeishuMarkdown(`${web}\n[id]: /tmp/duplicate`)).toBe(`${web}\n`)
  })

  it('does not hide a real link after an undefined reference, inside a comparison, or after inline code', () => {
    expect(formatFeishuMarkdown('```[示例](/tmp/a)``` 0 < n [注][日志](/tmp/b) > 0'))
      .toBe('```[示例](/tmp/a)``` 0 < n [注]`日志` > 0')
    expect(formatFeishuMarkdown('\\``[示例](/tmp/a)` [日志](/tmp/b)')).toBe('\\``[示例](/tmp/a)` `日志`')
    expect(contents('[log]: /tmp/build.log')).toEqual(['`log`'])
  })

  it('renders local autolinks and labels containing backticks as safe inline code', () => {
    expect(formatFeishuMarkdown('<file:///tmp/build.log> 与 </tmp/build.log> [读`我`](/a.txt)'))
      .toBe('`file:///tmp/build.log` 与 `/tmp/build.log` `` 读`我` ``')
  })

  it('leaves inline and fenced code untouched and never collects definitions from examples', () => {
    const literal = '[日志](/tmp/log "标题") [日志][log] <file:///tmp/log>'
    const examples = [`单反引号：\`${literal}\``, `双反引号：\`\`示例 \` ${literal}`, '[fake]: /tmp/hidden', '结束``',
      '  ~~~~md', literal, '~~~', '[inside]: /tmp/hidden', '~~~~'].join('\r\n')
    const outside = '[fake] [inside] [日志][log]'
    expect(formatFeishuMarkdown(`${examples}\r\n${outside}\r\n[log]: /tmp/ok`))
      .toBe(`${examples}\r\n[fake] [inside] \`日志\`\r\n`)
  })
})

describe('Feishu message card budget', () => {
  const header = '列 \\| 名 | 路径与结果\r\n:--- | ---:\r\n'
  const row = (i: number) => `${i} | 中文🧪 ${String.raw`C:\build\"report"`}\r\n`

  it('moves a complete table to the next card rather than splitting to fill the previous one', () => {
    const before = '前'.repeat(9_000) + '\n\n', table = header + Array.from({ length: 150 }, (_, i) => row(i)).join('')
    const after = '\n后记'
    expect(contents(before + table + after)).toEqual([before, table + after])
  })

  it('repeats the exact header on continuation cards and preserves every whole data row in order', () => {
    const rows = Array.from({ length: 2_400 }, (_, i) => row(i))
    const parts = contents(header + rows.join(''))
    expect(parts.length).toBeGreaterThan(2)
    const recovered = parts.flatMap(part => {
      expect(part.startsWith(header)).toBe(true)
      expect(part.endsWith('\r\n')).toBe(true)
      return part.slice(header.length).match(/[^\r\n]+\r\n/g) ?? []
    })
    expect(recovered).toEqual(rows)
  })

  it('splits an oversized single table row between Unicode code points and does not lose its suffix', () => {
    const head = '| 序号 | 内容 |\n| --- | --- |\n', rows = '| 1 | ' + '中文🧪\\"'.repeat(8_000) + ' |\n| 2 | 尾行 |'
    const parts = contents(head + rows)
    expect(parts.length).toBeGreaterThan(2)
    for (const part of parts) expect(part.startsWith(head) && part.length > head.length).toBe(true)
    expect(parts.map(part => part.slice(head.length)).join('')).toBe(rows)
  })

  it('preserves all source text if the header itself cannot fit on a card', () => {
    const hugeHeader = `| ${'长🧪'.repeat(5_000)} | 文件 |\n| --- | --- |\n| 1 | 文件 |\n`
    expect(contents(hugeHeader).join('')).toBe(hugeHeader)
  })

  it('closes and reopens long code fences without interpreting a table or local link in the code', () => {
    const open = '````markdown\n', close = '````'
    const sample = '| 名 | 例 |\n| --- | --- |\n' + '| 🧪 | [日志][log] <file:///tmp/log> |\n'.repeat(2_000) + '```\n[log]: /tmp/log\n'
    const parts = contents(open + sample + close)
    expect(parts.length).toBeGreaterThan(2)
    for (const part of parts) expect(part.startsWith(open) && part.endsWith('\n' + close)).toBe(true)
    expect(parts.map(part => part.slice(open.length, -close.length)).join('')).toBe(sample)
  })

  it.each([false, true])('uses the exact serialized byte boundary (gui=%s)', gui => {
    const fixed = bytes(Array.from(messageCards('', gui))[0]), budget = CARD_CONTENT_BYTES - fixed
    const pattern = '中🧪\\"\u0001', unit = bytes(pattern) - 2
    const exact = pattern.repeat(Math.floor(budget / unit)) + 'x'.repeat(budget % unit)
    const [single] = Array.from(messageCards(exact, gui))
    expect(bytes(single)).toBe(CARD_CONTENT_BYTES)
    expect(contents(exact, gui)).toEqual([exact])
    expect(contents(exact + '🧪', gui)).toEqual([exact, '🧪'])
    expect(contents(exact.slice(0, -1) + '🧪' + exact, gui).join('')).toBe(exact.slice(0, -1) + '🧪' + exact)
  })

  it('mirrors GUI Markdown literally in a single padded grey column, without a title or actions', () => {
    const text = '**来自 Web** [日志](/tmp/log "标题")'
    expect(Array.from(messageCards(text, true))).toEqual([{ schema: '2.0', config: { update_multi: true }, body: { elements: [
      { tag: 'column_set', background_style: 'grey-50', columns: [{ tag: 'column', width: 'weighted', weight: 1, padding: '8px', elements: [
        { tag: 'div', text: { tag: 'plain_text', content: '你 · 来自 Web' } }, { tag: 'div', text: { tag: 'plain_text', content: text } },
      ] }] },
    ] } }])
  })
})

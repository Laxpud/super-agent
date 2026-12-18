import { describe, expect, it } from 'vitest'
import { CARD_CONTENT_BYTES, deliveryParts, formatFeishuMarkdown, messageCards } from '../src/studio/feishu-message.ts'
import type { StudioDeliveryReceiptSummary, StudioGuardAuditSummary } from '../src/studio/protocol.ts'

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

describe('Feishu Guard approval panel', () => {
  const approval: StudioGuardAuditSummary = { auditId: 'audit', taskId: 'task', toolName: 'write', targetSummary: 'report.md', requestedMode: null,
    decision: 'approve', riskLevel: 'low', reason: '限定报告目录', authorizedByQuote: '请更新报告', summary: '报告', isReview: false, reviewAttempt: 0, createdAt: 1 }
  const footer = 'Guard 已自动放行 1 项操作，详见任务收据'
  const oneCard = (text: string, gui: boolean, entries: StudioGuardAuditSummary[]) => {
    const parts = Array.from(deliveryParts(text, gui, { guardApprovals: entries }))
    expect(parts).toHaveLength(1)
    const [part] = parts
    if (!part || !('card' in part)) throw new Error('Expected a single card')
    expect(bytes(part.card)).toBeLessThanOrEqual(28_000)
    return part.card
  }

  const unsafe = '[文件](/tmp/a) <at id=all></at> @all `示例`'
  const denied: StudioGuardAuditSummary = { ...approval, source: 'hard-redline', decision: 'deny', toolName: 'read',
    targetSummary: `managed-worker.sqlite ${unsafe}`, reason: `STUDIO_DENIED: protected path ${unsafe}` }
  const receipt: StudioDeliveryReceiptSummary = { taskId: 'opaque', taskDisplayCode: 'T-20261218-01', workspacePath: '/private/work/',
    permission: 'workspace-write', changedFiles: [{ path: unsafe, action: 'edit' }], omittedChangedFiles: 1, overallCheckStatus: 'passed',
    checks: [{ command: 'npm test', workdir: '/work', output: `完成\n${unsafe}`, status: 'passed', exitCode: 0, signal: null, timedOut: false, aborted: false }] }
  const evidence = { guardInterceptions: [denied], guardApprovals: [approval], receipt }
  const collapsed = (content: string) => ({ tag: 'collapsible_panel', expanded: false, header: { title: { tag: 'plain_text', content } } })
  const panels = [collapsed('执行收据 · 已改 2 个文件 · 1 项检查通过'), collapsed('Guard 已自动放行 1 项操作')]
  const reply = { tag: 'markdown', content: '请查看 `说明`' }

  it('places literal technical details above the reply and both collapsed panels below it', () => {
    const parts = Array.from(deliveryParts('请查看 [说明](/tmp/doc)', false, evidence))
    expect(parts).toMatchObject([{ card: { schema: '2.0', header: { template: 'red', title: { content: '系统禁止此操作' },
      subtitle: { content: '已拦截 1 项受保护路径访问' }, icon: { tag: 'standard_icon' } }, body: { elements: [
      { tag: 'markdown', content: expect.stringContaining('已禁止访问受保护的宿主数据或本机凭据') },
      collapsed('查看技术详情'), { tag: 'hr' }, reply, ...panels] } } }])
    const data = JSON.stringify(parts)
    expect(data).not.toMatch(/<at|@all|\[文件\]|`示例`|opaque/u)
    for (const value of ['工具：read', '目标：managed-worker.sqlite', '错误码：STUDIO&#95;DENIED', 'protected path', 'T-20261218-01',
      '工作区：work', '权限：工作区可写', '编辑：&#91;', '另有 1 个文件已省略', 'npm test', '退出码：0', '输出：完成']) expect(data).toContain(value)
  })

  it.each(['/private/owner/work/', 'C:\\private\\owner\\work\\'])('redacts absolute receipt paths for %s including legacy headers', workspacePath => {
    const check = receipt.checks[0]!
    const checks = [workspacePath, `${workspacePath}src/lib`, '/private/owner/work-old/cache'].map(workdir => ({ ...check, workdir,
      command: `cat "${workspacePath}log file"`, output: `结果：${workspacePath}log` }))
    const structured = { ...receipt, workspacePath, checks, changedFiles: [{ action: 'write' as const, path: `${workspacePath}src/test.ts` }] }
    const rendered = JSON.stringify(Array.from(deliveryParts('完成', false, { receipt: structured })))
    expect(rendered).not.toMatch(/private|owner|work-old/u)
    for (const field of ['工作区：work', '目录：.', '目录：src/lib', '目录：cache', '写入：src/test.ts', '结果：log']) expect(rendered).toContain(field)
    const raw = `宿主执行收据｜工作区：${JSON.stringify(workspacePath)}｜权限：read-only\n日志：${workspacePath}log`
    for (const parts of [deliveryParts(`${raw}\n\nWorker 正文（不作为宿主证据）：\n完成`, false),
      deliveryParts('完成', false, { receipt: { ...receipt, legacySummary: raw } })]) {
      const result = JSON.stringify(Array.from(parts))
      expect(result).not.toMatch(/private|owner/u)
      expect(result).toContain('工作区：\\"work\\"｜权限')
    }
  })

  it.each(['/', 'C:\\', '', null])('uses a safe workspace label for root or missing paths (%s)', workspacePath => {
    expect(JSON.stringify(Array.from(deliveryParts('完成', false, { receipt: { ...receipt, workspacePath } })))).toContain('工作区：—')
  })

  it('uses orange for semantic denials but prioritizes any hard redline', () => {
    const semantic = { ...denied, source: 'semantic' as const, summary: '未授权覆盖文件' }
    const parts = (guardInterceptions: StudioGuardAuditSummary[]) => Array.from(deliveryParts('已停止', false, { guardInterceptions }))
    expect(parts([semantic])).toMatchObject([{ card: { header: { template: 'orange', title: { content: 'Guard 未批准' } } } }])
    expect(JSON.stringify(parts([semantic]))).toContain('未授权覆盖文件')
    expect(parts([semantic, denied])).toMatchObject([{ card: { header: { template: 'red' } } }])
  })

  it('keeps the reply first and folds structured and historical evidence, never parsing GUI input', () => {
    const raw = '宿主执行收据｜旧任务\n历史检查', text = `${raw}\n\nWorker 正文（不作为宿主证据）：\n正文`
    const body = { tag: 'markdown', content: '正文' }
    expect(Array.from(deliveryParts('正文', false, { receipt }))).toMatchObject([{ card: { body: { elements: [body, panels[0]] } } }])
    for (const entries of [Array.from(deliveryParts(text, false)), Array.from(deliveryParts('正文', false, { receipt: { ...receipt, legacySummary: raw } }))]) {
      expect(entries).toMatchObject([{ card: { body: { elements: [body, { ...collapsed('执行收据 · 历史记录'), elements: [{ content: raw }] }] } } }])
    }
    expect(Array.from(deliveryParts(text, true))).toEqual([{ card: Array.from(messageCards(text, true))[0] }])
  })

  it('keeps all reply code points and reserves evidence only on the first and last pages', () => {
    const text = '文🧪"\\'.repeat(6_000)
    const cards = Array.from(deliveryParts(text, false, evidence), part => {
      if (!('card' in part)) throw new Error('Expected a card')
      expect(bytes(part.card)).toBeLessThanOrEqual(CARD_CONTENT_BYTES)
      return part.card
    })
    expect(cards).toHaveLength(Array.from(messageCards(text, false)).length)
    expect(cards[0]).toMatchObject({ header: { template: 'red' }, body: { elements: [expect.anything(), collapsed('查看技术详情'), { tag: 'hr' }, { tag: 'markdown' }] } })
    for (const card of cards.slice(1)) expect(card).not.toHaveProperty('header')
    expect(cards.at(-1)!.body.elements).toMatchObject([{ tag: 'markdown' }, ...panels])
    expect(cards.map((card, i) => (card.body.elements[i ? 0 : 3] as { content: string }).content).join('')).toBe(text)
  })

  it('degrades oversized evidence in place and budgets the serialized plain text fallback', () => {
    const huge = '🧪'.repeat(10_000)
    const fields = { ...evidence, receipt: { ...receipt, checks: [{ ...receipt.checks[0]!, output: huge }] }, guardInterceptions: [{ ...denied, reason: huge }] }
    const compact = Array.from(deliveryParts('完成', false, fields))
    expect(compact).toMatchObject([{ card: { body: { elements: [expect.anything(), collapsed('查看技术详情'), { tag: 'hr' }, { content: '完成' }, ...panels] } } }])
    expect(JSON.stringify(compact)).toContain('…')
    const exact = CARD_CONTENT_BYTES - bytes(Array.from(messageCards('', false))[0])
    for (const length of [26_900, exact]) {
      const body = 'x'.repeat(length), result = Array.from(deliveryParts(body, false, fields))
      expect(result).toHaveLength(1)
      const part = result[0]!
      expect(bytes('card' in part ? part.card : part)).toBeLessThanOrEqual(CARD_CONTENT_BYTES)
      if (length === exact) expect(part).toMatchObject({ text: expect.stringContaining(body) })
      else expect(part).toMatchObject({ card: { header: { template: 'red' }, body: { elements: [expect.anything(), { tag: 'hr' }, { content: body },
        { text: { content: expect.stringMatching(/执行收据.*Guard 已自动放行/) } }] } } })
    }
  })

  it('renders a native collapsed panel with literal, bounded mobile details and a total count', () => {
    const second = { ...approval, toolName: 'bash', targetSummary: 'git diff', riskLevel: 'medium' as const,
      reason: '仅查看差异', authorizedByQuote: null }
    const { body } = oneCard('完成', false, [approval, second])
    expect(body.elements).toEqual([{ tag: 'markdown', content: '完成' }, {
      tag: 'collapsible_panel', expanded: false, header: { title: { tag: 'plain_text', content: 'Guard 已自动放行 2 项操作' },
        icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', size: '16px 16px' }, icon_position: 'right', icon_expanded_angle: -180 },
      border: { color: 'grey', corner_radius: '6px' }, vertical_spacing: '4px', padding: '8px 10px 8px 10px',
      elements: [{ tag: 'markdown', content: '- write · report.md（低风险）：限定报告目录；授权原话：「请更新报告」\n- bash · git diff（中风险）：仅查看差异' }],
    }])
    const many = Array.from({ length: 500 }, () => ({ ...approval, authorizedByQuote: '<at id=all></at>\n' + '🧪'.repeat(400) }))
    const panel = oneCard('完成', false, many).body.elements[1] as { elements: { content: string }[] }
    const content = panel.elements[0]!.content
    expect(content).toContain('另有 488 项'); expect(content).not.toContain('<at'); expect(content).toContain('…')
    expect(content).not.toContain('🧪'.repeat(64)); expect(content.isWellFormed()).toBe(true)
  })

  it.each([false, true])('keeps the detailed panel at the exact UTF-8 boundary, then compacts or falls back in-place (gui=%s)', gui => {
    const entries = [{ ...approval, targetSummary: '🧪'.repeat(80), reason: '中'.repeat(90) }]
    const prefix = '中🧪\\"', full = oneCard(prefix, gui, entries)
    const exact = prefix + 'x'.repeat(28_000 - bytes(full))
    const boundary = oneCard(exact, gui, entries)
    expect(bytes(boundary)).toBe(28_000); expect(boundary.body.elements[1]).toEqual(full.body.elements[1])
    const compact = oneCard(exact + 'x', gui, entries).body.elements[1]
    expect(compact).toMatchObject({ tag: 'collapsible_panel', expanded: false, elements: [{ tag: 'markdown', content: expect.stringContaining('…') }] })
    expect(bytes(compact)).toBeLessThan(bytes(full.body.elements[1]))
    const summary = { tag: 'div', text: { tag: 'plain_text', content: '附件仅支持在 Web Studio 下载。' } }
    const root = Array.from(deliveryParts(exact, gui, { guardApprovals: entries }, true))[0]!
    if (!('card' in root)) throw new Error('Expected the root card')
    const patched = root.patch!(summary.text.content)!
    expect(patched.body.elements).toEqual([boundary.body.elements[0], summary, compact]); expect(bytes(patched)).toBeLessThanOrEqual(28_000)
    const base = Array.from(messageCards('', gui))[0]!, block = { tag: 'div', text: { tag: 'plain_text', content: footer } }
    const footerBoundary = 'x'.repeat(28_000 - bytes({ ...base, body: { elements: [...base.body.elements, block] } }))
    const short = oneCard(footerBoundary, gui, entries)
    expect(bytes(short)).toBe(28_000); expect(short.body.elements[1]).toEqual(block)
    expect(Array.from(deliveryParts(footerBoundary + 'x', gui, { guardApprovals: entries }))).toEqual([{ text: `${footerBoundary}x\n\n${footer}` }])
    expect(Array.from(deliveryParts('完成', gui))).toEqual([{ card: Array.from(messageCards('完成', gui))[0] }])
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

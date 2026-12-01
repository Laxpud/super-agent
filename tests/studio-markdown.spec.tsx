// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { Markdown } from '../src/studio-web/markdown.tsx'
import { en, type T } from '../src/studio-web/locales.ts'

const t = ((key: keyof typeof en) => en[key]) as T
globalThis.IS_REACT_ACT_ENVIRONMENT = true
let root: Root | undefined
function render(text: string) {
  const host = document.createElement('div')
  root = createRoot(host)
  act(() => root!.render(<Markdown text={text} t={t} />))
  return host
}
afterEach(() => { act(() => root?.unmount()); vi.unstubAllGlobals() })

it('renders headings, lists, paragraphs, quotations, inline formatting and a scrollable GFM table', () => {
  const headings = Array.from({ length: 6 }, (_, i) => `${'#'.repeat(i + 1)} Heading ${i + 1}`)
  const view = render([...headings, '', 'one', 'two', '', '> **quoted** and *italic*', '> ~~gone~~ or `code`', '',
    '- first', '- second', '3. third', '4. fourth', '---', '| Name | Unit |', '| :--- | ---: |', '| **Length** | metres |'].join('\n'))
  for (const [i] of headings.entries()) expect(view.querySelector(`h${i + 1}`)?.textContent).toBe(`Heading ${i + 1}`)
  expect(view.querySelector('p')?.textContent).toBe('one\ntwo')
  for (const [tag, text] of [['strong', 'quoted'], ['em', 'italic'], ['del', 'gone'], ['code', 'code']]) {
    expect(view.querySelector(`blockquote ${tag}`)?.textContent).toBe(text)
  }
  expect(Array.from(view.querySelectorAll('li'), li => li.textContent)).toEqual(['first', 'second', 'third', 'fourth'])
  expect(view.querySelector('ol')?.start).toBe(3)
  expect(view.querySelector('hr')).not.toBeNull()
  expect(view.querySelector('.as-table-scroll th')?.textContent).toBe('Name')
  expect(view.querySelector('td strong')?.textContent).toBe('Length')
})

it('copies fenced code literally, reports success and allows manual copying on clipboard failure', async () => {
  const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('unavailable'))
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  const code = 'const tag = "<img>"\n```\n[example](file:///tmp/a)'
  const view = render(`\`\`\`\`ts\n${code}\n\`\`\`\``)
  const button = view.querySelector('button')!
  expect(button.textContent).toBe(en.copyCode)
  expect(view.querySelector('pre code')?.textContent).toBe(code)
  expect(view.querySelector('img, a')).toBeNull()
  await act(async () => button.click())
  expect(writeText).toHaveBeenCalledExactlyOnceWith(code)
  expect(view.querySelector('[role="status"]')?.textContent).toBe(en.copied)
  await act(async () => button.click())
  expect(view.querySelector('[role="status"]')?.textContent).toBe(en.copyFailed)
})

it('never produces raw HTML, handlers or non-HTTP anchors and renders local link labels as code', () => {
  const raw = '<img src=x onerror="alert(1)"> <script>alert(1)</script>'
  const view = render(`${raw}\n[bad](JaVaScRiPt:alert(1)) [data](data:text/html,hi) [local](/tmp/log) [file](file:///tmp/a)\n`
    + '[docs](https://example.org/docs_(v1)) http://example.org/help. [source](</dir/a b>)')
  expect(view.textContent).toContain(raw)
  expect(view.querySelector('img, script, [onerror]')).toBeNull()
  expect(Array.from(view.querySelectorAll('code'), el => el.textContent)).toEqual(['local', 'file', 'source'])
  const anchors = Array.from(view.querySelectorAll('a'))
  expect(anchors.map(a => a.href)).toEqual(['https://example.org/docs_(v1)', 'http://example.org/help'])
  for (const a of anchors) expect([a.target, a.rel]).toEqual(['_blank', 'noopener noreferrer'])
})

// @vitest-environment jsdom
import { act, type ComponentType } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type {} from 'vitest/jsdom'
import { DRAFT_DELEGATE, DRAFT_READ, STUDIO_API, STUDIO_EVENTS, STUDIO_HEADER, WORKER_DELEGATE, WORKER_READ, type StudioMessage, type StudioOp, type StudioPending, type StudioSessionRecord,
  type StudioState } from '../src/studio/protocol.ts'
import { STUDIO_TASK_STATUSES, type StudioAssetSummary, type StudioAssetStorageStats, type StudioGuardAuditSummary, type StudioPreference, type StudioProjectArchive, type StudioProjectSummary, type StudioTaskSummary } from '../src/studio/protocol.ts'
import type { ConfigurationSnapshot } from '../src/studio/settings-protocol.ts'
import { formatLocalTime, formatUpdateConfirmation } from '../src/studio/presentation.ts'
import { apply } from '../src/studio-web/index.tsx'
import { STUDIO_WEB_BUILD_ID } from '../src/studio-web/api.ts'
import { subscribeStudioEvents } from '../src/studio-web/events.ts'
import { createQuery } from '../src/studio-web/query.ts'
import { GIT_CONFLICT_CHOICES, GUARD_PENDING_CHOICES, GUARD_PENDING_PREFIX, SELF_UPDATE_CHOICES, STUDIO_HEALTH, type StudioSelfUpdateRecord } from '../src/studio/protocol.ts'
import { en, NS, zh, type T } from '../src/studio-web/locales.ts'

globalThis.IS_REACT_ACT_ENVIRONMENT = true
const translator = (dict: typeof zh) => ((key: keyof typeof en, vars?: Record<string, unknown>) => dict[key].replace(/\{(\w+)\}/g,
  (match, id: string) => String(vars?.[id] ?? match))) as T
const t = translator(en)

interface Entry {
  options: { name: string; id?: string; key?: string; label?: () => string; locale?: string }
  Component: ComponentType<Record<string, unknown>>
}
function slots() {
  const entries: Entry[] = []
  const registerLocale = vi.fn()
  apply({
    effect: (effect: () => unknown) => effect(),
    locale: { register: registerLocale, bind: () => t, getLocale: () => ({ active: 'en' }) },
    slots: {
      inject: (_slot: string, register: () => Iterable<unknown> | (() => void)) => {
        const result = register()
        if (typeof result !== 'function') [...result]
      },
      register: (options: Entry['options'], Component: Entry['Component']) => { entries.push({ options, Component }); return () => {} },
    },
  } as never)
  return { entries, registerLocale, main: entries.find(entry => entry.options.name === 'main')!,
    icon: entries.find(entry => entry.options.name === 'sidebar.panellist')! }
}

const roots: { root: Root; host: HTMLElement }[] = []
async function render({ Component }: Entry, props: Record<string, unknown> = {}) {
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  roots.push({ root, host })
  await act(async () => { root.render(<Component t={t} {...props} />) })
  return host
}
// 显式使用 jsdom 的浏览器存储，避免 Vitest 保留 Node 26 未配置存储文件时的空 localStorage。
beforeEach(() => { vi.stubGlobal('localStorage', jsdom.window.localStorage) })
afterEach(() => {
  act(() => { for (const { root, host } of roots.splice(0)) { root.unmount(); host.remove() } })
  vi.restoreAllMocks()
  vi.useRealTimers()
  window.localStorage.removeItem('agent-studio.send-key-mode')
  vi.unstubAllGlobals()
})

function node<E extends HTMLElement>(selector: string, root: ParentNode = document): E {
  const value = root.querySelector<E>(selector)
  if (!value) throw new Error(`Missing element: ${selector}`)
  return value
}
function button(label: string, root: ParentNode = document) {
  const value = Array.from(root.querySelectorAll('button')).find(item => item.textContent?.trim() === label)
  if (!value) throw new Error(`Missing button: ${label}`)
  return value
}
async function click(target: string | HTMLElement, root?: ParentNode) {
  await act(async () => { (typeof target === 'string' ? button(target, root) : target).click() })
}
function readingText(root: HTMLElement) {
  const copy = root.cloneNode(true) as HTMLElement
  copy.querySelectorAll('details.as-tech:not([open])').forEach(details => details.remove())
  return copy.textContent
}
async function expectCopy(root: HTMLElement, id: string) {
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  await click(en.copyTechId, root)
  expect(writeText).toHaveBeenCalledWith(id)
  expect(root.textContent).toContain(en.copied)
}
async function expectTechnicalFields(root: HTMLElement, values: string[]) {
  const details = node<HTMLDetailsElement>('details.as-tech', root)
  expect(details.open).toBe(false)
  for (const value of values) expect(readingText(root)).not.toContain(value)
  await click(node('summary', details))
  expect(details.open).toBe(true)
  for (const value of values) {
    const row = [...details.querySelectorAll('dd')].find(item => item.querySelector('code')?.textContent === value)
    expect(row).toBeDefined()
    await expectCopy(row!, value)
  }
}
async function change(field: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!.call(field, value)
    field.dispatchEvent(new Event(field instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
  })
}
const back = () => click(node('.as-back'))
const compose = () => node<HTMLTextAreaElement>('.as-composer textarea')
const at = Date.UTC(2026, 10, 24, 8)
const message = (id: string, text: string, data: Partial<StudioMessage> = {}): StudioMessage => ({
  id, text, sequence: 1, conversationId: 'assistant', role: 'user', channel: 'gui', createdAt: at, replyCount: 0, ...data,
})
const record: StudioSessionRecord = { id: 'session-1', conversationId: 'assistant', createdAt: at, role: 'worker' }
const legacyRecord: StudioSessionRecord = { ...record, id: 'historic-worker', role: 'draft-worker', readonlyLegacy: true }
const confirmation: StudioPending = { id: 'waiting-1', conversationId: 'project-a', kind: 'confirmation', requester: 'Leader A',
  title: 'Approve deployment', detail: 'Specific request', taskId: 'task-1', messageId: 'source-in-project', options: ['Approve', 'Decline'],
  acceptsText: false, mobile: 'unsupported', state: 'pending', createdAt: at }
function deferred<T>() {
  let resolve!: (result: T) => void
  const promise = new Promise<T>(complete => { resolve = complete })
  return { resolve, promise }
}
interface Request { op: StudioOp; input: Record<string, unknown>; signal?: AbortSignal }
function server(handle: (request: Request) => unknown = () => undefined, events?: (init: RequestInit) => Response,
  assets?: (url: URL, init: RequestInit) => Response | Promise<Response>) {
  const state: StudioState = { projects: [{ id: 'project-a', name: 'Project A', objective: 'Release', workspacePath: null, state: 'active', managementEpoch: 1 }], pendingCount: 0,
    settings: { revision: 3, assistant: null, leader: { provider: 'p1', model: 'm1' } }, feishu: 'offline' }
  const requests: Request[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    if (url === STUDIO_EVENTS) return events?.(init) ?? new Response(null, { status: 503 })
    if (assets && url.startsWith(`${STUDIO_API}/assets/`)) {
      expect(init.credentials).toBe('same-origin')
      expect(new Headers(init.headers).get(STUDIO_HEADER)).toBe('1')
      return assets(new URL(url, 'http://localhost'), init)
    }
    expect(url).toBe(STUDIO_API)
    expect(init.method).toBe('POST')
    expect(init.credentials).toBe('same-origin')
    expect(new Headers(init.headers).get(STUDIO_HEADER)).toBe('1')
    expect(new Headers(init.headers).get('content-type')).toBe('application/json')
    const request = { ...JSON.parse(String(init.body)), signal: init.signal } as Request
    requests.push(request)
    const handled = await handle(request)
    if (handled instanceof Response) return handled
    if (handled !== undefined) return Response.json(handled)
    if (request.op === 'state') return Response.json(state)
    if (request.op === 'models') return Response.json([{ provider: 'p1', model: 'm1', label: 'Model One', reasoningEfforts: ['low', 'high'] }])
    return Response.json({ items: [] })
  }))
  return { state, requests }
}

it('adds a localized Agent Studio entry, shares state with its pending-only badge, and preserves tool presentation', async () => {
  const app = server()
  const { main, icon, registerLocale, entries } = slots()
  app.state.pendingCount = 2
  expect(main.options).toMatchObject({ name: 'main', key: 'agent-studio', locale: NS })
  expect(icon.options.id).toBe(main.options.key)
  expect(icon.options.label?.()).toBe('Agent Studio')
  expect(registerLocale).toHaveBeenCalledWith(NS, { en, zh })
  const glyph = await render(icon, { size: 16, active: false })
  const panel = await render(main)
  expect(node('h2', panel).textContent).toBe(en.assistant)
  expect(glyph.querySelector(`[title="${t('pendingCount', { count: 2 })}"]`)?.textContent).toBe('2')
  expect(app.requests.filter(request => request.op === 'state')).toHaveLength(1)
  app.state.pendingCount = 0
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(glyph.querySelector('[title]')).toBeNull()
  const tools = entries.filter(entry => entry.options.name === 'tool.call.toolview')
  expect(tools.map(tool => tool.options.key)).toEqual([WORKER_DELEGATE, WORKER_READ, DRAFT_DELEGATE, DRAFT_READ])
  for (const tool of tools) {
    const view = await render(tool, { phase: 'result', useDisclosure: () => ({ expanded: true, toggle: () => {} }),
      block: { meta: { title: 'Saved receipt', text: '<b>Literal tool text</b>' }, content: [], isError: false } })
    expect(node('pre', view).textContent).toBe('<b>Literal tool text</b>')
    expect(view.querySelector('b')).toBeNull()
  }
})

const studioUpdate = { kind: 'update', scope: 'studio' } as const
function eventStream() {
  let stream!: ReadableStreamDefaultController<Uint8Array>
  return {
    open: () => new Response(new ReadableStream<Uint8Array>({ start(controller) { stream = controller } }), { headers: { 'content-type': 'text/event-stream' } }),
    close: () => stream.close(),
    frame: (event: object) => act(async () => {
      for (const part of [': keepalive\r\n\r\nda', `ta: ${JSON.stringify(event)}\r\n`, '\r\n']) stream.enqueue(new TextEncoder().encode(part))
    }),
  }
}

it('refreshes state and timeline on fragmented SSE frames and limits live work to this topic and the latest page', async () => {
  const owner = message('wip', 'Check this', { status: 'queued' })
  const events = eventStream()
  let signal!: AbortSignal, include = true
  const app = server(({ op }) => op === 'timeline' ? { items: include ? [owner] : [], next: 42 } : undefined, init => {
    expect(init.credentials).toBe('same-origin')
    expect(new Headers(init.headers).get(STUDIO_HEADER)).toBe('1')
    expect(new Headers(init.headers).get('accept')).toBe('text/event-stream')
    signal = init.signal!
    return events.open()
  })
  const { frame } = events
  const panel = await render(slots().main)
  const working = () => node('.as-working', panel).textContent
  expect(working()).toContain(en['work.queued'])
  owner.status = 'running'
  const update = studioUpdate
  await frame(update)
  expect(working()).toContain(en['work.thinking'])
  for (const op of ['state', 'timeline']) expect(app.requests.filter(req => req.op === op)).toHaveLength(2)
  const activity = { kind: 'activity', conversationId: 'assistant', messageId: owner.id, phase: 'responding' }
  await frame({ ...activity, topicId: 'other' }); expect(working()).not.toContain(en['work.responding'])
  await frame(activity); expect(working()).toContain(en['work.responding'])
  owner.status = 'completed'; await frame(update); expect(panel.querySelector('.as-working:not([aria-hidden])')).toBeNull()
  include = false; await frame(update); await frame({ ...activity, messageId: 'just-accepted' }); expect(working()).toContain(en['work.responding'])
  await click(en.olderMessages); await frame(activity); expect(panel.querySelector('.as-working')).toBeNull()
  const mounted = roots.pop()!
  act(() => mounted.root.unmount()); mounted.host.remove()
  expect(signal.aborted).toBe(true)
})

it('rereads snapshots on reconnect without a data frame and cancels a pending reconnect on unmount', async () => {
  vi.useFakeTimers()
  const events = eventStream(), connect = vi.fn(events.open)
  let text = 'Before disconnect'
  const app = server(({ op }) => op === 'timeline' ? { items: [message('latest', text)] } : undefined, connect)
  const panel = await render(slots().main)
  expect(node('[data-message-id="latest"]', panel).textContent).toContain(text)
  await act(async () => { events.close() })
  text = 'Completed while disconnected'
  app.state.pendingCount = 1
  await act(async () => { await vi.advanceTimersByTimeAsync(499) })
  expect(panel.textContent).not.toContain(text)
  await act(async () => { await vi.advanceTimersByTimeAsync(1) })
  expect(connect).toHaveBeenCalledTimes(2)
  expect(node('[data-message-id="latest"]', panel).textContent).toContain(text)
  expect(node('.as-nav .as-count', panel).textContent).toBe('1')
  for (const op of ['state', 'timeline']) expect(app.requests.filter(request => request.op === op)).toHaveLength(2)

  await act(async () => { events.close() })
  const mounted = roots.pop()!
  await act(async () => { mounted.root.unmount(); mounted.host.remove() })
  expect(vi.getTimerCount()).toBe(0)
  await vi.advanceTimersByTimeAsync(60_000)
  expect(connect).toHaveBeenCalledTimes(2)
})

it.each([401, 403])('does not retry the event stream after HTTP %i', async status => {
  vi.useFakeTimers()
  const fetch = vi.fn(async () => new Response(null, { status })), notify = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const stop = subscribeStudioEvents(notify)
  await vi.advanceTimersByTimeAsync(60_000)
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(notify).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
  stop()
})

it('publishes each completed snapshot during a reload burst, coalesces trailing reads, and never rolls back a write receipt', async () => {
  const reads: ReturnType<typeof deferred<number>>[] = []
  const query = createQuery(() => { const read = deferred<number>(); reads.push(read); return read.promise })
  const seen: number[] = []
  const stop = query.subscribe(() => seen.push(query.getSnapshot().data!))
  for (let i = 0; i < 3; i++) {
    for (let burst = 0; burst < 20; burst++) query.reload()
    expect(reads).toHaveLength(i + 1)
    const read = reads[i]!
    read.resolve(i); await read.promise
    expect(seen.at(-1)).toBe(i)
    expect(reads).toHaveLength(i + 2)
  }
  query.reconcile(() => 10)
  reads[3]!.resolve(3); await reads[3]!.promise
  expect(seen).toEqual([0, 1, 2, 10])
  reads[4]!.resolve(11); await reads[4]!.promise
  expect(seen).toEqual([0, 1, 2, 10, 11])
  expect(reads).toHaveLength(5)
  stop()
})

it.each([true, false])('keeps one working row through progress, then falls back to queued until both requests end (activeMessage=%s)', async withActive => {
  vi.useFakeTimers()
  const events = eventStream()
  const running = message('first', 'Execute', { status: 'running' }), queued = message('second', 'Follow up', { status: 'queued' })
  const items = [running, queued]
  const active = () => running.status === 'running' ? { id: running.id, status: running.status }
    : queued.status === 'queued' ? { id: queued.id, status: queued.status } : null
  server(({ op }) => op === 'timeline' ? { items, ...(withActive && { activeMessage: active() }) } : undefined, events.open)
  const panel = await render(slots().main)
  const working = () => node('.as-working:not([aria-hidden])', panel)
  expect(working().textContent).toContain(en['work.thinking'])
  const activity = { kind: 'activity', conversationId: 'assistant', phase: 'responding' }
  await events.frame({ ...activity, messageId: running.id })
  await events.frame({ ...activity, messageId: queued.id, phase: 'thinking' })
  expect(working().textContent).toContain(en['work.responding'])
  items.push(message('progress', 'Partial result', { role: 'assistant', channel: 'studio' }))
  await events.frame(studioUpdate)
  expect(node('[data-message-id="progress"]', panel).textContent).toContain('Partial result')
  expect(panel.querySelectorAll('.as-working')).toHaveLength(1)
  expect(working().textContent).toContain(en['work.responding'])
  running.status = 'completed'; await events.frame(studioUpdate)
  expect(working().textContent).toContain(en['work.queued'])
  queued.status = 'interrupted'; await events.frame(studioUpdate)
  expect(panel.querySelector('.as-working:not([aria-hidden])')).toBeNull()
  await act(async () => { await vi.advanceTimersByTimeAsync(160) })
  expect(panel.querySelector('.as-working')).toBeNull()
})

it('opens an older quote directly, keeps topic replies off the main timeline, and replies in place from the bottom composer', async () => {
  const root = message('root', 'Recent root', { channel: 'feishu', replyCount: 1, quote: { messageId: 'old', text: 'Old excerpt' } })
  const old = message('old', 'Original from an older page')
  const reply = message('reply', 'Topic reply', { topicId: root.id, channel: 'studio', role: 'assistant' })
  const app = server(({ op, input }) => {
    if (op === 'timeline') return input.topicId || input.threadRootId ? { items: [reply] } : input.before !== undefined ? { items: [old] } : { items: [root], next: 42 }
    if (op === 'message') return [root, old, reply].find(item => item.id === input.id)
    if (op === 'send') return message('accepted', String(input.text))
  })
  const sends = () => app.requests.filter(request => request.op === 'send')
  await render(slots().main)
  expect(document.body.textContent).toContain(en['channel.feishu'])
  expect(document.body.textContent).not.toContain('Topic reply')
  expect(document.activeElement).toBe(node('h2'))
  expect(node('.as-timeline').tabIndex).toBe(0)
  expect(node('.as-message .as-quote').textContent).toContain(`${en['role.user']}: Old excerpt`)
  await click(node('.as-message .as-quote'))
  expect(app.requests.at(-1)).toMatchObject({ op: 'message', input: { conversationId: 'assistant', id: 'old' } })
  expect(node('[data-focused][data-message-id="old"]').textContent).toContain(old.text)
  await back()
  await click(en.olderMessages)
  expect(app.requests.at(-1)).toMatchObject({ op: 'timeline', input: { before: 42 } })
  await click(en.quote)
  expect(node('.as-composer .as-quote').textContent).toContain(old.text)
  expect(document.activeElement).toBe(compose())
  await change(compose(), '  Main message with preserved spaces  ')
  await click(en.send)
  expect(sends()[0]?.input).toEqual({ conversationId: 'assistant', quoteId: 'old',
    text: '  Main message with preserved spaces  ', requestId: expect.any(String) })
  // 仿飞书：主时间线点「回复」留在原页，输入框上方出现可关闭的回复条。
  await click(en.reply, node('[data-message-id="root"]'))
  expect(node('h2').textContent).toBe(en.assistant)
  expect(document.activeElement).toBe(compose())
  expect(node('.as-composer .as-reply-bar').textContent).toBe(`×${t('replyToAuthor', { author: en['role.user'] })}: ${root.text}`)
  await click(node(`.as-reply-bar button[aria-label="${en.cancelReply}"]`))
  expect(document.querySelector('.as-reply-bar')).toBeNull()
  expect(document.activeElement).toBe(compose())
  await click(en.reply, node('[data-message-id="root"]'))
  await change(compose(), 'Answer the root')
  await click(en.send)
  expect(sends().at(-1)?.input).toMatchObject({ conversationId: 'assistant', replyTo: 'root', text: 'Answer the root' })
  expect(node('h2').textContent).toBe(en.assistant)
  expect(document.querySelector('.as-reply-bar')).toBeNull()
  expect(compose().value).toBe('')
  await click(en.openTopicOne)
  expect(node('h2').textContent).toBe(en.threadDetail)
  expect(document.activeElement).toBe(node('h2'))
  await click(en.reply, node('[data-message-id="reply"]'))
  expect(node('h2').textContent).toBe(en.threadDetail)
  expect(document.activeElement).toBe(compose())
  await change(compose(), 'Answer the topic reply')
  await click(en.send)
  expect(sends().at(-1)?.input).toMatchObject({ conversationId: 'assistant', replyTo: 'reply' })
  await back()
  expect(document.body.textContent).not.toContain(reply.text)
  expect(document.activeElement).toBe(node('h2'))
})

it('switches topic replies in the main timeline from settings at once, across devices, and restores the switch when saving fails', async () => {
  let shown = true, reject = false
  const app = server(({ op, input }) => {
    if (op === 'state') return { ...app.state, uiPreferences: { showTopicRepliesInMain: shown } }
    if (op === 'uiPreferences') {
      if (reject) return Response.json({ error: 'Storage is read-only' }, { status: 500 })
      shown = input.showTopicRepliesInMain as boolean
      return { showTopicRepliesInMain: shown }
    }
  })
  const timelines = () => app.requests.filter(request => request.op === 'timeline')
  const panel = await render(slots().main)
  expect(timelines().at(-1)?.input).toEqual({ conversationId: 'assistant', includeTopics: true })
  await click(en.settings, panel)
  const toggle = () => node<HTMLInputElement>('.as-switch input', panel)
  expect(node('.as-switch', panel).textContent).toBe(en.showTopicReplies)
  expect(document.getElementById(toggle().getAttribute('aria-describedby')!)?.textContent).toBe(en.showTopicRepliesHint)
  expect(toggle().checked).toBe(true)
  const states = app.requests.filter(request => request.op === 'state').length
  await click(toggle())
  expect(app.requests.filter(request => request.op === 'uiPreferences').map(request => request.input)).toEqual([{ showTopicRepliesInMain: false }])
  expect(app.requests.filter(request => request.op === 'state').length).toBeGreaterThan(states)
  expect(toggle().checked).toBe(false)
  expect(node('.as-view-heading', panel).textContent).not.toContain(en.settingsDirty)
  await click(en.assistant, node('.as-nav', panel))
  expect(timelines().at(-1)?.input).toEqual({ conversationId: 'assistant', includeTopics: false })
  await click(en.settings, panel)
  reject = true
  await click(toggle())
  expect(toggle().checked).toBe(false)
  expect(node('.as-switch-field [role="alert"]', panel).textContent).toContain(en.uiPreferenceFailed)
  expect(zh.showTopicReplies).toBe('在主时间线中显示话题回复')
})

it('bubbles topic replies into the main timeline behind a reply header that opens the topic page, and refreshes on topic activity', async () => {
  const later = at + 60_000
  const root = message('root', 'Plan the release', { replyCount: 2, directReplyCount: 2 })
  const first = message('first', 'Working on it', { role: 'assistant', topicId: 'root', replyTo: 'root', createdAt: later, directReplyCount: 1,
    replyPreview: { messageId: 'root', role: 'user', text: 'Plan the release', topicId: 'root' } })
  const second = message('second', 'Ship it on Friday', { role: 'assistant', topicId: 'root', replyTo: 'first', createdAt: later,
    replyPreview: { messageId: 'first', role: 'assistant', text: 'Working on it', topicId: 'root' } })
  const events = eventStream()
  const app = server(({ op, input }) => {
    if (op === 'timeline') return input.topicId ? { items: [first, second] } : { items: [root, first, second], topicCount: 1 }
    if (op === 'message') return [root, first, second].find(item => item.id === input.id)
  }, events.open)
  const timelines = () => app.requests.filter(request => request.op === 'timeline')
  await render(slots().main)
  expect(timelines()[0]?.input).toEqual({ conversationId: 'assistant', includeTopics: true })
  expect(document.querySelector('[data-message-id="root"] .as-reply-context')).toBeNull()
  expect(node('[data-message-id="first"] .as-bubble > .as-reply-context').textContent)
    .toContain(`${t('replyToAuthor', { author: en['role.user'] })}: Plan the release`)
  expect(node('[data-message-id="second"] .as-bubble > .as-reply-context').textContent)
    .toContain(`${t('replyToAuthor', { author: en['role.assistant'] })}: Working on it`)
  // 同一话题、同一作者的相邻回复也各自成组，回复头不会被合并到上一条气泡里。
  expect(Array.from(document.querySelectorAll<HTMLElement>('[data-message-id]'), row => row.dataset.group)).toEqual(['single', 'single', 'single'])
  expect(document.querySelectorAll('.as-replies')).toHaveLength(1)
  expect(button(t('openTopic', { count: 2 }), node('[data-message-id="root"]'))).toBeDefined()
  expect(node('.as-topics-entry').textContent).toBe(t('topicsCount', { count: 1 }))
  const reads = timelines().length
  const activity = { kind: 'activity', conversationId: 'assistant', topicId: 'root', messageId: 'second', phase: 'thinking' }
  await events.frame(activity)
  expect(timelines()).toHaveLength(reads + 1)
  await events.frame(activity)
  expect(timelines()).toHaveLength(reads + 1)
  expect(document.querySelector('.as-working')).toBeNull()
  await click(node('[data-message-id="second"] .as-reply-context'))
  expect(timelines().at(-1)?.input).toEqual({ conversationId: 'assistant', topicId: 'root' })
  expect(node('h2').textContent).toBe(en.topic)
  expect(node('.as-view-heading p').textContent).toBe(t('topicFrom', { name: en.assistant }))
  expect(document.querySelector('.as-topics-entry')).toBeNull()
  expect(node('.as-topic-root').textContent).toContain(root.text)
  expect(node('.as-topic-root .as-topic-divider').textContent).toBe(t('topicReplies', { count: 2 }))
  expect(compose().placeholder).toBe(en.topicComposerPlaceholder)
  expect(document.querySelector('[data-message-id="first"] .as-reply-context')).toBeNull()
  await click(node('[data-message-id="second"] .as-reply-context'))
  expect(app.requests.at(-1)).toMatchObject({ op: 'message', input: { conversationId: 'assistant', id: 'first' } })
  expect(node('[data-focused][data-message-id="first"]').textContent).toContain(first.text)
  // 原消息页没有输入框；从这里回复会回到该对话的主时间线并带上回复条。
  await click(en.reply, node('[data-focused][data-message-id="first"]'))
  expect(node('h2').textContent).toBe(en.assistant)
  expect(node('.as-reply-bar').textContent).toContain(`${t('replyToAuthor', { author: en['role.assistant'] })}: Working on it`)
  expect(compose().placeholder).toBe(en.composerPlaceholder)
})

it('opens a message’s replies in a details page and keeps replying in that thread from the bottom composer', async () => {
  const root = message('root', 'Check the build', { replyCount: 1, directReplyCount: 1 })
  const answer = message('answer', 'Build is green', { role: 'assistant', topicId: 'root', replyTo: 'root', directReplyCount: 0,
    replyPreview: { messageId: 'root', role: 'user', text: 'Check the build', topicId: 'root' } })
  const app = server(({ op, input }) => {
    if (op === 'timeline') return input.threadRootId ? { items: [answer] } : { items: [root] }
    if (op === 'message') return root
    if (op === 'send') return message('sent', String(input.text), { topicId: 'root' })
  })
  const sends = () => app.requests.filter(request => request.op === 'send')
  await render(slots().main)
  expect(node('.as-topics-entry').textContent).toBe(en.topics)
  await click(en.openTopicOne, node('[data-message-id="root"]'))
  expect(app.requests.filter(request => request.op === 'timeline').at(-1)?.input).toEqual({ conversationId: 'assistant', threadRootId: 'root' })
  expect(node('h2').textContent).toBe(en.threadDetail)
  expect(node('.as-view-heading p').textContent).toBe(en.assistant)
  expect(node('.as-topic-root').getAttribute('aria-label')).toBe(en.threadDetail)
  expect(node('.as-topic-root').textContent).toContain(root.text)
  expect(node('.as-topic-root .as-topic-divider').textContent).toBe(en.openTopicOne)
  expect(node('.as-topic-root').querySelector('.as-replies')).toBeNull()
  expect(document.querySelector('[data-message-id="answer"] .as-reply-context')).toBeNull()
  expect(compose().placeholder).toBe(en.threadComposerPlaceholder)
  await change(compose(), 'Thanks')
  await click(en.send)
  expect(sends().at(-1)?.input).toMatchObject({ conversationId: 'assistant', text: 'Thanks', replyTo: 'root' })
  expect(node('h2').textContent).toBe(en.threadDetail)
  await click(en.reply, node('[data-message-id="answer"]'))
  expect(node('h2').textContent).toBe(en.threadDetail)
  expect(node('.as-reply-bar').textContent).toContain(`${t('replyToAuthor', { author: en['role.assistant'] })}: ${answer.text}`)
  await change(compose(), 'Which commit?')
  await click(en.send)
  expect(sends().at(-1)?.input).toMatchObject({ text: 'Which commit?', replyTo: 'answer' })
  expect(document.querySelector('.as-reply-bar')).toBeNull()
  await back()
  expect(node('h2').textContent).toBe(en.assistant)
})

it('lists a conversation’s topics by latest reply with running and pending badges and opens a topic page', async () => {
  const summary = (id: string, data: object = {}) => ({ topicId: id, conversationId: 'project-a', replyCount: 2, lastActivityAt: at + 1,
    root: { id, role: 'user', text: `Root ${id}`, createdAt: at }, latestReply: { id: `${id}-reply`, role: 'leader', text: `Latest ${id}`, createdAt: at + 1 },
    hasActive: false, hasPending: false, ...data })
  const items = [summary('b', { hasActive: true }), summary('a', { replyCount: 1, hasPending: true })]
  const app = server(({ op, input }) => {
    if (op === 'timeline') return input.topicId ? { items: [] } : { items: [], topicCount: 2 }
    if (op === 'topics') return { items, total: 2, ...(input.before === undefined && { next: 9 }) }
    if (op === 'message') return message(String(input.id), `Root ${input.id}`, { conversationId: 'project-a', replyCount: 2 })
  })
  const panel = await render(slots().main)
  const project = () => node<HTMLSelectElement>('.as-project-nav select', panel)
  await change(project(), 'project-a')
  await click(t('topicsCount', { count: 2 }))
  expect(app.requests.at(-1)).toEqual(expect.objectContaining({ op: 'topics', input: { conversationId: 'project-a' } }))
  expect(node('h2').textContent).toBe(en.topics)
  expect(node('.as-view-heading p').textContent).toBe(t('topicsHint', { name: 'Project A', count: 2 }))
  expect(project().value).toBe('project-a')
  const rows = () => Array.from(document.querySelectorAll<HTMLElement>('.as-topic-list .as-topic-row'))
  expect(rows().map(row => node('.as-topic-row-root', row).textContent)).toEqual(['Root b', 'Root a'])
  expect(node('.as-topic-row-latest', rows()[0]).textContent).toBe(`${en['role.leader']}: Latest b`)
  expect(rows()[0]!.textContent).toContain(en['topicState.active'])
  expect(rows()[0]!.textContent).not.toContain(en['topicState.pending'])
  expect(rows()[0]!.textContent).toContain(t('topicReplies', { count: 2 }))
  expect(rows()[1]!.textContent).toContain(en['topicState.pending'])
  expect(rows()[1]!.textContent).toContain(en.topicRepliesOne)
  await click(en.olderTopics)
  expect(app.requests.at(-1)).toEqual(expect.objectContaining({ op: 'topics', input: { conversationId: 'project-a', before: 9 } }))
  await click(en.newerTopics)
  await click(rows()[0]!)
  expect(app.requests.filter(request => request.op === 'timeline').at(-1)?.input).toEqual({ conversationId: 'project-a', topicId: 'b' })
  expect(node('h2').textContent).toBe(en.topic)
  expect(node('.as-view-heading p').textContent).toBe(t('topicFrom', { name: 'Project A' }))
  expect(node('.as-topic-divider').textContent).toBe(t('topicReplies', { count: 2 }))
  expect(compose().placeholder).toBe(en.topicComposerPlaceholder)
  expect([zh.topicComposerPlaceholder, zh.topicReplies, zh.threadDetail]).toEqual(['回复话题', '{count} 条话题回复', '详情页'])
  await back()
  expect(node('h2').textContent).toBe(en.topics)
})

it('places pending cards once at their anchors or above the composer and refreshes GUI and Feishu decisions with the global badge', async () => {
  vi.useFakeTimers()
  const owner = message('root', 'Start here'), notice = message('approve', 'Duplicate notice', { role: 'assistant', channel: 'studio' })
  let decision: StudioPending = { ...confirmation, id: notice.id, conversationId: 'assistant', messageId: owner.id }
  let question: StudioPending = { ...decision, id: 'unit', title: 'Which unit?', kind: 'question', options: [], acceptsText: true }
  let update: StudioPending = { ...decision, id: 'self-update', title: 'Switch release?', messageId: undefined }
  const app = server(({ op, input }) => {
    if (op === 'timeline') return { items: [owner, notice], pending: [decision, question, update] }
    if (op === 'pending') return { items: [confirmation, update, question, decision] }
    if (op === 'answer') {
      app.state.pendingCount--
      if (input.id === update.id) {
        expect(input.value).toBe('Decline')
        update = { ...update, answer: 'Decline', answeredBy: 'gui', state: 'resolved' }
        return update
      }
      expect(input).toEqual({ id: question.id, value: 'metres' })
      question = { ...question, answer: 'metres', answeredBy: 'gui', state: 'resolved' }
      return question
    }
  })
  app.state.pendingCount = 4
  await render(slots().main)
  const timeline = node('.as-timeline')
  expect(Array.from(timeline.querySelectorAll('article'), item => item.dataset.messageId ?? item.dataset.pendingId))
    .toEqual([owner.id, question.id, decision.id, update.id])
  expect(timeline.textContent).not.toContain('Duplicate notice')
  expect(timeline.lastElementChild?.textContent).toContain(update.title)
  expect(timeline.nextElementSibling).toBe(node('.as-composer'))
  await change(node('textarea', timeline), 'metres')
  await click(en.answer, timeline)
  expect(node('[data-pending-id="unit"]').textContent).toContain(en['answerFrom.gui'])
  const count = () => node('.as-nav .as-count')
  expect(count().textContent).toBe('3')
  decision = { ...decision, state: 'resolved', answer: 'Decline', answeredBy: 'feishu' }
  app.state.pendingCount--
  await act(async () => { await vi.advanceTimersByTimeAsync(4_000) })
  expect(node('[data-pending-id="approve"]').textContent).toContain(en['answerFrom.feishu'])
  expect(Array.from(node('[data-pending-id="approve"]').querySelectorAll('button'), el => el.textContent)).not.toContain('Approve')
  expect(count().textContent).toBe('2')
  await click('Decline', node('[data-pending-id="self-update"]'))
  expect(timeline.querySelector('[data-pending-id="self-update"]')).toBeNull()
  expect(count().textContent).toBe('1')
  await click(count().closest('button')!)
  expect(node(`[data-pending-id="${confirmation.id}"]`).textContent).toContain('Project A')
  expect(node('[data-pending-id="self-update"]').textContent).toContain('Assistant')
})

const deliveryReceipt = { taskId: 'task-1', taskDisplayCode: 'T-20261210-01', workspacePath: '/work', permission: 'read-only',
  changedFiles: [], overallCheckStatus: 'not_run', checks: [] } satisfies NonNullable<StudioMessage['receipt']>

it('decodes and folds delivery evidence below Markdown, including structured and raw historical receipts', async () => {
  const header = '宿主执行收据｜工作区 /work\n  保留原文 <test>', original = `${header}\n\nWorker 正文（不作为宿主证据）：\n**历史正文**`
  const items = [message('delivery', '**交付正文**', { role: 'assistant', receipt: { ...deliveryReceipt, permission: 'workspace-write',
    changedFiles: [{ path: 'src/app.ts', action: 'edit' }], omittedChangedFiles: 1, omittedChecks: 2, overallCheckStatus: 'failed',
    checks: [{ command: 'npm test', workdir: '/work/src', output: 'example failure', status: 'failed', exitCode: 7, signal: null, timedOut: false, aborted: false }] } }),
  message('projected', '正文', { role: 'leader', receipt: { ...deliveryReceipt, workspacePath: null, legacySummary: header } }),
  message('legacy', original, { role: 'assistant' }), message('empty', header, { role: 'assistant' }), message('paste', original)]
  server(({ op }) => op === 'timeline' ? { items } : undefined)
  const panel = await render(slots().main, { t: translator(zh) }), translate = translator(zh)
  const receipt = node<HTMLDetailsElement>('[data-message-id="delivery"] .as-markdown + details.as-receipt', panel)
  expect(receipt.previousElementSibling!.textContent).toBe('交付正文')
  expect(receipt.open).toBe(false); expect(receipt.dataset.tone).toBe('warn')
  expect(node('summary', receipt).textContent).toBe('执行收据 · 已改 2 个文件 · 3 项检查中有失败')
  await click(node('summary', receipt)); expect(receipt.open).toBe(true)
  for (const text of ['T-20261210-01', '/work', 'workspace-write', 'src/app.ts', 'npm test', '/work/src', 'example failure',
    translate('checkExitCode', { code: 7 }), translate('omittedFiles', { count: 1 }), translate('omittedChecks', { count: 2 })]) expect(receipt.textContent).toContain(text)
  for (const [id, body] of [['projected', '正文'], ['legacy', '历史正文'], ['empty', zh.receiptOnly]]) {
    const details = node<HTMLDetailsElement>(`[data-message-id="${id}"] .as-markdown + details`, panel)
    expect(details.previousElementSibling!.textContent).toBe(body)
    expect(details.open).toBe(false); expect(node('summary', details).textContent).toBe('执行收据 · 历史记录')
    await click(node('summary', details)); expect(node('.as-message-text', details).textContent).toBe(header)
  }
  expect(node('[data-message-id="paste"] .as-message-text', panel).textContent).toBe(original)
})

it.each(['en', 'zh'] as const)('shows collapsed approvals, visible interceptions and the task audit trail in %s', async locale => {
  const copy = locale === 'zh' ? zh : en, translate = translator(copy)
  const approve: StudioGuardAuditSummary = { auditId: 'approved', taskId: 'task-1', toolName: 'edit', targetSummary: 'reports/draft.md',
    requestedMode: null, decision: 'approve', riskLevel: 'low', summary: 'Update the draft', reason: 'The edit matches the named file.',
    authorizedByQuote: 'Update <draft> only.', isReview: true, reviewAttempt: 1, createdAt: at }
  const other: StudioGuardAuditSummary = { ...approve, auditId: 'second', toolName: 'read', targetSummary: '/materials/notes.md',
    summary: 'Read the notes', reason: 'The owner named this file.', authorizedByQuote: null, isReview: false, reviewAttempt: 0 }
  const denied: StudioGuardAuditSummary = { ...approve, auditId: 'denied', source: 'semantic', decision: 'deny', riskLevel: 'high',
    targetSummary: 'reports/', summary: '仅授权修改单个文件', reason: 'The request covers only one file.' }
  const hard: StudioGuardAuditSummary = { ...other, auditId: 'redline', source: 'hard-redline', decision: 'deny', riskLevel: 'high',
    targetSummary: '/protected/store', reason: 'STUDIO_TOOL_FORBIDDEN: Protected host location in shell proposal' }
  const guardAudits: StudioGuardAuditSummary[] = [denied, hard,
    approve, other, { ...other, auditId: 'escalated', decision: 'escalate', riskLevel: 'medium', reason: 'The destination is unclear.' },
  ]
  const task: StudioTaskSummary = { displayCode: 'T-20261210-01', taskId: approve.taskId, title: 'Prepare report', requestText: 'Update the draft.', status: 'delivered',
    projectId: null, projectName: null, conversationId: 'assistant', workerSessionId: null, sourceSessionId: null, sourceMessageId: null,
    assigneeBotId: null, requesterBotId: null, workspacePath: '/work', permission: 'workspace-write', authorizationVersion: 1,
    resultSummary: null, checkResult: null, externalJob: null, artifacts: [], createdAt: at, updatedAt: at }
  server(({ op }) => op === 'task' ? { ...task, guardAudits } : op === 'tasks' ? { items: [task] } : op === 'timeline' ? { items: [
    message('ordinary', 'No decisions', { guardApprovals: [] }),
    message('denial', 'Try again', { role: 'assistant', guardInterceptions: [denied] }),
    message('report', '**Updated.**', { role: 'assistant', receipt: deliveryReceipt, guardApprovals: [approve, other], guardInterceptions: [denied, hard] }),
  ] } : undefined)
  const panel = await render(slots().main, { t: translate })
  expect(node('[data-message-id="ordinary"]', panel).querySelector('details')).toBeNull()
  const orange = node('[data-message-id="denial"] [data-card-tone="orange"]', panel)
  expect(node('.as-card-header h3', orange).textContent).toBe('Guard 未批准')
  expect(node('.as-interception > strong', orange).textContent).toBe(denied.summary)
  const red = node('[data-message-id="report"] [data-card-tone="red"]', panel)
  expect(node('.as-card-header h3', red).textContent).toBe('系统禁止此操作')
  expect(node('.as-card-header', red).textContent).toContain('已拦截 2 项操作')
  expect(node('.as-guard-interceptions + hr + .as-markdown strong', red).textContent).toBe('Updated.')
  expect(node('.as-markdown + .as-receipt > summary', red).textContent).toBe('执行收据 · 只读 · 未改文件')
  const disclosure = node<HTMLDetailsElement>('.as-receipt + .as-guard-disclosure', red), summary = node('summary', disclosure)
  expect(disclosure.open).toBe(false); expect(summary.textContent).toBe('Guard 已自动放行 2 项操作')
  const cards = node('.as-guard-interceptions', red)
  expect(node('[data-severity="error"] > strong', cards).textContent).toBe('已禁止访问受保护的宿主数据或本机凭据')
  for (const [entry, tone, badge] of [[denied, 'warn', copy.guardDenied], [hard, 'error', copy.guardHardRedline]] as const) {
    const card = node(`li[data-severity="${tone}"]`, cards)
    expect(node(`[data-tone="${tone}"]`, card).textContent).toBe(badge)
    const details = node<HTMLDetailsElement>('details', card)
    expect(details.open).toBe(false); expect(node('summary', details).textContent).toBe(copy.viewTechDetails)
    await click(node('summary', details)); expect(details.open).toBe(true)
    for (const text of [entry.toolName, entry.targetSummary, entry.reason]) expect(details.textContent).toContain(text)
    expect(card.textContent!.includes(copy['guardRisk.high'])).toBe(entry === denied)
    expect(card.textContent!.includes(translate('guardReviewAttempt', { count: 1 }))).toBe(entry === denied)
  }
  await click(summary); expect(disclosure.open).toBe(true)
  const actions = [...disclosure.querySelectorAll('li')]
  expect(actions.map(action => node('code', action).textContent)).toEqual([approve.toolName, other.toolName])
  expect(node('blockquote', actions[0]).textContent).toBe(approve.authorizedByQuote)
  expect(actions[1]!.querySelector('blockquote')).toBeNull()
  for (const text of [approve.targetSummary, copy['guardRisk.low'], approve.summary, approve.reason, translate('guardReviewAttempt', { count: 1 })]) {
    expect(actions[0]!.textContent).toContain(text)
  }
  expect(node<HTMLTimeElement>('time', actions[0]).dateTime).toBe(new Date(at).toISOString())
  await click(summary); expect(disclosure.open).toBe(false)
  await click(copy.tasks, panel); await click(node('.as-task-row', panel))
  const trail = [...node('.as-task-detail', panel).querySelectorAll('section')].find(section => section.querySelector('h4')?.textContent === copy.guardAudits)!
  const rows = [...trail.querySelectorAll('li')]; expect(rows).toHaveLength(guardAudits.length)
  for (const [index, entry] of guardAudits.entries()) {
    if (entry === hard) expect(node('.as-pill[data-tone="error"]', rows[index]).textContent).toBe(copy.guardHardRedline)
    for (const text of [entry === hard ? copy.guardHardRedline : entry === denied ? copy.guardDenied : copy[`guardDecision.${entry.decision}`], copy[`guardRisk.${entry.riskLevel}`], entry.toolName, entry.targetSummary, entry.reason]) {
      expect(rows[index]!.textContent).toContain(text)
    }
    expect(rows[index]!.textContent!.includes(translate('guardReviewAttempt', { count: 1 }))).toBe(entry.isReview)
    expect(rows[index]!.querySelector('blockquote')?.textContent ?? null).toBe(entry.authorizedByQuote)
  }
})

it.each(['merge_conflict', 'dirty_overlap'] as const)('shows %s as a choice-only Git conflict without replacing the manual blocker form', async reason => {
  const files = ['notes.md', 'src/two words.ts'], branchName = 'studio/report-7'
  const conflict: StudioPending = { ...confirmation, id: 'conflict', kind: 'blocked', conversationId: 'assistant',
    options: [...GIT_CONFLICT_CHOICES], acceptsText: false, conflict: { reason, branchName, conflictFiles: files, patchAssetId: 'patch' } }
  const manual = { ...conflict, id: 'manual', conflict: undefined, acceptsText: true, options: [] }
  const app = server(({ op, input }) => op === 'timeline' ? { items: [], pending: [conflict, manual] }
    : op === 'answer' ? { ...conflict, state: 'resolved', answeredBy: 'gui', answer: input.value } : undefined)
  const panel = await render(slots().main, { t: translator(zh) }), card = node('[data-pending-id="conflict"]', panel)
  expect(card.dataset.cardTone).toBe('orange')
  expect(node('.as-card-header h3', card).textContent).toBe(reason === 'dirty_overlap' ? '工作区未提交改动冲突' : '合并冲突')
  expect(card.textContent).toContain(branchName); expect(card.textContent).toContain('主工作区未被覆盖，.patch 补丁已保存为任务产物。')
  expect([...card.querySelectorAll('li code')].map(file => file.textContent)).toEqual(files)
  expect(card.querySelector('textarea')).toBeNull(); expect(card.textContent).not.toContain(zh.unblockHint)
  expect(node('[data-pending-id="manual"]', panel).dataset.cardTone).toBe('orange')
  expect(node('[data-pending-id="manual"] label', panel).textContent).toBe('你已核实的情况')
  expect(node('[data-pending-id="manual"] textarea', panel)).toBeInstanceOf(HTMLTextAreaElement)
  for (const choice of GIT_CONFLICT_CHOICES) expect(button(choice, card).disabled).toBe(false)
  const value = GIT_CONFLICT_CHOICES[reason === 'merge_conflict' ? 0 : 1]; await click(value, card)
  expect(app.requests.filter(req => req.op === 'answer').map(req => req.input)).toEqual([{ id: conflict.id, value }])
  expect(card.dataset.cardTone).toBe('green')
  expect(card.textContent).toContain(zh['answerFrom.gui']); expect(card.querySelector('textarea')).toBeNull()
})

it('shows the Guard risk summary before answering either the inline confirmation or the standalone card', async () => {
  const item = { ...confirmation, conversationId: 'assistant', taskDisplayCode: 'T-20261210-01', guardSummary: 'The target lies outside the named workspace.' }
  server(({ op }) => op === 'timeline' ? { items: [message(item.id, 'Notice', { role: 'assistant' })], pending: [item] }
    : op === 'pending' ? { items: [item] } : undefined)
  const panel = await render(slots().main)
  for (const location of ['.as-bubble', '.as-detail']) {
    if (location === '.as-detail') await click(en.pending, panel)
    const card = node(`${location} [data-pending-id="${item.id}"]`, panel), box = node('.as-warning', card)
    expect(card.dataset.cardTone).toBe('blue')
    expect(node('.as-card-header', card).textContent).toContain(item.taskDisplayCode)
    expect(box.textContent).toContain(en.guardRiskSummary); expect(box.textContent).toContain(item.guardSummary)
    expect(box.compareDocumentPosition(button('Approve', card)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  }
})

it.each(['notice', 'source'] as const)('retains a resolved self-update confirmation at its %s anchor with the decision channel', async anchor => {
  const events = eventStream(), owner = message('request-update', 'Prepare update')
  const id = `self-update:${updateId}`, notice = message(id, 'Update notice', { role: 'assistant', channel: 'studio' })
  const after = message('later', 'Later message')
  const items = anchor === 'notice' ? [owner, notice, after] : [owner, after]
  let confirmationCard: StudioPending = { ...confirmation, id, title: 'Install candidate build?', conversationId: owner.conversationId,
    messageId: owner.id, options: [...SELF_UPDATE_CHOICES] }
  server(({ op }) => op === 'timeline' ? { items, pending: [confirmationCard] } : undefined, events.open)
  const panel = await render(slots().main)
  const atAnchor = anchor === 'notice' ? `[data-message-id="${id}"] [data-pending-id="${id}"]` : `[data-message-id="${owner.id}"] + [data-pending-id="${id}"]`
  const card = node(atAnchor, panel)
  expect(button(SELF_UPDATE_CHOICES[0], card).disabled).toBe(false)
  const answer = SELF_UPDATE_CHOICES[anchor === 'notice' ? 0 : 1], answeredBy = anchor === 'notice' ? 'feishu' : 'gui'
  confirmationCard = { ...confirmationCard, state: 'resolved', answer, answeredBy }
  await events.frame(studioUpdate)
  expect(node(atAnchor, panel)).toBe(card)
  expect(panel.querySelectorAll(`[data-pending-id="${id}"]`)).toHaveLength(1)
  expect(card.textContent).toContain(en[anchor === 'notice' ? 'pendingState.approved' : 'pendingState.cancelled'])
  expect(card.textContent).toContain(answer)
  expect(card.textContent).toContain(en[`answerFrom.${answeredBy}`])
  expect(Array.from(card.querySelectorAll('button:not(.as-copy-id)'), el => el.textContent)).toEqual([en.source])
})

it('keeps three avatar roles left-aligned, attributes mirrored owner messages and preserves literal input', async () => {
  const source = { sessionId: record.id, eventSeq: 3 }
  server(({ op }) => op === 'timeline' ? { items: [message('u', '**original**\nnext'),
    message('a', '# Analysis', { role: 'assistant', channel: 'studio', artifacts: [{ title: 'Result', text: '~~old~~', source }] }),
    message('l', '*plan*', { role: 'leader', channel: 'studio' }), message('f', 'Mobile', { channel: 'feishu' }),
    message('forward', 'Forwarded request', { channel: 'studio' })] } : undefined)
  await render(slots().main)
  for (const role of ['user', 'assistant', 'leader']) {
    const row = node(`[data-role="${role}"]`)
    const avatar = node('.as-avatar', row)
    expect(avatar.getAttribute('aria-hidden')).toBe('true')
    expect(getComputedStyle(avatar).width).toBe('32px')
    expect(getComputedStyle(avatar).borderRadius).toBe('50%')
    expect(getComputedStyle(row).alignSelf).toBe('start')
    expect(getComputedStyle(row).width).toBe('100%')
  }
  expect(node('[data-message-id="u"] .as-message-text').textContent).toBe('**original**\nnext')
  expect(node('[data-message-id="a"] h1').textContent).toBe('Analysis')
  expect(node('[data-message-id="l"] em').textContent).toBe('plan')
  expect(node('.as-artifact del').textContent).toBe('old')
  expect(Array.from(document.querySelectorAll('.as-message header .as-channel'), pill => pill.textContent)).toEqual([en['channel.feishu'], en['channel.studio']])
  expect(['u', 'f', 'forward'].map(id => node(`[data-message-id="${id}"]`).dataset.channel)).toEqual(['gui', 'feishu', 'studio'])
  const colors = () => ['--as-web-bubble', '--as-mirror-bubble'].map(key => getComputedStyle(node('.as-studio')).getPropertyValue(key).trim())
  expect(colors()).toEqual(['#D2E3FF', '#F2F3F5'])
  document.body.setAttribute('data-ds-dark-theme', '')
  try { expect(colors()).toEqual(['#123062', '#2B2D30']) } finally { document.body.removeAttribute('data-ds-dark-theme') }
})

it('fits text and confirmation cards within the reading width and only relaxes the cap for scrollable content', async () => {
  const uuid = 'a13b7eef-5ce8-484b-b0e0-065f819eaba2', source = { sessionId: record.id, eventSeq: 3 }
  const markdown = (id: string, text: string) => message(id, text, { role: 'assistant' })
  const items = [message('short', 'OK'), message('uuid', `${uuid}\n${uuid}`), markdown('card', 'Notice'),
    markdown('short-code', '```js\n42\n```'), markdown('long-code', `\`\`\`\n${'x'.repeat(1000)}\n\`\`\``),
    markdown('small-table', '| a | b |\n| --- | --- |\n| 1 | 2 |'),
    markdown('wide-table', `${'| column '.repeat(30)}|\n${'| --- '.repeat(30)}|`),
    message('artifact', '', { artifacts: [{ title: 'Result', text: 'OK', source }] })]
  server(({ op }) => op === 'timeline' ? { items, pending: [{ ...confirmation, id: 'card', detail: uuid }] } : undefined)
  const panel = await render(slots().main)
  expect(node('[data-message-id="card"] .as-bubble .as-pending-item', panel).textContent).toContain(uuid)
  for (const dark of [false, true]) {
    document.body.toggleAttribute('data-ds-dark-theme', dark)
    try {
      for (const [index, item] of items.entries()) {
        const row = node(`[data-message-id="${item.id}"]`, panel)
        for (const selector of ['.as-bubble-wrap', '.as-bubble']) {
          const css = getComputedStyle(node(selector, row))
          expect(css.width, item.id).toBe('fit-content')
          expect(css.maxWidth, item.id).toBe(index < 3 ? 'min(680px, 100%)' : '100%')
        }
      }
    } finally { document.body.removeAttribute('data-ds-dark-theme') }
  }
  expect(getComputedStyle(node('[data-message-id="uuid"] .as-message-text', panel)).overflowWrap).toBe('anywhere')
  expect(getComputedStyle(node('.as-code-block pre', panel)).overflow).toBe('auto')
  expect(getComputedStyle(node('.as-table-scroll', panel)).overflowX).toBe('auto')
})

it('places message actions below the bubble before its status and labels Feishu mirror states in both languages', async () => {
  const delivery = ['pending', 'unconfirmed', 'sent'] as const
  const items = [message('plain', 'No badges'), message('older-sent', 'Old receipt', { feishuDelivery: 'sent' }), ...delivery.map(feishuDelivery => message(feishuDelivery, 'Mirror', {
    feishuDelivery, ...(feishuDelivery === 'sent' && { status: 'completed', source: { sessionId: record.id, eventSeq: 3 } }),
  }))]
  server(({ op }) => op === 'timeline' ? { items } : undefined)
  const panel = await render(slots().main)
  const foot = (id: string, status: boolean) => node(`article[data-message-id="${id}"] .as-bubble-wrap + .as-message-foot[data-has-status="${status}"]`, panel)
  const plain = foot('plain', false)
  expect(plain.querySelector('.as-message-status')).toBeNull()
  expect(node('.as-message-tools', plain).querySelectorAll('button')).toHaveLength(2)
  const sent = foot('sent', true), tools = node('.as-message-tools', sent)
  expect(Array.from(tools.querySelectorAll('button'), el => el.textContent)).toEqual([en.quote, en.reply, en.source])
  expect(tools.nextElementSibling).toBe(node('.as-message-status', sent))
  expect(node('.as-message-status .as-pill', sent).textContent).toBe('Completed')
  expect(foot('older-sent', false).querySelector('.as-message-status')).toBeNull()
  expect(delivery.map(id => node('.as-delivery', foot(id, true)).textContent))
    .toEqual(['Waiting to sync to Feishu', 'Feishu sync unconfirmed', 'Synced to Feishu'])
  expect(delivery.map(id => node('.as-delivery', foot(id, true)).dataset.tone)).toEqual(['warn', 'error', undefined])
  expect(delivery.map(id => zh[`delivery.${id}`])).toEqual(['等待同步至飞书', '未确认同步至飞书', '已同步至飞书'])
})

it('moves the single synced badge from the topic root to the latest visible synced reply', async () => {
  const root = message('root', 'Start here', { feishuDelivery: 'sent', replyCount: 1 })
  const replies = [message('pending', 'Waiting', { topicId: root.id, feishuDelivery: 'pending' }),
    message('unconfirmed', 'Check delivery', { topicId: root.id, feishuDelivery: 'unconfirmed' })]
  const events = eventStream()
  server(({ op, input }) => op === 'message' ? root : op === 'timeline' ? { items: input.threadRootId ? replies : [root] } : undefined, events.open)
  const panel = await render(slots().main, { t: translator(zh) }); await click(zh.openTopicOne, panel)
  expect(node('.as-topic-root .as-delivery', panel).textContent).toBe('已同步至飞书')
  for (const id of ['first', 'latest']) replies.push(message(id, id, { topicId: root.id, feishuDelivery: 'sent' }))
  await events.frame(studioUpdate)
  expect([...panel.querySelectorAll('.as-delivery')].map(el => [el.closest('article')?.dataset.messageId, el.textContent]))
    .toEqual([['pending', '等待同步至飞书'], ['unconfirmed', '未确认同步至飞书'], ['latest', '已同步至飞书']])
})

it('reveals the appropriate footer dimension on focus and eases the grouped gap unless motion is reduced', async () => {
  server(({ op }) => op === 'timeline' ? { items: [message('a', 'No badges'), message('b', 'Has a badge', { status: 'completed' })] } : undefined)
  const panel = await render(slots().main), sheet = node<HTMLStyleElement>('style', panel).sheet!
  // jsdom 不评估设备媒体查询；把选中的真实规则放进同一面板，检查焦点前后的级联，不模拟像素布局。
  const enableMedia = (condition: string) => {
    const media = Array.from(sheet.cssRules).find((rule): rule is CSSMediaRule => 'conditionText' in rule && rule.conditionText === condition)!
    const active = panel.appendChild(document.createElement('style'))
    active.textContent = Array.from(media.cssRules, rule => rule.cssText).join('\n')
  }
  const plain = node('[data-message-id="a"] .as-message-foot', panel), next = node('[data-message-id="b"]', panel)
  const tools = node('.as-message-tools', next)
  // 没有悬停能力时直接使用展开态，键盘和触屏都能访问按钮。
  expect(getComputedStyle(plain).gridTemplateRows).toBe('1fr')
  expect(getComputedStyle(tools).gridTemplateColumns).toBe('minmax(0, 1fr)')
  enableMedia('(hover: hover)')
  expect(getComputedStyle(plain).gridTemplateRows).toBe('0fr')
  expect(getComputedStyle(plain).marginTop).toBe('0px')
  expect(getComputedStyle(next).marginTop).toBe('-8px')
  expect(getComputedStyle(tools).gridTemplateColumns).toBe('minmax(0, 0fr)')
  expect(getComputedStyle(tools).marginInlineEnd).toBe('0px')
  expect(getComputedStyle(plain).transition).toContain('grid-template-rows')
  expect(getComputedStyle(tools).transition).toContain('grid-template-columns')
  expect(getComputedStyle(next).transition).toContain('margin-top')
  const quote = button(en.quote, plain)
  quote.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
  // jsdom 缓存祖先的伪类匹配；事件已改变状态后显式使缓存失效，再检查实际样式。
  panel.toggleAttribute('data-recalc')
  expect(getComputedStyle(plain).gridTemplateRows).toBe('1fr')
  expect(getComputedStyle(plain).marginTop).toBe('4px')
  expect(getComputedStyle(next).marginTop).toBe('-2px')
  quote.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }))
  button(en.quote, tools).focus()
  panel.toggleAttribute('data-recalc')
  expect(getComputedStyle(tools).gridTemplateColumns).toBe('minmax(0, 1fr)')
  expect(getComputedStyle(tools).marginInlineEnd).toBe('6px')
  expect(getComputedStyle(next).marginTop).toBe('-8px')
  enableMedia('(prefers-reduced-motion: reduce)')
  for (const el of [plain, next, tools]) expect(getComputedStyle(el).transition).toBe('none')
})

it('groups only adjoining messages in the same topic, local day and five-minute window, without crossing standalone cards', async () => {
  const midnight = new Date(2026, 10, 25).getTime()
  const row = (id: string, minutes: number, options: Partial<StudioMessage> = {}) => message(id, id, { createdAt: midnight + minutes * 60_000, ...options })
  const items = [row('a', -20), row('b', -15), row('c', -10), row('timeout', -4), row('day', 0),
    row('reverse', -1), row('mobile', -1, { channel: 'feishu' }), row('new-role', -1, { role: 'assistant', channel: 'feishu' }),
    row('anchor', -1, { topicId: 't', role: 'assistant', channel: 'feishu' }), row('after-card', -1, { topicId: 't', role: 'assistant', channel: 'feishu' }),
    row('reverse-clock', -2, { topicId: 't', role: 'assistant', channel: 'feishu' })]
  const pending = [{ ...confirmation, messageId: 'anchor' }]
  server(({ op }) => op === 'timeline' ? { items, pending } : undefined)
  await render(slots().main)
  const rows = Array.from(document.querySelectorAll<HTMLElement>('[data-message-id]'))
  expect(rows.map(row => row.dataset.group)).toEqual(['start', 'middle', 'end', ...Array(8).fill('single')])
  expect(node('[data-message-id="anchor"]').nextElementSibling?.getAttribute('data-pending-id')).toBe(confirmation.id)
  for (const row of rows) {
    const first = row.dataset.group === 'single' || row.dataset.group === 'start'
    expect(!!row.querySelector('.as-avatar')).toBe(first)
    expect(!!row.querySelector('header')).toBe(first)
    expect(node('.as-bubble', row).querySelector('header, .as-avatar')).toBeNull()
  }
})

it('distinguishes confirmation and Guard decisions from answered questions and expired items', async () => {
  const scenarios = [
    [confirmation, 'awaitingConfirmation', 'info'], [{ ...confirmation, kind: 'question' }, 'pending', 'info'],
    [{ ...confirmation, state: 'resolved', answer: 'Approve' }, 'approved', 'success'],
    [{ ...confirmation, state: 'resolved', answer: 'Decline' }, 'rejected', 'neutral'],
    [{ ...confirmation, state: 'resolved', options: [...SELF_UPDATE_CHOICES], answer: SELF_UPDATE_CHOICES[1] }, 'cancelled', 'neutral'],
    ...GUARD_PENDING_CHOICES.map((answer, index) => [{ ...confirmation, id: GUARD_PENDING_PREFIX, state: 'resolved', options: [...GUARD_PENDING_CHOICES], answer },
      index === 0 ? 'taskCancelled' : 'waitCleared', 'neutral'] as const),
    [{ ...confirmation, state: 'resolved', kind: 'question', answer: 'Maybe' }, 'answered', 'success'],
    [{ ...confirmation, state: 'expired' }, 'expired', 'neutral'],
  ] as const
  const items = scenarios.map(([item], index) => ({ ...item, id: `${item.id}${index}` }))
  server(({ op }) => op === 'pending' ? { items } : undefined)
  await render(slots().main)
  await click(en.pending)
  for (const [index, [, state, tone]] of scenarios.entries()) {
    const badge = node(`[data-pending-id="${items[index]!.id}"] [data-state]`)
    expect(badge.closest('[data-card-tone]')?.getAttribute('data-card-tone')).toBe(tone === 'info' ? 'blue' : tone === 'success' ? 'green' : 'grey')
    expect(badge.dataset).toMatchObject({ state, tone })
    expect(badge.textContent).toBe(en[`pendingState.${state}`])
  }
})

it.each([{ items: [null] }, { items: [], pending: [{}] }, { items: [{ ...message('bad', ''), receipt: { ...deliveryReceipt, checks: [null] } }] }])('retains the current timeline and retries when its messages or pending cards are unreadable', async invalid => {
  let stateReads = 0, timelineReads = 0
  server(({ op }) => {
    if (op === 'state' && ++stateReads === 1) return { projects: null }
    if (op === 'timeline') return timelineReads++ === 1 ? invalid : { items: [message('saved', 'Saved earlier')] }
  })
  await render(slots().main)
  expect(node('.as-banner [role="alert"]').textContent).toContain(en.badResponse)
  await click(en.retry, node('.as-banner'))
  expect(document.querySelector('.as-banner')).toBeNull()
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  const timeline = node('.as-timeline')
  expect(node('[role="alert"]', timeline).textContent).toContain(en.badResponse)
  expect(timeline.textContent).toContain('Saved earlier')
  await click(en.retry, timeline)
  expect(timeline.querySelector('[role="alert"]')).toBeNull()
})

async function pressEnter(input: HTMLTextAreaElement, init: KeyboardEventInit = {}, altGraph = false) {
  const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init })
  if (altGraph) vi.spyOn(event, 'getModifierState').mockImplementation(key => key === 'AltGraph')
  await act(async () => { input.dispatchEvent(event) })
  return event.defaultPrevented
}

it.each(['enter', 'shift-enter'] as const)('sends only on the chosen %s shortcut or Ctrl/Cmd+Enter and leaves composition to the IME', async mode => {
  const app = server(({ op, input }) => op === 'send' ? message('sent', String(input.text)) : undefined)
  const panel = await render(slots().main)
  const input = compose(), shiftKey = mode === 'shift-enter'
  if (shiftKey) await click(en['sendKey.enter'], panel)
  const sends = () => app.requests.filter(req => req.op === 'send')
  vi.spyOn(input, 'scrollHeight', 'get').mockImplementation(() => input.value.length * 16)
  await change(input, 'first line')
  expect(input.style.height).toBe('160px')
  expect(await pressEnter(input, { shiftKey: !shiftKey })).toBe(false)
  for (const init of [{ shiftKey, altKey: true }, { ctrlKey: true, shiftKey: true }, { ctrlKey: true, metaKey: true },
    { shiftKey, isComposing: true }, { shiftKey, keyCode: 229 }]) expect(await pressEnter(input, init)).toBe(false)
  expect(await pressEnter(input, { shiftKey }, true)).toBe(false)
  await pressEnter(input, { repeat: true, shiftKey })
  await act(async () => { input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })) })
  expect(await pressEnter(input, { shiftKey })).toBe(false)
  const clock = vi.spyOn(performance, 'now').mockReturnValue(100)
  await act(async () => { input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })) })
  clock.mockReturnValue(109)
  expect(await pressEnter(input, { shiftKey })).toBe(false)
  expect(sends()).toHaveLength(0)
  expect(input.value).toBe('first line')
  clock.mockReturnValue(110)
  expect(await pressEnter(input, { shiftKey })).toBe(true)
  expect(sends()).toHaveLength(1)
  expect(input.value).toBe('')
  expect(input.style.height).toBe('auto')
  for (const init of [{ ctrlKey: true }, { metaKey: true }]) {
    await change(input, 'send shortcut')
    expect(await pressEnter(input, init)).toBe(true)
    expect(input.value).toBe('')
  }
  expect(sends()).toHaveLength(3)
})

it('synchronizes the Composer shortcut with settings in both directions and reads the saved choice on remount', async () => {
  const key = 'agent-studio.send-key-mode'
  server()
  const { main } = slots()
  const chat = await render(main), settings = await render(main)
  await click(en.settings, settings)
  const radios = settings.querySelectorAll<HTMLInputElement>('input[type="radio"]')
  expect(radios[0]!.checked).toBe(true)
  await click(en['sendKey.enter'], chat)
  expect(radios[1]!.checked).toBe(true)
  expect(window.localStorage.getItem(key)).toBe('shift-enter')
  await click(radios[0]!)
  expect(node('.as-send-mode', chat).textContent).toBe(en['sendKey.enter'])
  await click(radios[1]!)
  act(() => { for (const { root, host } of roots.splice(0)) { root.unmount(); host.remove() } })
  const fresh = await render(slots().main)
  expect(node('.as-send-mode', fresh).textContent).toBe(en['sendKey.shift-enter'])
  await act(async () => { window.localStorage.removeItem(key); window.dispatchEvent(new StorageEvent('storage', { key })) })
  expect(node('.as-send-mode', fresh).textContent).toBe(en['sendKey.enter'])
})

it('keeps the selected shortcut usable when browser storage is unavailable', async () => {
  const read = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('Unavailable') })
  const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Unavailable') })
  server()
  const panel = await render(slots().main)
  await click(en['sendKey.enter'], panel)
  expect(node('.as-send-mode', panel).textContent).toBe(en['sendKey.shift-enter'])
  read.mockRestore(); write.mockRestore()
  await click(en['sendKey.shift-enter'], panel)
})

it('drops a late timeline, keeps drafts isolated from a late send, and retries an unconfirmed write with the same key', async () => {
  const stale = deferred<unknown>()
  const sending = deferred<unknown>()
  let assistantReads = 0, assistantSends = 0
  const app = server(({ op, input }) => {
    if (op === 'timeline') {
      if (input.conversationId === 'project-a') return { items: [message('leader', 'Leader timeline', { conversationId: 'project-a', role: 'leader' })] }
      if (++assistantReads === 1) return stale.promise
      return { items: [] }
    }
    if (op === 'send') {
      if (input.conversationId === 'project-a') return sending.promise
      if (++assistantSends === 1) return Response.json({ error: 'No receipt', code: 'OPERATION_UNCONFIRMED' }, { status: 500 })
      // This is a successful StudioMessage carrying an execution error, not an API error envelope.
      return message('failed', String(input.text), { status: 'failed', error: 'Execution failed' })
    }
  })
  await render(slots().main)
  await change(node<HTMLSelectElement>('[aria-label="Project conversation"]'), 'project-a')
  const first = app.requests.find(request => request.op === 'timeline')!
  expect(first.signal?.aborted).toBe(true)
  await act(async () => { stale.resolve({ items: [message('bad', 'Late Assistant message')] }) })
  expect(document.body.textContent).not.toContain('Late Assistant message')
  expect(node('h2').textContent).toBe('Project A')
  await change(compose(), 'Use current Leader')
  await click(en.send)
  await click(en.assistant)
  await change(compose(), 'Assistant draft')
  await act(async () => { sending.resolve(message('project-result', 'Leader result', { conversationId: 'project-a' })) })
  expect(compose().value).toBe('Assistant draft')
  expect(document.body.textContent).not.toContain('Leader result')
  await click(en.send)
  expect(node('.as-composer [role="alert"]').textContent).toContain('No receipt')
  expect(compose().value).toBe('Assistant draft')
  await click(en.send)
  const retries = app.requests.filter(request => request.op === 'send' && request.input.conversationId === 'assistant')
  expect(retries).toHaveLength(2)
  expect(retries[0]?.input.requestId).toBe(retries[1]?.input.requestId)
  expect(compose().value).toBe('')
})

it('groups six Session types by role, owner and task and copies only the selected full ID', async () => {
  const time = formatLocalTime(at), taskDisplayCode = 'T-20261210-03', taskTitle = 'Prepare report'
  const project = { conversationId: updateId, projectName: 'Orchid' }
  const fixtures: [Partial<StudioSessionRecord>, string, string][] = [
    [{ role: 'assistant' }, `Assistant · ${time}`, en.mainConversation],
    [{ ...project, role: 'leader', readonlyLegacy: true }, `Leader · Orchid · ${time}`, en.legacyReadOnly],
    [{ role: 'worker', taskDisplayCode, taskTitle }, `Worker · Assistant · ${taskDisplayCode} ${taskTitle}`, time],
    [{ ...project, role: 'worker', taskDisplayCode, taskTitle }, `Worker · Orchid · ${taskDisplayCode} ${taskTitle}`, time],
    [{ ...project, role: 'advisor', taskDisplayCode }, `Advisor · Orchid · ${time}`, taskDisplayCode],
    [{ role: 'subagent', readonlyLegacy: true }, `Subagent · Assistant · ${time}`, en.legacyReadOnly],
  ]
  const items = fixtures.map(([fields], i) => ({ ...record, ...fields, id: `agent-studio-${updateId}-${i}` }))
  server(({ op, input }) => op === 'records' ? { items } : op === 'record' ? { record: items.find(item => item.id === input.sessionId), events: [] } : undefined)
  const panel = await render(slots().main)
  await click(en.records, panel)
  expect(node<HTMLInputElement>('input[type=search]', panel).placeholder).toBe(en.searchPlaceholder)
  for (const [index, [, title, subtitle]] of fixtures.entries()) {
    const row = panel.querySelectorAll<HTMLButtonElement>('.as-record-row')[index]!
    expect(node('strong', row).textContent).toBe(title)
    expect(node('.as-meta', row).textContent).toContain(subtitle)
    expect(panel.textContent).not.toContain('agent-studio-')
    await click(row)
    expect(node('h2', panel).textContent).toBe(title)
    expect(panel.textContent).not.toContain('agent-studio-')
    await expectCopy(node('.as-view-heading', panel), items[index]!.id)
    await back()
  }
  vi.stubGlobal('navigator', {})
  await click(node('.as-record-row', panel))
  await click(en.copyTechId, panel)
  expect(node<HTMLInputElement>('.as-view-heading input[readonly]', panel).value).toBe(items[0]!.id)
})

it('searches Session history read-only and opens the precise source event without scanning earlier pages', async () => {
  const app = server(({ op, input }) => {
    if (op === 'timeline') return { items: [message('with-source', 'Recorded answer', { source: { sessionId: record.id, eventSeq: 87 } })] }
    if (op === 'records') return input.query === 'assistant' ? { items: [legacyRecord] } : { items: [] }
    if (op === 'record') return { record: input.sessionId === legacyRecord.id ? legacyRecord : record, events: [{ seq: input.from ?? 1, kind: 'assistant/message', text: 'Read-only history' }] }
  })
  await render(slots().main)
  await click(en.source)
  expect(app.requests.at(-1)).toMatchObject({ op: 'record', input: { sessionId: record.id, from: 87 } })
  expect(node('.as-event-list [data-focused]').textContent).toContain('Source event #87')
  expect(document.querySelector('textarea')).toBeNull()
  expect(document.body.textContent).toContain(en['role.worker'])
  await back()
  await click(en.records)
  await change(node<HTMLInputElement>('input[type="search"]'), 'assistant')
  await click(en.search)
  expect(app.requests.at(-1)).toMatchObject({ op: 'records', input: { query: 'assistant' } })
  await click(node('.as-record-row'))
  expect(app.requests.at(-1)).toMatchObject({ op: 'record', input: { sessionId: legacyRecord.id } })
  expect(document.body.textContent).toContain(en['role.draft-worker'])
  expect(document.body.textContent).toContain(en.legacyReadOnly)
  expect(app.requests.some(request => request.op === 'send')).toBe(false)
})

it.each([undefined, 42])('refreshes a Feishu decision on the current standalone pending page without polling (before=%s)', async before => {
  vi.useFakeTimers()
  const events = eventStream(), oldItem = { ...confirmation, id: 'older-approval' }
  let item = before === undefined ? confirmation : oldItem
  const app = server(({ op, input }) => {
    if (op === 'pending') return { items: [input.before === before ? item : confirmation], next: input.before === undefined ? 42 : undefined }
  }, events.open)
  const panel = await render(slots().main)
  await click(en.pending, panel)
  if (before !== undefined) await click(en.olderItems, panel)
  const card = node(`[data-pending-id="${item.id}"]`, panel)
  expect(button('Approve', card).disabled).toBe(false)
  const reads = () => app.requests.filter(request => request.op === 'pending').map(request => request.input.before)
  const previousReads = reads()
  item = { ...item, state: 'resolved', answer: 'Decline', answeredBy: 'feishu' }
  await events.frame({ ...studioUpdate, conversationId: item.conversationId })
  expect(reads()).toEqual([...previousReads, before])
  expect(card.textContent).toContain(en['pendingState.rejected'])
  expect(card.textContent).toContain(en['answerFrom.feishu'])
  expect(Array.from(card.querySelectorAll('button:not(.as-copy-id)'), el => el.textContent)).toEqual([en.source])
})

it('opens a pending item’s context, serializes explicit answers, and keeps text after a rejection', async () => {
  const question: StudioPending = { ...confirmation, id: 'open-question', kind: 'question', title: 'What changed?', options: [],
    acceptsText: true, mobile: 'topic' }
  const second = { ...confirmation, id: 'waiting-2', title: 'Approve checks', options: ['Run checks'] }
  const answer = deferred<unknown>()
  let questionAttempts = 0
  const app = server(({ op, input }) => {
    if (op === 'pending') return { items: [confirmation, second, questionAttempts > 1
      ? { ...question, state: 'resolved', answer: 'Answered elsewhere', answeredBy: 'feishu' } : question] }
    if (op === 'message') return message('source-in-project', 'Project source', { conversationId: 'project-a' })
    if (op === 'answer') {
      if (input.id === second.id) return { ...second, state: 'resolved', answer: 'Run checks', answeredBy: 'gui' }
      if (input.id !== question.id) return answer.promise
      return ++questionAttempts === 1 ? Response.json({ error: 'Connection lost' }, { status: 503 })
        : Response.json({ error: 'Already handled', code: 'QUESTION_EXPIRED' }, { status: 409 })
    }
  })
  await render(slots().main)
  await click(en.pending)
  expect(document.body.textContent).toContain(en.decisionText)
  await click(en.source, node('.as-pending-item'))
  expect(app.requests.at(-1)).toMatchObject({ op: 'message', input: { conversationId: 'project-a', id: 'source-in-project' } })
  await back()
  const confirm = node('.as-pending-item')
  await click('Approve', confirm)
  expect(button('Decline', confirm).disabled).toBe(true)
  await click('Decline', confirm)
  expect(app.requests.filter(request => request.op === 'answer').map(request => request.input)).toEqual([{ id: confirmation.id, value: 'Approve' }])
  await act(async () => { answer.resolve({ ...confirmation, state: 'resolved', answer: 'Approve', answeredBy: 'gui' }) })
  expect(document.body.textContent).toContain(en.answerSaved)
  expect(confirm.textContent).toContain(en['answerFrom.gui'])
  await click('Run checks')
  // 即使一次旧快照仍把两项标记为待处理，第二项回执也不能恢复第一项按钮。
  expect(confirm.textContent).toContain(en['answerFrom.gui'])
  expect(Array.from(confirm.querySelectorAll('button')).map(item => item.textContent)).not.toContain('Approve')
  const input = node<HTMLTextAreaElement>('.as-pending-item textarea')
  await change(input, 'Text stays after failure')
  await click(en.answer)
  expect(input.value).toBe('Text stays after failure')
  expect(document.body.textContent).toContain('Connection lost')
  await click(en.answer)
  expect(document.body.textContent).toContain(en['answerFrom.feishu'])
  expect(document.querySelector('.as-pending-item textarea')).toBeNull()
})

it('preserves model edits on a revision conflict, rebases explicitly, and sends null for Host defaults', async () => {
  let count = 0
  let snapshot: ConfigurationSnapshot = { revision: 'a'.repeat(64), writable: true, credentialsWritable: true,
    config: { stateDir: '/studio-state', studioCwd: '/studio-work', assistantModel: null, leaderModel: null,
      workerModelRoutes: [{ id: 'analysis-route', provider: 'p1', model: 'm1' }], workerModelDefaults: {},
      defaultWorkerPermission: 'read-only', feishu: { mode: 'disabled' } },
    feishu: { state: 'disabled', credential: 'none' } }
  const app = server(({ op, input }) => {
    if (op === 'configuration') return snapshot
    if (op === 'saveConfiguration') {
      expect(input.revision).toBe(snapshot.revision)
      snapshot = { ...snapshot, revision: 'b'.repeat(64), config: input.config as ConfigurationSnapshot['config'] }
      return { revision: snapshot.revision }
    }
    if (op !== 'settings') return
    if (++count === 1) {
      app.state.settings = { ...app.state.settings, revision: 4, leader: { provider: 'p1', model: 'm1', reasoningEffort: 'low' } }
      return Response.json({ error: 'Settings changed elsewhere', code: 'SETTINGS_CONFLICT' }, { status: 409 })
    }
    return app.state.settings = { ...input, revision: 5 } as unknown as StudioState['settings']
  })
  await render(slots().main)
  await click(en.settings)
  expect(document.body.textContent).toContain(en.feishuLimits)
  const selections = () => Array.from(document.querySelectorAll<HTMLSelectElement>('.as-model-fields select'))
  expect(selections()[0]?.value).toBe('')
  await change(selections()[0]!, 'p1')
  await change(selections()[2]!, 'high')
  await click(en.save)
  expect(selections()[2]?.value).toBe('high')
  expect(button(en.save).disabled).toBe(true)
  await click(en.rebaseSettings)
  expect(selections()[5]?.value).toBe('low')
  await change(selections()[3]!, '')
  await click(en.save)
  const changes = app.requests.filter(request => request.op === 'settings')
  expect(changes[0]?.input.revision).toBe(3)
  expect(changes[1]?.input).toEqual({ revision: 4, assistant: { provider: 'p1', model: 'm1', reasoningEffort: 'high' }, leader: null })
  expect(document.body.textContent).toContain(en.settingsSaved)
  expect(document.body.textContent).toContain('Revision 5')

  const tabs = node('.as-settings-nav')
  expect(Array.from(tabs.querySelectorAll('button'), item => item.textContent)).toEqual([
    en['section.models'], en['section.workers'], en['section.security'], en['section.feishu'], en['section.storage'], en['section.advanced'],
  ])
  await click(en['section.workers'], tabs)
  const fields = Array.from(node('.as-config-view:not([hidden])').querySelectorAll<HTMLSelectElement>(':scope > fieldset select'))
  await change(fields[3]!, 'analysis-route')
  await change(fields[5]!, 'workspace-write')
  await click(en.applyConfig)
  expect(node('dialog').textContent).toContain(en['permission.workspace-write'])
  await click(en.applyConfigConfirm, node('dialog'))
  expect(app.requests.find(request => request.op === 'saveConfiguration')?.input).toMatchObject({
    revision: 'a'.repeat(64), allowReload: true, config: { workerModelDefaults: { assistant: 'analysis-route' }, defaultWorkerPermission: 'workspace-write' },
  })
  expect(document.body.textContent).toContain(en.configApplied)
  await click(en['section.feishu'], tabs)
  expect(Array.from(node<HTMLSelectElement>('.as-config-view:not([hidden]) select').options, item => item.value)).toEqual(['disabled', 'conversation'])
})

function field<E extends HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(label: string, root: ParentNode) {
  const match = Array.from(root.querySelectorAll('label')).find(item => item.textContent?.trim().startsWith(label))
  if (!match?.control) throw new Error(`Missing field: ${label}`)
  return match.control as E
}

const assetFixture = (id: number, filename: string, patch: Partial<StudioAssetSummary> = {}): StudioAssetSummary => ({
  assetId: `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`, filename, mimeType: 'text/plain', sizeBytes: 5, label: null, sourcePath: null,
  direction: 'input', originChannel: 'web', storageMode: 'managed', pinned: false, state: 'available', safeInline: true, ...patch,
})

it('attaches picked, dropped and pasted files and a local reference to the correct draft, reporting rejections before sending asset IDs', async () => {
  const note = assetFixture(1, 'notes #1.txt'), path = assetFixture(2, 'data.csv', { storageMode: 'reference' }),
    image = assetFixture(3, 'paste.png', { mimeType: 'image/png' }), dropped = assetFixture(4, 'dropped.md')
  const notes = new File(['Hello'], note.filename, { type: 'text/plain' }), picture = new File(['bytes'], image.filename, { type: 'image/png' })
  let sent = false, sendAttempts = 0
  const uploaded: File[] = []
  const app = server(({ op }) => {
    if (op === 'send') {
      if (!sendAttempts++) return Response.json({ error: 'No send receipt.' }, { status: 503 })
      sent = true; return message('sent', '', { assets: [note, path, image] })
    }
    if (op === 'timeline') return { items: sent ? [message('sent', '', { assets: [note, path, image] })] : [] }
  }, undefined, (url, init) => {
    if (url.pathname.endsWith('/content')) {
      expect(init.method).toBe('GET'); expect(url.pathname).toBe(`${STUDIO_API}/assets/${note.assetId}/content`)
      return new Response('<b>literal</b>', { headers: { 'content-type': 'text/plain' } })
    }
    expect(init.method).toBe('POST')
    if (url.pathname.endsWith('/upload')) {
      const file = init.body as File; uploaded.push(file)
      expect(new Headers(init.headers).get('content-type')).toBe(file.type)
      expect(url.searchParams.get('conversationId')).toBe('assistant'); expect(url.searchParams.get('filename')).toBe(file.name)
      if (file.name === 'too-large.txt') return Response.json({ error: 'Single-file limit exceeded.' }, { status: 413 })
      return Response.json([note, image, dropped].find(item => item.filename === file.name))
    }
    expect(url.pathname).toBe(`${STUDIO_API}/assets/reference`)
    const input = JSON.parse(String(init.body)); expect(input.conversationId).toBe('assistant')
    if (input.path === '/denied/private') return Response.json({ error: 'Path is protected.' }, { status: 403 })
    expect(input.path).toBe('/work/data.csv'); return Response.json(path)
  })
  const panel = await render(slots().main), composer = () => node('form.as-composer', panel)
  const picker = node<HTMLInputElement>('input[type="file"]', composer())
  const addFiles = async (...files: File[]) => act(async () => {
    Object.defineProperty(picker, 'files', { configurable: true, value: files }); picker.dispatchEvent(new Event('change', { bubbles: true }))
  })
  const transfer = async (target: HTMLElement, type: 'dragenter' | 'dragover' | 'dragleave' | 'drop' | 'paste', data: object) => act(async () => {
    const event = new Event(type, { bubbles: true, cancelable: true })
    Object.defineProperty(event, type === 'paste' ? 'clipboardData' : 'dataTransfer', { value: data }); target.dispatchEvent(event)
  })
  await addFiles(notes, new File(['x'], 'too-large.txt', { type: 'text/plain' }))
  expect(uploaded[0]).toBe(notes); expect(composer().textContent).toContain('Single-file limit exceeded.')
  expect(node('.as-pending-assets', composer()).textContent).toContain(`${note.filename}5 B${en.assetUploadBadge}`)
  await click(en.assetAttachPath, composer()); await change(node('input[aria-label="Absolute path on the Host"]', composer()), '/denied/private')
  await click(en.assetAddReference, composer()); expect(node('[role="alert"]', composer()).textContent).toContain('Path is protected.')
  await change(node('input[aria-label="Absolute path on the Host"]', composer()), '/work/data.csv'); await click(en.assetAddReference, composer())
  expect(node('.as-pending-assets', composer()).textContent).toContain(`${path.filename}5 B${en['assetMode.reference']}`)
  const timeline = node('.as-timeline', panel), empty = node('.as-empty', timeline), chat = node('.as-chat', panel)
  const drag = { types: ['Files'], files: [new File(['text'], dropped.filename, { type: 'text/markdown' })], dropEffect: 'none' }
  await transfer(timeline, 'dragenter', { types: ['text/plain'] }); await transfer(timeline, 'drop', { ...drag, types: ['text/plain'] })
  expect(chat.querySelector('.as-drop-overlay')).toBeNull(); expect(uploaded).not.toContain(drag.files[0])
  await transfer(timeline, 'dragenter', drag); await transfer(empty, 'dragenter', drag); await transfer(timeline, 'dragleave', drag)
  const overlay = node('.as-drop-overlay', chat); expect(overlay.textContent).toBe('Drop files to attach')
  expect(getComputedStyle(overlay).pointerEvents).toBe('none')
  await transfer(empty, 'dragleave', drag); expect(chat.querySelector('.as-drop-overlay')).toBeNull()
  await transfer(chat, 'dragenter', drag); await transfer(timeline, 'dragover', drag); expect(drag.dropEffect).toBe('copy')
  await transfer(timeline, 'drop', drag); expect(chat.querySelector('.as-drop-overlay')).toBeNull()
  expect(uploaded.filter(file => file === drag.files[0])).toHaveLength(1)
  await transfer(compose(), 'paste', { items: [{ kind: 'file', type: picture.type, getAsFile: () => picture }], getData: () => '' })
  expect(uploaded.at(-1)).toBe(picture); await click(node(`button[aria-label="Remove ${dropped.filename}"]`, composer()))
  await change(node<HTMLSelectElement>('[aria-label="Project conversation"]'), 'project-a'); expect(composer().querySelector('.as-pending-assets')).toBeNull()
  await click(en.assistant); expect(composer().querySelectorAll('.as-pending-assets li')).toHaveLength(3)
  await click(en.send, composer()); expect(composer().textContent).toContain('No send receipt.'); expect(composer().querySelectorAll('.as-pending-assets li')).toHaveLength(3)
  await click(en.send, composer()); const sends = app.requests.filter(r => r.op === 'send').map(r => r.input)
  expect(sends[0]).toMatchObject({ text: '', assetIds: [note.assetId, path.assetId, image.assetId] }); expect(sends[1]).toEqual(sends[0])
  expect(composer().querySelector('.as-pending-assets')).toBeNull()
  const card = node(`[data-message-id="sent"] [aria-label="${note.filename}"]`, panel)
  await click(en.assetPreview, card); expect(node('pre', card).textContent).toBe('<b>literal</b>'); expect(card.querySelector('b')).toBeNull()
})

it('separates file metadata from actions and toggles pinning on available conversation outputs', async () => {
  let saved = assetFixture(11, 'chart.csv', { originChannel: 'worktree', direction: 'output' })
  const linked = assetFixture(12, 'linked.txt', { originChannel: 'workspace', storageMode: 'reference', direction: 'output' })
  const expired = assetFixture(13, 'old.png', { originChannel: 'feishu', state: 'expired', direction: 'output' })
  const pins: boolean[] = []
  server(({ op }) => op === 'timeline' ? { items: [message('receipt', 'Done', { role: 'assistant', assets: [saved, linked, expired] })] }
    : undefined, undefined, (url, init) => {
    expect(url.pathname).toBe(`${STUDIO_API}/assets/${saved.assetId}/pin`); expect(init.method).toBe('POST')
    const { pinned } = JSON.parse(String(init.body)); pins.push(pinned); saved = { ...saved, pinned }; return Response.json(saved)
  })
  const panel = await render(slots().main, { t: translator(zh) })
  const card = (asset: StudioAssetSummary) => node(`[role="group"][aria-label="${asset.filename}"]`, panel)
  for (const [asset, mode, origin] of [[saved, '已存副本', '隔离分支'], [linked, '原路径引用', '工作区'], [expired, '已存副本', '来自飞书']] as const) {
    const meta = node('.as-asset-meta', card(asset)); expect(meta.textContent).toContain(mode); expect(meta.textContent).toContain(origin)
    expect(meta.querySelector('.as-pill, button')).toBeNull(); expect(card(asset).textContent).not.toContain('可用')
  }
  expect(card(linked).textContent).not.toContain(zh.assetPin); expect(card(expired).textContent).not.toContain(zh.assetPin)
  expect(card(expired).textContent).toContain('已过期清理'); expect(button('下载', card(saved)).disabled).toBe(false)
  await click('固定留档', card(saved)); expect(button('已固定', card(saved)).getAttribute('aria-pressed')).toBe('true')
  await click('已固定', card(saved)); expect(button('固定留档', card(saved)).getAttribute('aria-pressed')).toBe('false')
  expect(pins).toEqual([true, false])
})

it('shows task file provenance and availability, fetches authenticated content on demand, releases object URLs and pins the returned asset', async () => {
  const input = assetFixture(1, 'photo.png', { mimeType: 'image/png', originChannel: 'feishu' })
  const longText = 'x'.repeat(64 * 1024) + '<b>rest</b>'
  const output = assetFixture(2, 'report.md', { direction: 'output', label: 'Final report', storageMode: 'reference', originChannel: 'workspace',
    sourcePath: '/work/report.md', mimeType: 'text/markdown', sizeBytes: longText.length })
  const unavailable = (['source_changed', 'source_missing', 'expired'] as const).map((state, i) => assetFixture(i + 3, `${state}.txt`, { state, direction: 'output' }))
  const task: StudioTaskSummary = { displayCode: 'T-20261210-01', taskId: 't', projectId: null, projectName: null, conversationId: 'assistant', sourceSessionId: null, workerSessionId: null,
    sourceMessageId: null, requesterBotId: null, assigneeBotId: null, workspacePath: null, permission: 'read-only', authorizationVersion: 1, status: 'delivered',
    title: 'Asset task', requestText: 'Review photo', resultSummary: null, checkResult: null, artifacts: [], externalJob: null, createdAt: at, updatedAt: at,
    inputs: [input], outputs: [output, ...unavailable, assetFixture(6, 'unsafe.svg', { safeInline: false, mimeType: 'image/svg+xml' })] }
  const reads: string[] = [], pins: boolean[] = [], create = vi.fn(() => `blob:test-${reads.length}`), revoke = vi.fn()
  vi.stubGlobal('URL', class extends URL { static override createObjectURL = create; static override revokeObjectURL = revoke })
  let downloaded: { url: string; filename: string } | undefined
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function(this: HTMLAnchorElement) { downloaded = { url: this.href, filename: this.download } })
  server(({ op }) => op === 'tasks' ? { items: [task] } : op === 'task' ? task : undefined, undefined, (url, init) => {
    if (url.pathname.endsWith('/pin')) {
      expect(init.method).toBe('POST'); expect(url.pathname).toBe(`${STUDIO_API}/assets/${input.assetId}/pin`)
      const { pinned } = JSON.parse(String(init.body)); pins.push(pinned); input.pinned = pinned; return Response.json(input)
    }
    expect(init.method).toBe('GET'); reads.push(url.pathname)
    if (url.pathname.includes(output.assetId)) return new Response(longText, { headers: { 'content-type': output.mimeType } })
    return new Response('bytes', { headers: { 'content-type': 'image/png', 'content-disposition': `inline; filename="test.png"; filename*=UTF-8''${encodeURIComponent('图.png')}` } })
  })
  const panel = await render(slots().main); await click(en.tasks, panel); await click(node('.as-task-row', panel))
  const detail = node('.as-task-detail', panel)
  for (const text of [en['assetSection.inputs'], en['assetSection.outputs'], 'Final report', '64 KiB', '/work/report.md', en['assetMode.reference'], en['assetMode.managed'],
    en['assetOrigin.workspace'], en['assetOrigin.feishu']]) expect(detail.textContent).toContain(text)
  for (const file of unavailable) {
    const card = node(`[aria-label="${file.filename}"]`, detail); expect(card.textContent).toContain(en[`assetState.${file.state}`])
    expect(card.textContent).not.toContain(en.assetPreview); expect(button(en.assetDownload, card).disabled).toBe(true)
  }
  expect(node('[aria-label="unsafe.svg"]', detail).textContent).not.toContain(en.assetPreview)
  expect(reads).toEqual([]); const card = node(`[aria-label="${input.filename}"]`, detail)
  expect(card.textContent).not.toContain(input.assetId)
  await expectCopy(card, input.assetId)
  await click(en.assetPin, card); await click(en.assetPinned, card); expect(pins).toEqual([true, false])
  await click(en.assetPreview, card); expect(node<HTMLImageElement>('img', card).src).toBe('blob:test-1')
  await click(en.assetDownload, card); expect(downloaded).toEqual({ url: 'blob:test-2', filename: '图.png' })
  expect(reads).toEqual(Array(2).fill(`${STUDIO_API}/assets/${input.assetId}/content`))
  const textCard = node(`[aria-label="${output.filename}"]`, detail); await click(en.assetPreview, textCard)
  expect(node('pre', textCard).textContent).toBe(longText.slice(0, 64 * 1024)); expect(textCard.textContent).toContain(t('assetPreviewTruncated', { size: '64 KiB' }))
  await click(en.closeDetails, detail); expect(revoke).toHaveBeenCalledWith('blob:test-1')
  await vi.waitFor(() => expect(revoke).toHaveBeenCalledWith('blob:test-2'))
})

it.each(['merged', 'kept_branch', 'conflict', 'dir-lock'] as const)('shows the concurrency receipt for %s in task details', async outcome => {
  const sha = '0123456789abcdef'.repeat(2) + '01234567', branchName = 'studio/task-7'
  const patch = assetFixture(7, 'changes.patch', { direction: 'output', originChannel: 'worktree' })
  const kept = outcome === 'kept_branch' || outcome === 'conflict', mergeMode = outcome === 'kept_branch' ? 'keep-branch' : 'auto-merge'
  const reason = 'Uncommitted edits overlap the task changes.', files = ['src/entry.ts', 'notes with spaces.md']
  const task: StudioTaskSummary = { displayCode: 'T-20261210-01', taskId: updateId, projectId: null, projectName: null, conversationId: 'assistant', sourceSessionId: null, workerSessionId: `agent-studio-${rollbackId}`,
    sourceMessageId: null, requesterBotId: null, assigneeBotId: null, workspacePath: '/work', permission: 'workspace-write', authorizationVersion: 1,
    status: outcome === 'dir-lock' ? 'queued' : outcome === 'conflict' ? 'blocked' : 'delivered', title: 'Workspace edit', requestText: 'Update the docs',
    resultSummary: null, checkResult: null, artifacts: [], externalJob: null, createdAt: at, updatedAt: at,
    concurrency: outcome === 'dir-lock' ? { mode: 'dir-lock', waitingOnTaskId: 'other-task' } : { mode: 'git-worktree', branchName, baseCommit: 'a'.repeat(40), mergeMode, mergeStatus: outcome,
      ...(outcome === 'merged' && { mergeCommit: sha }), ...(outcome === 'conflict' && { conflictReason: reason, conflictFiles: files }),
      ...(kept && { patchAssetId: patch.assetId }) },
    outputs: kept ? [assetFixture(8, 'notes.patch', { direction: 'output' }), patch] : [] }
  server(({ op }) => op === 'tasks' ? { items: [task] } : op === 'task' ? task : undefined)
  const panel = await render(slots().main); await click(en.tasks, panel); await click(node('.as-task-row', panel))
  const detail = node('.as-task-detail', panel)
  expect(node('.as-task-row', panel).textContent).toContain(`${task.displayCode} ${task.title}`)
  expect(node('.as-task-row', panel).textContent).not.toContain(task.taskId)
  expect(node('h3', detail).textContent).toBe(`${task.displayCode} · ${task.title}`)
  if (outcome === 'dir-lock') {
    await expectTechnicalFields(detail, ['other-task'])
    expect(node('.as-pill[data-tone="warn"]', detail).textContent).toBe(en.waitingOnWriter)
    expect(detail.textContent).toContain(en['taskStatus.queued']); expect(detail.textContent).not.toContain(en.concurrencyTitle)
    return
  }
  const receipt = node(`section[aria-label="${en.concurrencyTitle}"]`, detail)
  expect(node('.as-pill', receipt).textContent).toBe(en[`mergeStatus.${outcome}`])
  for (const value of [en.taskBranch, branchName, en.gitConcurrentMergeMode, mergeMode]) expect(receipt.textContent).toContain(value)
  if (outcome === 'merged') {
    expect(receipt.textContent).toContain(en.mergeCommit); expect(node(`code[title="${sha}"]`, receipt).textContent).toBe(sha.slice(0, 7))
    expect(node(`code[title="${'a'.repeat(40)}"]`, receipt).textContent).toBe('aaaaaaa')
    await expectTechnicalFields(detail, [task.taskId, task.workerSessionId!, sha, 'a'.repeat(40)])
  } else {
    expect(receipt.textContent).not.toContain(en.mergeCommit)
    await click(t('viewTaskPatch', { name: patch.filename }), receipt)
    const card = node(`[role="group"][aria-label="${patch.filename}"]`, detail)
    expect(document.activeElement).toBe(card); expect(card.textContent).toContain(en.taskPatch); expect(button(en.assetDownload, card).disabled).toBe(false)
    expect(node('[role="group"][aria-label="notes.patch"]', detail).textContent).not.toContain(en.taskPatch)
  }
  if (outcome === 'conflict') {
    expect(receipt.textContent).toContain(reason); expect([...receipt.querySelectorAll('li code')].map(el => el.textContent)).toEqual(files)
  } else expect(receipt.textContent).not.toContain(en.conflictFiles)
})

it('edits and validates the storage policy, refreshes live storage counts after manual GC and explains missing Feishu media permission', async () => {
  const snapshot: ConfigurationSnapshot = { revision: 'a'.repeat(64), writable: true, credentialsWritable: true,
    config: { stateDir: '/state', studioCwd: '/work', assistantModel: null, leaderModel: null, workerModelRoutes: [], workerModelDefaults: {},
      defaultWorkerPermission: 'read-only', feishu: { mode: 'disabled' } }, feishu: { state: 'disabled', credential: 'none' } }
  let stats: StudioAssetStorageStats = { managedBytes: 3 * 1024**2, quotaBytes: 2048 * 1024**2, managedCount: 4, referenceCount: 3,
    pinnedCount: 2, reclaimableCount: 1, reclaimableBytes: 1024**2, expiredCount: 0 }
  const requests: string[] = []
  const app = server(({ op, input }) => {
    if (op === 'configuration') return snapshot
    if (op === 'saveConfiguration') { snapshot.revision = 'b'.repeat(64); snapshot.config = input.config as ConfigurationSnapshot['config']; return { revision: snapshot.revision } }
  }, undefined, (url, init) => {
    requests.push(`${init.method} ${url.pathname}`)
    if (url.pathname.endsWith('/storage')) return Response.json(stats)
    if (requests.filter(req => req.startsWith('POST')).length === 1) return Response.json({ expiredCount: 0, removedBlobs: 0, freedBytes: 0, stats })
    stats = { ...stats, managedBytes: 2 * 1024**2, managedCount: 3, expiredCount: 1, reclaimableBytes: 0, reclaimableCount: 0 }
    return Response.json({ expiredCount: 1, removedBlobs: 1, freedBytes: 1024**2, stats })
  })
  app.state.feishuMediaDegraded = true
  const panel = await render(slots().main); await click(en.settings, panel); await click(en['section.feishu'], node('.as-settings-nav'))
  expect(node('.as-config-view:not([hidden]) [role="status"]', panel).textContent).toBe(en.mediaDegraded)
  await click(en['section.storage'], node('.as-settings-nav')); const form = node('.as-config-view:not([hidden])', panel)
  expect(form.textContent).toContain('3 MiB / 2 GiB')
  for (const [key, n] of [['managedCount', 4], ['referenceCount', 3], ['pinnedCount', 2], ['reclaimableCount', 1]] as const) {
    expect(form.textContent).toContain(`${en[`assetStorage.${key}`]}${n}`)
  }
  expect(form.textContent).toContain('Unpinned copies (eligible on expiry or quota)1 · 1 MiB')
  expect(zh['assetStorage.reclaimableCount']).toBe('未固定副本（超配额或过期时可清理）')
  await click('Clean up by expiry and quota', form); expect(form.textContent).toContain('No copies needed cleanup under the current policy. Freed 0 B.')
  expect(form.textContent).toContain('3 MiB / 2 GiB')
  await click(en.assetGc, form); expect(form.textContent).toContain('2 MiB / 2 GiB'); expect(form.textContent).toContain(t('assetGcResult', { count: 1, size: '1 MiB' }))
  const sweep = [`POST ${STUDIO_API}/assets/gc`, `GET ${STUDIO_API}/assets/storage`]
  expect(requests).toEqual([`GET ${STUDIO_API}/assets/storage`, ...sweep, ...sweep])
  for (const [key, min, max, chosen] of [['quotaMb', 1, 1048576, 128], ['maxFileMb', 1, 1024, 15], ['retentionDays', 0, 36500, 0]] as const) {
    const input = field<HTMLInputElement>(en[`assetPolicy.${key}`], form); expect([input.min, input.max]).toEqual([String(min), String(max)])
    await change(input, String(max + 1)); expect(button(en.applyConfig, form).disabled).toBe(true); expect(form.textContent).toContain(en.assetPolicyInvalid)
    await change(input, String(chosen))
  }
  await click(en.applyConfig, form); expect(node('dialog .as-settings-changes', form).textContent).toBe(en.assetPolicy)
  await click(en.applyConfigConfirm, node('dialog', form)); expect(app.requests.find(item => item.op === 'saveConfiguration')?.input).toMatchObject({
    revision: 'a'.repeat(64), config: { assetPolicy: { quotaMb: 128, maxFileMb: 15, retentionDays: 0 } } })
})

it('renders all seven task badges, filters the ledger and opens evidence and source without writing to the Session', async () => {
  const tasks = STUDIO_TASK_STATUSES.map((status, index): StudioTaskSummary => {
    const project = status !== 'queued' && status !== 'cancelled'
    return { displayCode: `T-20261210-${String(index + 1).padStart(2, '0')}`, taskId: `task-${index}`, projectId: project ? 'project-a' : null, projectName: project ? 'Project A' : null,
      conversationId: project ? 'project-a' : 'assistant', sourceSessionId: 'origin-session', workerSessionId: record.id,
      sourceMessageId: 'origin-message', requesterBotId: 'bot-1', assigneeBotId: null, workspacePath: '/studio-work',
      permission: 'workspace-write', authorizationVersion: 3, status, title: `Fixture ${status}`, requestText: 'Exact test request',
      resultSummary: status === 'delivered' ? 'Worker delivery is separate from evidence' : null, checkResult: status === 'delivered' ? {
        version: 1, changedFiles: [{ path: 'src/report.ts', action: 'edit' }, { path: 'notes.txt', action: 'write' }], checks: [
          { command: 'pnpm check', workdir: '/studio-work', exitCode: 0, signal: null, timedOut: false, aborted: false, status: 'passed', output: 'Typecheck passed' },
          { command: 'pnpm test', workdir: '/studio-work', exitCode: 7, signal: null, timedOut: false, aborted: false, status: 'failed', output: 'Fixture failed' },
        ], overallCheckStatus: 'failed',
      } : null, artifacts: [], externalJob: null, createdAt: at, updatedAt: at,
      ...(status === 'delivered' && { source: { sessionId: record.id, eventSeq: 17 } }) }
  })
  const active = new Set(['queued', 'running', 'waiting_approval', 'blocked'])
  const app = server(({ op, input }) => {
    if (op === 'tasks') return { items: tasks.filter(task => (!input.conversationId || task.conversationId === input.conversationId)
      && (input.scope === 'all' || active.has(task.status) === (input.scope === 'active'))) }
    if (op === 'task') return tasks.find(task => task.taskId === input.taskId)
    if (op === 'stopTask') {
      const task = tasks.find(task => task.taskId === input.taskId)!
      return Object.assign(task, { status: 'cancelled', authorizationVersion: 4 })
    }
    if (op === 'record') return { record, events: [{ seq: 17, kind: 'assistant/message', text: 'Cold result from source' }] }
  })
  const panel = await render(slots().main)
  await click(en.tasks, panel)
  const badges = () => Array.from(panel.querySelectorAll('.as-task-row .as-pill'), item => item.textContent)
  expect(badges()).toEqual(STUDIO_TASK_STATUSES.map(status => en[`taskStatus.${status}`]))
  const filters = node('.as-task-filters', panel)
  await change(field<HTMLSelectElement>(en.taskConversation, filters), 'project-a')
  await change(field<HTMLSelectElement>(en.taskScope, filters), 'active')
  expect(app.requests.filter(request => request.op === 'tasks').at(-1)?.input).toEqual({ scope: 'active', conversationId: 'project-a' })
  expect(badges()).toEqual((['running', 'waiting_approval', 'blocked'] as const).map(status => en[`taskStatus.${status}`]))
  const row = (title: string) => Array.from(panel.querySelectorAll<HTMLButtonElement>('.as-task-row')).find(item =>
    item.querySelector('strong')?.textContent === title)!
  await click(row('Fixture waiting_approval'))
  const waiting = tasks.find(task => task.title === 'Fixture waiting_approval')!
  await click(en.stopTask, node('.as-task-detail', panel))
  expect(app.requests.filter(request => request.op === 'stopTask').map(request => request.input)).toEqual([{ taskId: waiting.taskId }])
  expect(row('Fixture waiting_approval')).toBeUndefined()
  expect(node('.as-task-detail', panel).textContent).toContain(en['taskStatus.cancelled'])

  await change(field<HTMLSelectElement>(en.taskScope, filters), 'terminal')
  expect(app.requests.filter(request => request.op === 'tasks').at(-1)?.input).toEqual({ scope: 'terminal', conversationId: 'project-a' })
  await click(row('Fixture delivered'))
  const detail = node('.as-task-detail', panel)
  const proof = Array.from(detail.querySelectorAll('.as-task-section')).find(item => item.querySelector('h4')?.textContent === en.checkReceipt)!
  expect(proof.querySelector('.as-meta .as-pill')?.textContent).toBe(en['checkStatus.failed'])
  expect(Array.from(proof.querySelectorAll('.as-task-files code'), item => item.textContent)).toEqual(['src/report.ts', 'notes.txt'])
  const checks = [...proof.querySelectorAll('details')]
  expect(checks.map(item => [item.querySelector('code')?.textContent, item.querySelector('.as-pill')?.textContent, item.querySelector('summary .as-muted')?.textContent?.trim()]))
    .toEqual([['pnpm check', en['checkStatus.passed'], t('checkExitCode', { code: 0 })], ['pnpm test', en['checkStatus.failed'], t('checkExitCode', { code: 7 })]])
  await click(node('summary', checks[1]))
  expect(checks[1]?.open).toBe(true)
  expect(node('pre', checks[1]).textContent).toBe('Fixture failed')
  expect(detail.textContent).toContain('Worker delivery is separate from evidence')
  await click(en.source, detail)
  expect(app.requests.at(-1)).toMatchObject({ op: 'record', input: { sessionId: record.id, from: 17 } })
  expect(node('.as-event-list [data-focused]', panel).textContent).toContain('Cold result from source')
  expect(panel.querySelector('textarea')).toBeNull()
  expect(app.requests.some(request => request.op === 'send')).toBe(false)
})

it('edits route metadata, task defaults and independent role models in one revisioned host draft', async () => {
  const snapshot: ConfigurationSnapshot = { revision: 'a'.repeat(64), writable: true, credentialsWritable: true,
    config: { stateDir: '/state', studioCwd: '/work', assistantModel: null, leaderModel: null,
      workerModelRoutes: [{ id: 'main', provider: 'p1', model: 'm1' }], workerModelDefaults: {},
      defaultWorkerPermission: 'read-only', feishu: { mode: 'disabled' } }, feishu: { state: 'disabled', credential: 'none' } }
  const app = server(({ op }) => op === 'configuration' ? snapshot : op === 'saveConfiguration' ? { revision: 'b'.repeat(64) } : undefined)
  const panel = await render(slots().main); await click(en.settings, panel); await click(en['section.workers'], node('.as-settings-nav'))
  const form = node('.as-config-view:not([hidden])', panel)
  for (const [label, value] of [[en.capabilityTier, 'strong'], [en.costTier, 'low'], [en.speedTier, 'fast']] as const) {
    await change(field<HTMLSelectElement>(label, form), value)
  }
  const group = (legend: string) => [...form.querySelectorAll('fieldset')].find(el => el.querySelector(':scope > legend')?.textContent === legend)!
  await click(field<HTMLInputElement>('advisor', group(en.allowedRoles))); await click(field<HTMLInputElement>('reasoning', group(en.taskProfiles)))
  await change(field<HTMLSelectElement>(en.workerDefault, group(t('workerRole', { role: 'reasoning' }))), 'main')
  expect(group(en.guardModel)).toBeUndefined()
  await change(field<HTMLSelectElement>(en.provider, group(en.advisorModel)), 'p1'); await change(field<HTMLSelectElement>(en.model, group(en.advisorModel)), 'm1')
  await click(en['section.security'], node('.as-settings-nav', panel))
  await change(field<HTMLSelectElement>(en.provider, group(en.guardModel)), 'p1'); await change(field<HTMLSelectElement>(en.model, group(en.guardModel)), 'm1')
  await click(en.applyConfig); await click(en.applyConfigConfirm, node('dialog'))
  expect(app.requests.find(r => r.op === 'saveConfiguration')?.input).toMatchObject({ routingVersion: 2, config: {
    advisorModel: { provider: 'p1', model: 'm1' }, guardModel: { provider: 'p1', model: 'm1' }, workerModelDefaults: { reasoning: 'main' },
    workerModelRoutes: [{ id: 'main', capabilityTier: 'strong', costTier: 'low', speedTier: 'fast', allowedRoles: ['worker', 'advisor'], taskProfiles: ['reasoning'] }],
  } })
  const config = app.requests.find(r => r.op === 'saveConfiguration')!.input.config
  expect(config).not.toHaveProperty('guardMode'); expect(config).not.toHaveProperty('guardMaxReviews')
  expect(config).not.toHaveProperty('gitConcurrentMergeMode')
})

it('edits Guard mode, model and bounded review limit, preserves zero, and can clear the model', async () => {
  const snapshot: ConfigurationSnapshot = { revision: 'a'.repeat(64), writable: true, credentialsWritable: true,
    config: { stateDir: '/state', studioCwd: '/work', assistantModel: null, leaderModel: null, workerModelRoutes: [], workerModelDefaults: {},
      defaultWorkerPermission: 'read-only', feishu: { mode: 'disabled' } }, feishu: { state: 'disabled', credential: 'none' } }
  const app = server(({ op, input }) => {
    if (op === 'configuration') return snapshot
    if (op === 'saveConfiguration') {
      snapshot.config = input.config as ConfigurationSnapshot['config']; snapshot.revision = snapshot.revision === 'a'.repeat(64) ? 'b'.repeat(64) : 'c'.repeat(64)
      return { revision: snapshot.revision }
    }
  })
  const panel = await render(slots().main); await click(en.settings, panel); await click(en['section.security'], node('.as-settings-nav', panel))
  const form = node('.as-config-view:not([hidden])', panel), model = node('.as-model-fields', form)
  const mode = field<HTMLSelectElement>(en.guardMode, form), reviews = field<HTMLInputElement>(en.guardMaxReviews, form)
  expect([...mode.options].map(el => el.value)).toEqual(['semantic', 'off']); expect(mode.value).toBe('semantic')
  expect([reviews.value, reviews.min, reviews.max, reviews.step]).toEqual(['1', '0', '3', '1']); expect(button(en.applyConfig, form).disabled).toBe(true)
  const provider = field<HTMLSelectElement>(en.provider, model)
  expect(provider.value).toBe(''); await change(mode, 'off'); await change(provider, 'p1')
  expect(button(en.applyConfig, form).disabled).toBe(true)
  await change(field<HTMLSelectElement>(en.model, model), 'm1'); await change(field<HTMLSelectElement>(en.effort, model), 'high')
  for (const invalid of ['4', '0.5', '-1', '']) {
    await change(reviews, invalid); expect(button(en.applyConfig, form).disabled).toBe(true); expect(form.textContent).toContain(en.guardReviewsInvalid)
  }
  await change(reviews, '0'); await click(en.applyConfig, form)
  const dialog = node('dialog', form)
  for (const text of [en.guardMode, en['guardMode.off'], `${en.guardMaxReviews} · 0`, en.guardModel, 'p1 / m1 / high']) expect(dialog.textContent).toContain(text)
  await click(en.applyConfigConfirm, dialog)
  expect(snapshot.config).toMatchObject({ guardMode: 'off', guardMaxReviews: 0, guardModel: { provider: 'p1', model: 'm1', reasoningEffort: 'high' } })
  expect(reviews.value).toBe('0'); await change(mode, 'semantic'); await change(provider, '')
  await click(en.applyConfig, form); await click(en.applyConfigConfirm, node('dialog', form))
  expect(app.requests.filter(req => req.op === 'saveConfiguration').at(-1)?.input).toMatchObject({ revision: 'b'.repeat(64),
    config: { guardMode: 'semantic', guardMaxReviews: 0, guardModel: null } })
})

it('defaults the Git merge selector without dirtying a legacy draft and applies both explicit choices', async () => {
  const snapshot: ConfigurationSnapshot = { revision: 'a'.repeat(64), writable: true, credentialsWritable: true,
    config: { stateDir: '/state', studioCwd: '/work', assistantModel: null, leaderModel: null, workerModelRoutes: [], workerModelDefaults: {},
      defaultWorkerPermission: 'read-only', feishu: { mode: 'disabled' } }, feishu: { state: 'disabled', credential: 'none' } }
  const app = server(({ op, input }) => {
    if (op === 'configuration') return snapshot
    if (op === 'saveConfiguration') {
      snapshot.config = input.config as ConfigurationSnapshot['config']; snapshot.revision = snapshot.config.gitConcurrentMergeMode === 'keep-branch' ? 'b'.repeat(64) : 'c'.repeat(64)
      return { revision: snapshot.revision }
    }
  })
  const panel = await render(slots().main); await click(en.settings, panel); await click(en['section.security'], node('.as-settings-nav', panel))
  const form = node('.as-config-view:not([hidden])', panel), select = field<HTMLSelectElement>(en.gitConcurrentMergeMode, form)
  expect([...select.options].map(option => option.value)).toEqual(['auto-merge', 'keep-branch'])
  expect(select.value).toBe('auto-merge'); expect(button(en.applyConfig, form).disabled).toBe(true)
  for (const mode of ['keep-branch', 'auto-merge'] as const) {
    const revision = snapshot.revision
    await change(select, mode); await click(en.applyConfig, form)
    const dialog = node('dialog', form)
    expect(node('.as-settings-changes', dialog).textContent).toBe(`${en.gitConcurrentMergeMode} · ${en[`gitConcurrentMergeMode.${mode}`]}`)
    await click(en.applyConfigConfirm, dialog)
    expect(app.requests.filter(req => req.op === 'saveConfiguration').at(-1)?.input).toMatchObject({ revision, config: { gitConcurrentMergeMode: mode } })
    expect(select.value).toBe(mode); expect(button(en.applyConfig, form).disabled).toBe(true)
  }
})

it('shows model and stop-loss evidence with a read-only Advisor source link', async () => {
  const entry = { consultationId: 'consult-1', taskId: 'task-block', conversationId: 'assistant', projectId: null,
    requesterRole: 'assistant', requesterSessionId: 'frontend', advisorSessionId: 'expert', model: { provider: 'p', model: 'expert' },
    question: 'What changed?', adviceText: 'Review the failed parser check.', createdAt: at }
  const task: StudioTaskSummary = { displayCode: 'T-20261210-01', taskId: entry.taskId, projectId: null, projectName: null, conversationId: 'assistant', sourceSessionId: null,
    workerSessionId: null, sourceMessageId: null, requesterBotId: null, assigneeBotId: null, workspacePath: '/studio-work', permission: 'read-only',
    authorizationVersion: 3, status: 'blocked', title: 'Parser investigation', requestText: 'Check parser', resultSummary: null, checkResult: null,
    artifacts: [], externalJob: null, createdAt: at, updatedAt: at, model: { provider: 'p', model: 'worker' }, routeId: 'cheap-edit', failureStreak: 2,
    blockedReason: { obstacle: 'Parser check failed', attemptedPaths: ['#1: parser', '#2: parser'], resumeConditions: 'Supply an updated input.' } }
  const app = server(({ op }) => op === 'tasks' ? { items: [task] } : op === 'task' ? { ...task, consultations: { items: [entry] } }
    : op === 'record' ? { record: { ...record, id: 'expert', role: 'advisor' }, events: [] } : undefined)
  const panel = await render(slots().main)
  await click(en.tasks, panel); await click(node<HTMLButtonElement>('.as-task-row', panel))
  const detail = node('.as-task-detail', panel)
  for (const text of ['cheap-edit', 'p / worker', en.failureStreak, 'Parser check failed', '#1: parser', '#2: parser', 'Supply an updated input.', 'What changed?']) {
    expect(detail.textContent).toContain(text)
  }
  await click(node('summary', detail)); expect(detail.textContent).toContain(entry.adviceText)
  await click(en.source, node('details', detail))
  expect(app.requests.at(-1)).toMatchObject({ op: 'record', input: { sessionId: 'expert' } })
  expect(panel.querySelector('textarea')).toBeNull()
})

it('renders task owners and executors and merges each selected historical task poll into page two', async () => {
  vi.useFakeTimers()
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  const unassigned: StudioTaskSummary = { displayCode: 'T-20261210-01', taskId: 'latest', projectId: null, projectName: null, conversationId: 'assistant', sourceSessionId: 'assistant-session',
    workerSessionId: null, sourceMessageId: 'source', requesterBotId: 'bot-assistant', assigneeBotId: null, workspacePath: null, permission: 'read-only',
    authorizationVersion: 1, status: 'queued', title: 'Latest Assistant work', requestText: 'First page',
    resultSummary: null, checkResult: null, artifacts: [], externalJob: null, createdAt: at, updatedAt: at }
  const historical: StudioTaskSummary = { ...unassigned, taskId: 'historical', projectId: 'project-a', projectName: 'Project A',
    conversationId: 'project-a', sourceSessionId: 'leader-session', status: 'running', title: 'Historical project work', requestText: 'Second page' }
  let detail = historical
  const app = server(({ op, input }) => {
    if (op === 'tasks') return input.before === 20 ? { items: [historical] } : { items: [unassigned], next: 20 }
    if (op === 'task') return input.taskId === unassigned.taskId ? unassigned : detail
  })
  const panel = await render(slots().main)
  await click(en.tasks, panel)
  const row = (title: string) => Array.from(panel.querySelectorAll<HTMLButtonElement>('.as-task-row')).find(item => item.querySelector('strong')?.textContent === title)!
  const fact = (label: string) => Array.from(panel.querySelectorAll('.as-task-detail dt')).find(el => el.textContent === label)?.nextElementSibling?.textContent
  await click(row(unassigned.title))
  expect(fact(en.taskOwner)).toBe(en.assistant)
  expect(fact(en.taskExecutor)).toBe(en.taskExecutorUnassigned)
  await click(en.closeDetails, node('.as-task-detail', panel))
  await click(en.loadMoreTasks, panel)
  await click(row(historical.title))
  expect(fact(en.taskOwner)).toBe(en.taskProjectLeader)
  expect(fact(en.taskExecutor)).toBe(en.taskExecutorUnassigned)
  expect(node('.as-pill', row(historical.title)).textContent).toBe(en['taskStatus.running'])
  detail = { ...historical, status: 'delivered', authorizationVersion: 2, updatedAt: at + 4_000, workerSessionId: 'historical-worker' }
  await act(async () => { await vi.advanceTimersByTimeAsync(4_000) })
  expect(app.requests.filter(request => request.op === 'task' && request.input.taskId === historical.taskId)).toHaveLength(2)
  expect(app.requests.filter(request => request.op === 'tasks' && request.input.before === 20)).toHaveLength(1)
  expect(fact(en.taskState)).toBe(en['taskStatus.delivered'])
  expect(fact(en.taskExecutor)).toBe(en.taskWorker)
  expect(node('.as-pill', row(historical.title)).textContent).toBe(en['taskStatus.delivered'])
  await click(en.closeDetails, node('.as-task-detail', panel))
  expect(node('.as-pill', row(historical.title)).textContent).toBe(en['taskStatus.delivered'])
  expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort())
})

it('creates and edits an active project, sends an explicit null workspace and saves only edited archive fields', async () => {
  let current: StudioProjectSummary = { id: updateId, name: 'Phase Three', objective: 'Test workflow', workspacePath: '/work/phase3', state: 'active', managementEpoch: 1 }
  const archive: StudioProjectArchive = { projectId: current.id, decisions: 'Keep evidence', progress: '', openIssues: '', updatedAt: null, readonly: false }
  const app = server(({ op, input }) => {
    if (op === 'createProject' || op === 'updateProject') {
      if (op === 'updateProject') current = { ...current, objective: String(input.objective), workspacePath: null, managementEpoch: 2 }
      app.state.projects = [...app.state.projects.filter(project => project.id !== current.id), current]
      return current
    }
    if (op === 'projectArchive') return archive
    if (op === 'updateProjectArchive') return { ...archive, ...input, updatedAt: new Date(at).toISOString() }
  })
  const panel = await render(slots().main)
  const launcher = node('.as-project-nav > button', panel)
  expect(launcher.textContent).toContain(en.newProject)
  await click(launcher)
  const newForm = node('.as-project-nav form', panel)
  expect(button(en.createProject, newForm).disabled).toBe(true)
  await change(field<HTMLInputElement>(en.projectName, newForm), current.name)
  await change(field<HTMLTextAreaElement>(en.projectObjective, newForm), current.objective)
  await change(field<HTMLInputElement>(en.projectWorkspace, newForm), ` ${current.workspacePath} `)
  await click(en.createProject, newForm)
  expect(app.requests.find(request => request.op === 'createProject')?.input).toEqual({ name: current.name, objective: current.objective, workspacePath: current.workspacePath })
  expect(node('h2', panel).textContent).toBe(current.name)
  expect(panel.querySelector('.as-project-nav form')).toBeNull()
  const bar = node('.as-project-bar', panel)
  await click(en.manageProject, bar)
  expect(panel.textContent).not.toContain(current.id)
  await expectCopy(bar, current.id)
  const edit = node('.as-project-drawer form', bar)
  await change(field<HTMLTextAreaElement>(en.projectObjective, edit), 'Updated objective')
  await change(field<HTMLInputElement>(en.projectWorkspace, edit), '')
  await click(en.saveProject, edit)
  expect(app.requests.find(request => request.op === 'updateProject')?.input).toEqual({ projectId: current.id, expectedEpoch: 1, objective: 'Updated objective', workspacePath: null })
  expect(bar.textContent).toContain(en.noWorkspace)
  await click(en.projectArchive, bar)
  const dossier = node('.as-project-drawer form', bar)
  expect(field<HTMLTextAreaElement>(en['archiveField.decisions'], dossier).value).toBe(archive.decisions)
  const progress = field<HTMLTextAreaElement>(en['archiveField.progress'], dossier)
  expect(progress.readOnly).toBe(false)
  await change(progress, 'Verified the milestone')
  await click(en.saveArchive, dossier)
  expect(app.requests.find(request => request.op === 'updateProjectArchive')?.input).toEqual({ projectId: current.id, progress: 'Verified the milestone' })
  expect(dossier.textContent).toContain(en.archiveSaved)
})

it('confirms replacement and archiving, then opens the archived project read-only and reopens it from the archive list', async () => {
  const app = server(({ op, input }) => {
    const current = [...app.state.projects, ...(app.state.archivedProjects ?? [])][0]!
    if (op === 'projectArchive') return { projectId: current.id, decisions: 'Preserved decision', progress: '', openIssues: '', updatedAt: null, readonly: current.state === 'archived' }
    if (op === 'replaceProjectLeader' || op === 'archiveProject' || op === 'reopenProject') {
      const receipt = { ...current, managementEpoch: Number(input.expectedEpoch) + 1, state: op === 'archiveProject' ? 'archived' : 'active' } as const
      app.state.projects = receipt.state === 'active' ? [receipt] : []
      app.state.archivedProjects = receipt.state === 'archived' ? [receipt] : []
      return receipt
    }
  })
  const panel = await render(slots().main)
  await change(node<HTMLSelectElement>('[aria-label="Project conversation"]', panel), 'project-a')
  await click(en.manageProject, panel)
  await click(en.replaceProjectLeader, panel)
  const replace = node('dialog', panel)
  expect(replace.textContent).toContain(t('confirmBody.replaceProjectLeader', { name: 'Project A' }))
  expect(app.requests.some(request => request.op === 'replaceProjectLeader')).toBe(false)
  await click(en.cancel, replace)
  expect(panel.querySelector('dialog')).toBeNull()
  await click(en.replaceProjectLeader, panel)
  await click(en.replaceProjectLeader, node('dialog', panel))
  expect(app.requests.find(request => request.op === 'replaceProjectLeader')?.input).toEqual({ projectId: 'project-a', expectedEpoch: 1 })
  await click(en.archiveProject, panel)
  const archive = node('dialog', panel)
  expect(archive.textContent).toContain(t('confirmBody.archiveProject', { name: 'Project A' }))
  expect(app.requests.some(request => request.op === 'archiveProject')).toBe(false)
  await click(en.archiveProject, archive)
  expect(app.requests.find(request => request.op === 'archiveProject')?.input).toEqual({ projectId: 'project-a', expectedEpoch: 2 })
  await click(en.assistant, panel)
  const list = node<HTMLDetailsElement>('.as-project-nav-archived', panel)
  if (!list.open) await click(node('summary', list))
  await click('Project A', list)
  expect(node('h2', panel).textContent).toBe('Project A')
  expect(compose().disabled).toBe(true)
  expect(button(en.send, panel).disabled).toBe(true)
  expect(panel.querySelector(`[aria-label="${en.projectManagement}"] input`)).toBeNull()
  await click(en.projectArchive, node('.as-project-bar', panel))
  const readOnly = node('.as-project-drawer form', panel)
  expect(readOnly.textContent).toContain(en.archiveReadOnly)
  const textarea = field<HTMLTextAreaElement>(en['archiveField.decisions'], readOnly)
  expect(textarea.value).toBe('Preserved decision')
  expect(textarea.readOnly).toBe(true)
  expect(button(en.saveArchive, readOnly).disabled).toBe(true)
  await click(en.reopenProject, panel)
  expect(app.requests.find(request => request.op === 'reopenProject')?.input).toEqual({ projectId: 'project-a', expectedEpoch: 3 })
  expect(compose().disabled).toBe(false)
  expect(node('.as-project-bar', panel).textContent).toContain(en['projectSaved.reopenProject'])
  expect(list.textContent).toContain(en.noArchivedProjects)
})

it('isolates global and project preferences, edits the displayed version and forgets only after confirming literal text', async () => {
  const sample = '<img src=x onerror="bad()"> & <b>literal</b>'
  const global: StudioPreference = { preferenceId: rollbackId, key: 'format', projectId: null, text: 'Global value', state: 'active', version: 1,
    updatedAt: new Date(at).toISOString() }
  let current: StudioPreference | undefined
  const app = server(({ op, input }) => {
    if (op === 'preferences') return input.projectId ? current ? [current] : [] : [global]
    if (op === 'savePreference') return current = { ...global, preferenceId: 'project', projectId: 'project-a', text: String(input.text) }
    if (op === 'updatePreference') return current = { ...current!, text: String(input.text), version: 2 }
    if (op === 'forgetPreference') {
      const tombstone = { ...current!, text: '', state: 'forgotten', version: 3 }
      current = undefined
      return tombstone
    }
  })
  const panel = await render(slots().main)
  await change(node<HTMLSelectElement>('[aria-label="Project conversation"]', panel), 'project-a')
  await click(en.preferences, panel)
  expect(app.requests.at(-1)).toMatchObject({ op: 'preferences', input: {} })
  expect(panel.textContent).toContain(global.text)
  expect(panel.textContent).not.toContain(global.preferenceId)
  await expectCopy(node('article.as-card', panel), global.preferenceId)
  await click(en.projectPreferences, panel)
  expect(app.requests.at(-1)).toMatchObject({ op: 'preferences', input: { projectId: 'project-a' } })
  expect(panel.textContent).not.toContain(global.text)
  const form = node('.as-detail form', panel)
  await change(field<HTMLInputElement>(en.preferenceKey, form), 'format')
  await change(field<HTMLTextAreaElement>(en.preferenceText, form), sample)
  await click(en.addPreference, form)
  expect(app.requests.find(request => request.op === 'savePreference')?.input).toEqual({ projectId: 'project-a', key: 'format', text: sample })
  const item = node('.as-detail article', panel)
  expect(node('.as-message-text', item).textContent).toBe(sample)
  expect(item.querySelector('img, b')).toBeNull()
  await click(en.editPreference, item)
  expect(item.textContent).toContain(t('preferenceVersion', { version: 1 }))
  await change(field<HTMLTextAreaElement>(en.preferenceText, item), `${sample} updated`)
  await click(en.savePreference, item)
  expect(app.requests.find(request => request.op === 'updatePreference')?.input).toEqual({ projectId: 'project-a', key: 'format', expectedVersion: 1, text: `${sample} updated` })
  expect(item.textContent).toContain(t('preferenceVersion', { version: 2 }))
  expect(node('.as-message-text', item).textContent).toBe(`${sample} updated`)
  expect(item.querySelector('img, b')).toBeNull()
  await click(en.forgetPreference, item)
  expect(app.requests.some(request => request.op === 'forgetPreference')).toBe(false)
  const dialog = node('dialog', panel)
  expect(dialog.textContent).toContain(en.forgetPreferenceTitle)
  await click(en.forgetPreference, dialog)
  expect(app.requests.find(request => request.op === 'forgetPreference')?.input).toEqual({ projectId: 'project-a', key: 'format', expectedVersion: 2 })
  expect(panel.querySelector('.as-detail article')).toBeNull()
  expect(panel.textContent).toContain(en.preferenceForgotten)
  await click(en.globalPreferences, panel)
  expect(node('.as-detail article .as-message-text', panel).textContent).toBe(global.text)
})

const updateId = '11111111-1111-4111-8111-111111111111'
const rollbackId = '22222222-2222-4222-8222-222222222222'
const oldHash = 'a'.repeat(64), nextHash = 'b'.repeat(64)
const literalBuild = '<img src=x onerror=bad()>'
const updateRecord = (phase: StudioSelfUpdateRecord['phase'], overrides: Partial<StudioSelfUpdateRecord> = {}): StudioSelfUpdateRecord => ({
  updateId, kind: 'update', phase, createdAt: at, updatedAt: at, baselineBuildId: 'baseline', baselineFingerprint: oldHash,
  candidateBuildId: literalBuild, candidateFingerprint: nextHash, logRef: 'controller.log', ...overrides,
})
function updatesServer(handle: (request: Request) => unknown = () => undefined) {
  const current = { version: '0.1.0-fixture', buildId: 'updated-host', artifactFingerprint: oldHash }
  let record: StudioSelfUpdateRecord | null = null
  const app = server(request => request.op === 'selfUpdateStatus' ? { enabled: true, managedReload: true, current, record } : handle(request))
  const api = globalThis.fetch
  const probes = vi.fn()
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    if (url !== STUDIO_HEALTH) return api(url, init)
    probes()
    expect(init.method ?? 'GET').toBe('GET')
    expect(init.credentials).toBe('same-origin')
    expect(new Headers(init.headers).get(STUDIO_HEADER)).toBe('1')
    return Promise.resolve(Response.json({ ...current, ok: true, ready: true, phase: 'ready', pid: 42,
      sqlite: { version: 2, ok: true }, configOk: true, feishu: 'disabled' }))
  })
  return { ...app, current, probes, show: (value: StudioSelfUpdateRecord | null) => { record = value } }
}
async function renderUpdates() {
  const panel = await render(slots().main)
  await click(en.settings, panel)
  await click(en['section.updates'], panel)
  return panel
}

it('shows readable update versions and keeps full build identities inside technical details', async () => {
  const app = updatesServer()
  app.current.buildId = rollbackId
  app.show(updateRecord('awaiting_confirmation', { baselineCommit: '851e7dd', baselineBuiltAt: at,
    candidateCommit: '04682c4', candidateSubject: 'Verify release', expiresAt: at, pendingId: `self-update:${updateId}` }))
  const panel = await renderUpdates()
  const card = node('.as-update-record', panel)
  const running = node('.as-update-heading', panel).parentElement!
  expect(readingText(running)).toContain(`851e7dd（${formatLocalTime(at)}）`)
  expect(readingText(card)).toContain('04682c4 · Verify release')
  expect(readingText(card)).toContain(formatLocalTime(at))
  await expectTechnicalFields(running, [oldHash, rollbackId, STUDIO_WEB_BUILD_ID])
  await expectTechnicalFields(card, [updateId, oldHash, nextHash, literalBuild])
})

it('keeps task and self-update identifiers out of the pending reading flow but available to copy', async () => {
  const selfUpdate = updateRecord('awaiting_confirmation', { sourceHead: '04682c4', candidateSubject: 'Verify release' })
  const items = [{ ...confirmation, taskDisplayCode: 'T-20261210-03', taskId: rollbackId },
    { ...confirmation, id: `self-update:${updateId}`, taskId: undefined, selfUpdate, detail: formatUpdateConfirmation(selfUpdate) }]
  server(({ op }) => op === 'pending' ? { items } : undefined)
  const panel = await render(slots().main)
  await click(en.pending, panel)
  const cards = panel.querySelectorAll<HTMLElement>('.as-pending-item')
  expect(readingText(cards[0]!)).toContain('T-20261210-03')
  await expectTechnicalFields(cards[0]!, [rollbackId, confirmation.id])
  expect(readingText(cards[1]!)).toContain('当前版本：aaaaaaaa')
  expect(readingText(cards[1]!)).toContain('目标版本：04682c4 · Verify release')
  await expectTechnicalFields(cards[1]!, [updateId, oldHash, nextHash])
})

it('shows the Host version and current browser build, then offers a manual refresh only for a mismatch', async () => {
  const app = updatesServer()
  const panel = await renderUpdates()
  expect(panel.textContent).toContain(app.current.version)
  expect(panel.textContent).toContain(app.current.buildId)
  expect(panel.textContent).toContain(STUDIO_WEB_BUILD_ID)
  expect(panel.textContent).toContain(en['updateHealth.ready'])
  expect(panel.textContent).toContain(en.updateBrowserOutdated)
  expect(button(en.updateReloadPage, panel).disabled).toBe(false)
  expect(app.probes).toHaveBeenCalled()
  app.current.buildId = STUDIO_WEB_BUILD_ID
  await click(en.updateRefreshStatus, panel)
  expect(panel.textContent).not.toContain(en.updateBrowserOutdated)
})

it.each([true, false])('prepares once, polls by update ID and uses the unified answer flow (approve=%s)', async approve => {
  vi.useFakeTimers()
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  const id = `self-update:${updateId}`
  const app = updatesServer(({ op, input }) => {
    if (op === 'prepareSelfUpdate') {
      const running = updateRecord('prechecking', { logRef: 'precheck.log' })
      app.show(running)
      return running
    }
    if (op === 'answer') {
      app.show(updateRecord(approve ? 'approved' : 'cancelled'))
      return { ...confirmation, id, state: 'resolved', answeredBy: 'gui', answer: input.value }
    }
  })
  app.state.projects[0]!.workspacePath = '/registered-source'
  const panel = await renderUpdates()
  await change(node<HTMLSelectElement>('.as-config-view:not([hidden]) fieldset select', panel), JSON.stringify(['project-a', 1]))
  await click(en.updatePrepare, panel)
  expect(app.requests.filter(item => item.op === 'prepareSelfUpdate').map(({ input }) => input)).toEqual([
    { requestId: expect.stringMatching(/^[0-9a-f]{32}$/u), expectedCurrentFingerprint: oldHash, projectId: 'project-a', expectedEpoch: 1 },
  ])
  expect(panel.textContent).toContain(en['updatePhase.prechecking'])
  expect(app.requests.some(item => item.op === 'answer')).toBe(false)
  app.show(updateRecord('awaiting_confirmation', { pendingId: id, expiresAt: at + 15 * 60_000 }))
  const beforePoll = app.requests.length
  await act(async () => { await vi.advanceTimersByTimeAsync(2_500) })
  expect(app.requests.slice(beforePoll).some(item => item.op === 'selfUpdateStatus' && item.input.updateId === updateId)).toBe(true)
  expect(panel.textContent).toContain(en['updatePhase.awaiting_confirmation'])
  await click(approve ? en.updateApprove : en.updateCancel, panel)
  expect(app.requests.filter(item => item.op === 'answer').map(item => item.input)).toEqual([{ id, value: SELF_UPDATE_CHOICES[approve ? 0 : 1] }])
  expect(panel.textContent).toContain(en[approve ? 'updatePhase.approved' : 'updatePhase.cancelled'])
})

it('renders failures and safe log references literally, and requests rollback only for the verified earlier release', async () => {
  const app = updatesServer(({ op }) => {
    if (op === 'rollbackSelfUpdate') {
      const rollback = updateRecord('awaiting_confirmation', { updateId: rollbackId, rollbackOf: updateId, kind: 'rollback',
        pendingId: `self-update-rollback:${rollbackId}`, baselineFingerprint: nextHash, candidateFingerprint: oldHash })
      app.show(rollback)
      return rollback
    }
  })
  const panel = await renderUpdates()
  for (const phase of ['failed_precheck', 'rolled_back', 'recovery_required'] as const) {
    const failureCode = phase === 'failed_precheck' ? 'PRECHECK_FAILED' : phase === 'rolled_back' ? 'ORIGIN_MISMATCH' : 'ROLLBACK_FAILED'
    const logRef = phase === 'failed_precheck' ? 'precheck.log' : 'controller.log'
    app.show(updateRecord(phase, { failedPhase: phase === 'failed_precheck' ? 'prechecking' : 'starting', exitCode: 7, failureCode, logRef }))
    await click(en.updateRefreshStatus, panel)
    const card = node('.as-update-record', panel)
    expect(card.textContent).toContain(en[`updatePhase.${phase}`])
    expect(card.textContent).toContain(literalBuild)
    expect(card.querySelector('img, script')).toBeNull()
    expect(card.textContent).not.toMatch(/private-owner|bad\(\)<\/script>/u)
    expect(card.textContent).toContain(`updates/${updateId}/${logRef}`)
    expect(card.textContent).toContain(en[`updateFailure.${failureCode}`])
    expect(card.textContent).not.toContain(en.updateRequestRollback)
  }
  expect(button(en.updatePrepare, panel).closest('fieldset')?.disabled).toBe(false)
  app.show(updateRecord('succeeded'))
  await click(en.updateRefreshStatus, panel)
  expect(panel.textContent).not.toContain(en.updateRequestRollback)
  app.current.artifactFingerprint = nextHash
  await click(en.updateRefreshStatus, panel)
  await click(en.updateRequestRollback, panel)
  expect(app.requests.find(item => item.op === 'rollbackSelfUpdate')?.input).toEqual({ updateId, requestId: expect.any(String), expectedCurrentFingerprint: nextHash })
  expect(panel.textContent).toContain(en['updateRecord.rollback'])
  expect(button(en.updateApproveRollback, panel).disabled).toBe(false)
  expect(app.requests.some(item => item.op === 'answer')).toBe(false)
})

it('hides duplicate direct-relay Worker result folds while keeping paraphrased or distinct-source artifacts', async () => {
  const workerSource = { sessionId: 'worker-session-1', eventSeq: 9 }, otherSource = { sessionId: 'worker-session-2', eventSeq: 4 }
  const items = [
    message('direct', 'Checked package.json: agent-studio@0.1.0', {
      role: 'assistant', source: workerSource, receipt: deliveryReceipt,
      artifacts: [{ title: 'Worker result', text: 'Checked package.json: agent-studio@0.1.0', source: workerSource }],
    }),
    message('paraphrased', 'Summary: package version is 0.1.0.', {
      role: 'assistant', source: workerSource,
      artifacts: [{ title: 'Worker result', text: 'Raw worker report: agent-studio@0.1.0', source: workerSource }],
    }),
    message('distinct-source', 'Checked package.json: agent-studio@0.1.0', {
      role: 'assistant', source: workerSource,
      artifacts: [{ title: 'Worker result', text: 'Checked package.json: agent-studio@0.1.0', source: otherSource }],
    }),
  ]
  server(({ op }) => op === 'timeline' ? { items } : undefined)
  const panel = await render(slots().main)
  const direct = node('[data-message-id="direct"]', panel)
  expect(direct.querySelector('.as-artifacts')).toBeNull()
  expect(direct.querySelector('.as-receipt')).not.toBeNull()
  expect(button(en.source, direct)).not.toBeNull()
  const paraphrased = node('[data-message-id="paraphrased"]', panel)
  expect(node('.as-artifact summary', paraphrased).textContent).toBe('Worker result')
  expect(node('.as-artifact-body', paraphrased).textContent).toContain('Raw worker report')
  const distinct = node('[data-message-id="distinct-source"]', panel)
  expect(node('.as-artifact summary', distinct).textContent).toBe('Worker result')
})

import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, type RequestListener } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { ManagedWorkerStore, type StudioTaskInput } from '../src/managed-worker/store.ts'
import { studioConfiguration } from '../src/studio/configuration.ts'
import { studioTaskText } from '../src/studio/domain.ts'
import { registerStudioHttp, type StudioHttpOperations } from '../src/studio/http.ts'
import { ASSISTANT_CONVERSATION as room, STUDIO_API, STUDIO_HEADER, type StudioAssetSummary, type StudioMessage } from '../src/studio/protocol.ts'
import { StudioService } from '../src/studio/service.ts'
import { DEFAULT_ASSET_POLICY } from '../src/studio/settings-protocol.ts'
import { configurationChange } from '../src/studio/settings-schema.ts'
import { studioOwnerMessageId } from '../src/studio/source.ts'

function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'studio-stage-b-')), state = join(root, 'state'), work = join(root, 'work')
  mkdirSync(work)
  const policy = { ...DEFAULT_ASSET_POLICY }, database = join(state, 'studio.sqlite')
  const store = new ManagedWorkerStore(database, state, [], () => policy)
  onTestFinished(() => {
    store.close()
    if (realpathSync(root) !== root || dirname(root) !== realpathSync(tmpdir()) || !basename(root).startsWith('studio-stage-b-')) throw new Error('Unsafe fixture cleanup')
    rmSync(root, { recursive: true })
  })
  const input = (message: StudioMessage, extra?: Partial<StudioTaskInput>): StudioTaskInput => ({ projectId: null, requestId: message.id,
    sourceMessageId: studioOwnerMessageId(message.id), requesterBotId: store.assistantBotId, workspacePath: work,
    permission: 'read-only', requestText: message.text, ...extra })
  const user = (text: string, assetIds?: string[], conversationId = room) => store.studio.addUser({ text, requestId: randomUUID(),
    conversationId, channel: 'gui', ...(assetIds && { assetIds }) }).message
  const file = (name: string, data = name) => { const path = join(work, name); writeFileSync(path, data); return path }
  return { store, root, work, state, policy, database, input, user, file }
}

async function http() {
  const f = fixture(), server = createServer(), peer = { id: 'browser', signal: new AbortController().signal, principal: { kind: 'owner' } }, stop = new AbortController()
  const ctx = { on: () => () => {}, logger: { warn: vi.fn() }, deviceHub: { lookup: () => ({}) }, webServer: {
    register: ({ handler }: { handler: (...args: [...Parameters<RequestListener>, (typeof peer)?]) => void }) => {
      const serve: RequestListener = (req, res) => handler(req, res, req.headers.cookie === 'test=owner' ? peer : undefined)
      server.on('request', serve); return () => server.off('request', serve)
    },
  } } as unknown as Context
  const service = new StudioService(ctx, f.store, f.work, { assistant: null, leader: null }, () => false, stop.signal, () => 'disabled', () => {})
  vi.spyOn(service.sessions, 'enqueue').mockImplementation(() => {})
  const close = registerStudioHttp(ctx,
    () => true, service.operations as StudioHttpOperations, { assets: f.store.assets, beginWrite: () => () => {}, health: () => service.health() })
  await new Promise<void>((done, reject) => server.once('error', reject).listen(0, '127.0.0.1', done))
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('No loopback port')
  const url = `http://127.0.0.1:${address.port}${STUDIO_API}`
  onTestFinished(() => { close(); stop.abort(); server.closeAllConnections(); server.close() })
  const headers = { [STUDIO_HEADER]: '1', cookie: 'test=owner' }
  const post = (path: string, data?: unknown) => fetch(url + path, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
    ...(data !== undefined && { body: JSON.stringify(data) }) })
  const upload = (name: string, value: string, type = 'application/octet-stream') => fetch(`${url}/assets/upload?filename=${encodeURIComponent(name)}&conversationId=assistant`,
    { method: 'POST', headers: { ...headers, 'content-type': type }, body: value })
  const get = (path: string) => fetch(url + path, { headers })
  return { ...f, service, url, get, post, upload, headers }
}

it('keeps old settings drafts compatible and validates new policy values before saving', () => {
  const host = { stateDir: '/isolated-state', studioCwd: '/work', workerModelRoutes: [], workerModelDefaults: {}, defaultWorkerPermission: 'read-only' as const }
  const old = studioConfiguration(host), draft = (config: typeof old) => configurationChange.safeParse({ config, allowReload: true, revision: 'a'.repeat(64) })
  expect(draft(old).success).toBe(true)
  expect(DEFAULT_ASSET_POLICY).toEqual({ quotaMb: 2048, maxFileMb: 50, retentionDays: 30 })
  const policy = { quotaMb: 80, maxFileMb: 8, retentionDays: 7 }
  expect(studioConfiguration({ ...host, assetPolicy: policy }).assetPolicy).toEqual(policy)
  expect(draft({ ...old, assetPolicy: policy }).success).toBe(true)
  for (const patch of [{ quotaMb: -1 }, { maxFileMb: 0.5 }, { retentionDays: -30 }]) expect(draft({ ...old, assetPolicy: { ...policy, ...patch } }).success).toBe(false)
})

describe('authenticated HTTP asset handoff', () => {
  it('admits only owner requests and rejects oversized streamed bodies, missing, special and protected paths', async () => {
    const f = await http()
    expect((await fetch(f.url + '/assets/storage')).status).toBe(401)
    expect((await fetch(f.url + '/assets/storage', { headers: { cookie: 'test=owner' } })).status).toBe(403)
    expect((await fetch(f.url + '/assets/storage', { headers: { ...f.headers, origin: 'https://other.invalid' } })).status).toBe(403)
    expect((await f.get('/assets/upload')).status).toBe(405)
    const denied = await f.post('/assets/reference', { path: f.database })
    expect(denied.status).toBe(403); expect(await denied.json()).toMatchObject({ code: 'STUDIO_ASSET_PROTECTED' })
    for (const path of [f.work, join(f.work, 'missing'), 'relative.txt']) {
      const res = await f.post('/assets/reference', { path }); expect(res.status).toBe(400); expect(await res.json()).toMatchObject({ code: 'STUDIO_ASSET_INVALID' })
    }
    f.policy.maxFileMb = 4 / (1024 * 1024)
    const body = new ReadableStream({ start(controller) { controller.enqueue(Buffer.from('123')); controller.enqueue(Buffer.from('45')); controller.close() } })
    const init: RequestInit & { duplex: 'half' } = { method: 'POST', headers: f.headers, duplex: 'half', body }
    const large = await fetch(f.url + '/assets/upload?filename=text.txt', init)
    expect(large.status).toBe(413); expect(await large.json()).toMatchObject({ code: 'STUDIO_ASSET_TOO_LARGE' })
    expect(f.store.assets.list()).toEqual([])
  })

  it('streams verified content, forces HTML/SVG attachment, toggles pins and manually reclaims expired blobs', async () => {
    const f = await http()
    f.policy.retentionDays = 0
    const path = f.file('report.md', 'hello')
    const ref = await (await f.post('/assets/reference', { path })).json() as StudioAssetSummary
    expect(ref).toMatchObject({ filename: 'report.md', storageMode: 'reference', safeInline: true, sizeBytes: 5 })
    const read = await f.get(`/assets/${ref.assetId}/content`)
    expect(read.headers.get('content-type')).toBe('text/markdown'); expect(read.headers.get('x-content-type-options')).toBe('nosniff')
    expect(read.headers.get('content-disposition')).toMatch(/^inline;/); expect(await read.text()).toBe('hello')
    const items: StudioAssetSummary[] = []
    for (const name of ['evil.html', 'evil.svg']) {
      const a = await (await f.upload(name, name, 'image/png')).json() as StudioAssetSummary
      items.push(a); expect(a).not.toHaveProperty('managedBlob'); expect(a.safeInline).toBe(false)
      const res = await f.get(`/assets/${a.assetId}/content`); expect(res.headers.get('content-disposition')).toMatch(/^attachment;/); expect(await res.text()).toBe(name)
    }
    const pinned = items[0]!, freed = items[1]!
    expect(await (await f.post(`/assets/${pinned.assetId}/pin`)).json()).toMatchObject({ pinned: true })
    expect(await (await f.get('/assets/storage')).json()).toMatchObject({ managedCount: 2, referenceCount: 1, reclaimableBytes: freed.sizeBytes, pinnedCount: 1 })
    expect(await (await f.post('/assets/gc')).json()).toMatchObject({ expiredCount: 1, removedBlobs: 1, freedBytes: freed.sizeBytes, stats: { managedCount: 1 } })
    expect((await f.get(`/assets/${freed.assetId}/content`)).status).toBe(410)
    expect(await (await f.post(`/assets/${pinned.assetId}/pin`, { pinned: false })).json()).toMatchObject({ pinned: false })
    expect(existsSync(path)).toBe(true)
  })

  it('does not reopen a swapped reference path after verification', async () => {
    const f = await http(), path = f.file('input.txt', 'original')
    const ref = await (await f.post('/assets/reference', { path })).json() as StudioAssetSummary
    const original = f.store.assets.openContent.bind(f.store.assets)
    vi.spyOn(f.store.assets, 'openContent').mockImplementationOnce((id: string) => {
      const content = original(id, { descriptor: true })
      renameSync(path, join(f.work, 'old')); symlinkSync(f.database, path)
      return content
    })
    expect(await (await f.get(`/assets/${ref.assetId}/content`)).text()).toBe('original')
    expect((await f.get(`/assets/${ref.assetId}/content`)).status).toBe(409)
  })

  it('binds a Web upload and local path to one owner message and task; invalid submissions leave no partial message', async () => {
    const f = await http(), refPath = f.file('budget.csv', 'a,b')
    const a = await (await f.upload('input.txt', 'abc')).json() as StudioAssetSummary
    const b = await (await f.post('/assets/reference', { path: refPath, conversationId: room })).json() as StudioAssetSummary
    const input = { conversationId: room, requestId: 'files', text: 'Inspect the materials', assetIds: [a.assetId, b.assetId] }
    const bad = await f.post('', { op: 'send', input: { ...input, assetIds: [a.assetId, randomUUID()] } })
    expect(bad.status).toBe(404); expect(f.store.assets.get(a.assetId).messageId).toBeNull(); expect(f.store.studio.messages(room).items).toEqual([])
    const message = await (await f.post('', { op: 'send', input })).json() as StudioMessage
    expect(message.assets?.map(a => a.filename).sort()).toEqual(['budget.csv', 'input.txt'])
    expect((await (await f.post('', { op: 'send', input })).json()).id).toBe(message.id)
    const id = f.store.registerTask(f.input(message)).taskId
    expect(f.store.task(id)?.inputs?.map(a => a.assetId).sort()).toEqual(input.assetIds.sort())
    expect(f.store.workerRequest(id, input.text)).toContain(refPath)
    expect(f.store.assets.readablePathsForTask(id)).toHaveLength(2)
    const another = f.user('Unrelated task'), other = f.store.registerTask(f.input(another)).taskId
    expect(f.store.assets.readablePathsForTask(other)).toEqual([])
    expect(f.store.studio.messages(room).items.find(m => m.id === message.id)?.assets).toEqual(message.assets)
    const foreign = f.store.assets.registerReference({ sourcePath: refPath, direction: 'input', originChannel: 'web', conversationId: 'foreign', projectId: 'foreign', messageId: 'foreign-msg' })
    const count = f.store.tasks().items.length
    expect(() => f.store.registerTask(f.input(f.user('illegal'), { assetIds: [foreign.assetId] }))).toThrow('in this conversation')
    expect(f.store.tasks().items).toHaveLength(count)
  })
})

it('links only explicitly delivered files to the Feishu outbox, retains legacy artifacts and reports changed originals', () => {
  const f = fixture(), scope = 'binding'
  f.store.studio.activateFeishu(scope, 1)
  const msg = f.user('Deliver results'), id = f.store.registerTask(f.input(msg)).taskId
  const execution = f.store.beginExecution(id, randomUUID(), null, {})!
  const path = f.file('report.txt', 'one'), out = f.store.assets.registerArtifact({ sourcePath: path, originChannel: 'workspace', taskId: id }).record
  f.store.finishExecution(execution, { eventSeq: 11, text: 'done' }, 'delivered', { version: 1, changedFiles: [], checks: [], overallCheckStatus: 'not_run' })
  expect(f.store.task(id)).toMatchObject({ outputs: [{ assetId: out.assetId }], artifacts: [] }); expect(studioTaskText(f.store.task(id)!)).toContain('report.txt')
  const root = f.store.studio.nextFeishu(scope)!
  expect(root.outputs).toBeUndefined()
  expect(f.store.studio.finishFeishu(root.id, 'om_owner')).toBe(true)
  const reply = f.store.studio.addReply(msg.id, 'receipt', undefined, undefined, false, id)
  expect(reply.assets).toMatchObject([{ assetId: out.assetId, direction: 'output' }])
  expect(f.store.studio.nextFeishu(scope)).toMatchObject({ parentId: 'om_owner', outputs: [{ assetId: out.assetId }] })
  writeFileSync(path, 'changed'); expect(f.store.task(id, true)?.outputs?.[0]?.state).toBe('source_changed')
  expect(readFileSync(path, 'utf8')).toBe('changed')
})

import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { ManagedWorkerStore } from '../src/managed-worker/store.ts'
import { feishuSourceScope } from '../src/studio/feishu-binding.ts'
import { FEISHU_FILE_MAX_BYTES, FEISHU_IMAGE_MAX_BYTES, StudioFeishuSdk, type StudioFeishuCallbacks } from '../src/studio/feishu-sdk.ts'
import { StudioFeishuConversation } from '../src/studio/feishu.ts'
import { ASSISTANT_CONVERSATION as room } from '../src/studio/protocol.ts'
import { StudioService } from '../src/studio/service.ts'
import { studioOwnerMessageId } from '../src/studio/source.ts'

const binding = { appId: 'cli_0123456789abcdef', botOpenId: 'ou_robot', ownerOpenId: 'ou_owner', chatId: 'oc_private' }
const scope = feishuSourceScope(binding), cutover = Date.now() - 60_000
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aTd8AAAAASUVORK5CYII=', 'base64')
const denied = { ok: false, permissionDenied: true, reason: 'private vendor diagnostic' } as const
const source = (id: string, type: string, body: unknown, fields: object = {}) => ({ schema: '2.0', app_id: binding.appId, event_type: 'im.message.receive_v1',
  sender: { sender_type: 'user', sender_id: { open_id: binding.ownerOpenId } }, message: { message_id: id, chat_id: binding.chatId, chat_type: 'p2p',
    create_time: String(cutover + 1), message_type: type, content: JSON.stringify(body), ...fields } })

/** 只替换飞书 SDK 的远端调用；受理、字节核验、根消息认领以及分片回执均走真实宿主。 */
async function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'studio-b-feishu-')), work = join(root, 'work'), state = join(root, 'state')
  mkdirSync(work)
  const db = join(state, 'studio.sqlite'), domain = new ManagedWorkerStore(db, state), { studio: store, assets } = domain
  store.activateFeishu(scope, cutover)
  const stop = new AbortController(), warn = vi.fn(), ctx = { on: () => () => {}, logger: { warn } } as unknown as Context
  const service = new StudioService(ctx, domain, work, { assistant: null, leader: null }, () => true, stop.signal, () => channel.state, () => channel.wake())
  vi.spyOn(service.sessions, 'enqueue').mockImplementation(() => {})
  const sdk = new StudioFeishuSdk(binding.appId, 'fixture-secret'), connected = Promise.withResolvers<StudioFeishuCallbacks>()
  vi.spyOn(sdk, 'botOpenId').mockResolvedValue(binding.botOpenId)
  vi.spyOn(sdk, 'listen').mockImplementation(async (signal, hooks) => {
    hooks.ready(); connected.resolve(hooks)
    if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
  })
  vi.spyOn(sdk, 'addReaction').mockResolvedValue({ ok: false, permissionDenied: false })
  const download = vi.spyOn(sdk, 'downloadMessageResource').mockImplementation(async ({ type }) => type === 'image' ? { ok: true, data: png }
    : { ok: true, data: Buffer.from('a,b'), contentType: 'text/csv; charset=utf-8' })
  const uploadImage = vi.spyOn(sdk, 'uploadImage').mockResolvedValue({ ok: true, imageKey: 'img_uploaded' })
  const uploadFile = vi.spyOn(sdk, 'uploadFile').mockResolvedValue({ ok: true, fileKey: 'file_uploaded' })
  const sendImage = vi.spyOn(sdk, 'sendImage').mockResolvedValue({ ok: true, messageId: 'om_sentImage' })
  const sendFile = vi.spyOn(sdk, 'sendFile').mockResolvedValue({ ok: true, messageId: 'om_sentFile' })
  const card = vi.spyOn(sdk, 'replyCard').mockResolvedValue('om_delivery'), patch = vi.spyOn(sdk, 'patchCard').mockResolvedValue(undefined)
  const warning = vi.spyOn(sdk, 'replyText').mockResolvedValue(undefined), textPart = vi.spyOn(sdk, 'replyTextReceipt').mockResolvedValue('om_summary')
  const permission = vi.spyOn(service.feishu, 'mediaPermission'), receive = vi.spyOn(service.feishu, 'receive')
  const claim = store.nextFeishu.bind(store), next = vi.spyOn(store, 'nextFeishu'), finish = vi.spyOn(store, 'finishFeishu'), read = vi.spyOn(assets, 'readContentBuffer')
  const channel: StudioFeishuConversation = new StudioFeishuConversation(sdk, binding, service.feishu, () => true, warn)
  const run = channel.run(stop.signal)
  const close = async () => { stop.abort(); await run; domain.close() }
  onTestFinished(async () => {
    await close()
    if (realpathSync(root) !== root || dirname(root) !== realpathSync(tmpdir()) || !basename(root).startsWith('studio-b-feishu-')) throw new Error('Unsafe fixture cleanup')
    rmSync(root, { recursive: true })
  })
  const hooks = await connected.promise
  const input = (id: string) => store.feishuInput(scope, id)
  const file = (name: string, bytes: string | Buffer) => { const path = join(work, name); writeFileSync(path, bytes); return path }
  function deliver(register: (taskId: string) => void) {
    const user = store.addUser({ channel: 'feishu', conversationId: room, requestId: 'om_owner', text: 'Send results', createdAt: cutover + 1, feishu: { scope, id: 'om_owner' } }).message
    const { taskId } = domain.registerTask({ requestId: user.id, sourceMessageId: studioOwnerMessageId(user.id), requesterBotId: domain.assistantBotId,
      projectId: null, workspacePath: work, requestText: user.text, permission: 'workspace-write' })
    const execution = domain.beginExecution(taskId, randomUUID(), null, {})!
    register(taskId)
    domain.finishExecution(execution, { eventSeq: 8, text: 'done' }, 'delivered', { version: 1, changedFiles: [], checks: [], overallCheckStatus: 'not_run' })
    const result = store.addReply(user.id, '交付完成', undefined, undefined, false, taskId)
    channel.wake(); return result
  }
  return { input, hooks, service, store, channel, assets, db, state, close, file, deliver, permission, download, uploadImage, uploadFile, sendImage, sendFile,
    card, patch, textPart, warning, receive, claim, next, finish, read, warn }
}

describe('Feishu managed inputs', () => {
  it.each(['image', 'file'] as const)('persists the exact %s bytes and binds the asset ID to the owner message', async type => {
    const f = await fixture(), id = 'om_material', fileKey = 'resource_1'
    const event = source(id, type, type === 'image' ? { image_key: fileKey } : { file_key: fileKey, file_name: 'table.csv' })
    f.hooks.receive(event); f.hooks.receive(event)
    await vi.waitFor(() => expect(f.input(id)?.assets).toHaveLength(1))
    f.hooks.receive(event)
    expect(f.download).toHaveBeenCalledExactlyOnceWith({ messageId: id, fileKey, type, maxBytes: f.assets.maxFileBytes }, expect.any(AbortSignal))
    const asset = f.input(id)!.assets![0]!
    expect(asset).toMatchObject({ direction: 'input', originChannel: 'feishu', storageMode: 'managed', state: 'available', mimeType: type === 'image' ? 'image/png' : 'text/csv' })
    expect(f.assets.get(asset.assetId)).toMatchObject({ messageId: f.input(id)!.id, conversationId: room, projectId: null })
    expect(f.assets.readContentBuffer(asset.assetId, 1024)).toEqual(type === 'image' ? png : Buffer.from('a,b'))
    expect(f.receive).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id, assetIds: [asset.assetId] }), expect.any(AbortSignal))
    expect(f.assets.list()).toHaveLength(1); expect(f.warning).not.toHaveBeenCalled()
  })

  it.each([true, false])('keeps post text and both embedded resources, localized=%s', async localized => {
    const f = await fixture(), post = { title: '检视', content: [[{ tag: 'text', text: '结果' }, { tag: 'a', text: '如下', href: 'https://example.org' }],
      [{ tag: 'img', image_key: 'img_post' }, { tag: 'file', file_key: 'file_post', file_name: 'data.csv' }, { tag: 'img', image_key: 'img_post' }]] }
    f.hooks.receive(source('om_post', 'post', localized ? { zh_cn: post, en_us: { title: 'Never concatenate translations', content: [[{ tag: 'img', image_key: 'other_img' }]] } } : post))
    await vi.waitFor(() => expect(f.input('om_post')?.assets).toHaveLength(2))
    expect(f.input('om_post')!.text).toBe('检视\n结果如下')
    expect(f.download.mock.calls.map(([{ messageId, fileKey, type }]) => [messageId, fileKey, type])).toEqual([['om_post', 'img_post', 'image'], ['om_post', 'file_post', 'file']])
    expect(f.receive.mock.calls[0]![0].assetIds).toHaveLength(2)
  })

  it('rejects untrusted or pre-binding coordinates before touching resources', async () => {
    const f = await fixture(), good = source('om_rejected', 'image', { image_key: 'img_key' })
    for (const e of [{ ...good, app_id: 'other' }, { ...good, sender: { ...good.sender, sender_id: { open_id: 'ou_other' } } },
      ...[{ create_time: String(cutover) }, { chat_id: 'oc_other' }, { chat_type: 'group' }, { root_id: 'bad' }].map(fields => ({ ...good, message: { ...good.message, ...fields } }))]) f.hooks.receive(e)
    expect(f.download).not.toHaveBeenCalled(); expect(f.warning).not.toHaveBeenCalled(); expect(f.receive).not.toHaveBeenCalled()
  })

  it('reports oversized, malformed, corrupt and inaccessible items in the original thread without dropping the text or usable file', async () => {
    const f = await fixture()
    f.download.mockResolvedValueOnce({ ok: false, permissionDenied: false, tooLarge: true, reason: 'vendor diagnostic' })
      .mockResolvedValueOnce({ ok: true, data: Buffer.from('not an image'), contentType: 'image/png' })
      .mockResolvedValueOnce({ ok: false, permissionDenied: false, reason: 'vendor diagnostic' })
    f.hooks.receive(source('om_partial', 'post', { content: [[{ tag: 'text', text: '继续处理文本' }, { tag: 'file', file_key: 'large', file_name: 'large.csv' },
      { tag: 'img', image_key: 'corrupt' }, { tag: 'img' }, { tag: 'file', file_name: 'broken.txt', file_key: 'fail' }, { tag: 'file', file_key: 'ok', file_name: 'ok.csv' }]] }))
    await vi.waitFor(() => expect(f.warning).toHaveBeenCalledOnce())
    expect(f.input('om_partial')).toMatchObject({ text: '继续处理文本', assets: [{ filename: 'ok.csv' }] })
    const [chat, parent, explanation] = f.warning.mock.calls[0]!
    expect([chat, parent]).toEqual([binding.chatId, 'om_partial'])
    for (const term of ['large.csv', '超过', '数据损坏', 'broken.txt', '未读取']) expect(explanation).toContain(term)
    expect(explanation).not.toContain('vendor diagnostic'); expect(f.assets.list()).toHaveLength(1)
    f.hooks.receive(source('om_invalid', 'image', {}, { content: '{' }))
    await vi.waitFor(() => expect(f.warning).toHaveBeenCalledTimes(2)); expect(f.input('om_invalid')).toBeUndefined()
  })

  it('does not mistake a truncated PNG header for a usable image, even with an image MIME', async () => {
    const f = await fixture(); f.download.mockResolvedValueOnce({ ok: true, data: png.subarray(0, 40), contentType: 'image/png' })
    f.hooks.receive(source('om_truncated', 'image', { image_key: 'truncated_png' }))
    await vi.waitFor(() => expect(f.warning).toHaveBeenCalledWith(binding.chatId, 'om_truncated', expect.stringContaining('损坏，未读取'), expect.any(String), expect.any(AbortSignal)))
    expect(f.assets.list()).toEqual([]); expect(f.receive).not.toHaveBeenCalled()
  })

  it('degrades once per binding for denial, preserves text and recovers on a later successful download', async () => {
    const f = await fixture(); f.download.mockResolvedValueOnce(denied).mockResolvedValueOnce(denied)
    for (const id of ['om_first', 'om_second']) {
      f.hooks.receive(source(id, 'post', { content: [[{ tag: 'text', text: '保留原文' }, { tag: 'img', image_key: 'denied' }]] }))
      await vi.waitFor(() => expect(f.input(id)).toMatchObject({ text: '保留原文' }))
    }
    expect(f.permission.mock.calls).toEqual([[true]])
    expect(f.warning.mock.calls.map(([chat, id, msg]) => [chat, id, msg])).toEqual(['om_first', 'om_second'].map(id => [binding.chatId, id, expect.stringContaining('im:resource')]))
    expect(f.assets.list()).toEqual([])
    f.hooks.receive(source('om_ok', 'image', { image_key: 'allowed' }))
    await vi.waitFor(() => expect(f.input('om_ok')?.assets).toHaveLength(1))
    expect(f.permission.mock.calls).toEqual([[true], [false]])
  })
})

describe('Feishu task output delivery', () => {
  it('sends verified image/file parts only under the confirmed delivery root; duplicate source and outbox replay do not resend media', async () => {
    const f = await fixture(), csv = Buffer.from('hello,csv')
    f.download.mockResolvedValueOnce(denied); f.hooks.receive(source('om_denied', 'file', { file_key: 'file_denied' }))
    await vi.waitFor(() => expect(f.permission.mock.calls).toEqual([[true]]))
    f.next.mockImplementation(scope => {
      const delivery = f.claim(scope)
      if (delivery?.outputs?.[0]) delivery.outputs.push(delivery.outputs[0])
      return delivery
    })
    const reply = f.deliver(taskId => {
      for (const [filename, buffer] of [['chart.png', png], ['report.csv', csv]] as const) {
        f.assets.storeManagedBuffer({ filename, buffer, direction: 'output', originChannel: 'workspace', taskId })
      }
    })
    await vi.waitFor(() => expect(f.finish).toHaveBeenCalledWith(expect.any(String), 'om_delivery'))
    expect(f.card.mock.calls[0]!.slice(0, 2)).toEqual([binding.chatId, 'om_owner'])
    for (const asset of reply.assets!) expect(f.read).toHaveBeenCalledWith(asset.assetId, asset.filename === 'chart.png' ? FEISHU_IMAGE_MAX_BYTES : FEISHU_FILE_MAX_BYTES)
    expect(f.uploadImage).toHaveBeenCalledExactlyOnceWith(png, 'chart.png', expect.any(AbortSignal))
    expect(f.uploadFile).toHaveBeenCalledExactlyOnceWith(csv, 'report.csv', expect.any(AbortSignal))
    expect(f.sendImage).toHaveBeenCalledExactlyOnceWith(binding.chatId, 'img_uploaded', 'om_delivery', expect.any(AbortSignal))
    expect(f.sendFile).toHaveBeenCalledExactlyOnceWith(binding.chatId, 'file_uploaded', 'om_delivery', expect.any(AbortSignal))
    for (const id of ['om_delivery', 'om_sentFile', 'om_sentImage']) expect(f.store.findMessageByFeishuRemoteId(id, scope)?.id).toBe(reply.id)
    expect(f.patch).not.toHaveBeenCalled(); expect(f.permission.mock.calls).toEqual([[true], [false]])
    const issued = f.next.mock.results.find(item => item.value?.outputs?.length)?.value
    expect(issued).toBeDefined(); expect(f.store.nextFeishu(scope)).toBeUndefined()
    f.next.mockReturnValueOnce(issued); f.channel.wake()
    await vi.waitFor(() => expect(f.finish).toHaveBeenCalledTimes(2))
    expect(f.card.mock.calls[1]![3]).toBe(f.card.mock.calls[0]![3]); expect(f.uploadImage).toHaveBeenCalledOnce(); expect(f.sendFile).toHaveBeenCalledOnce()
    await f.close()
    const reopened = new ManagedWorkerStore(f.db, f.state)
    try { expect(reopened.studio.nextFeishu(scope)).toBeUndefined() } finally { reopened.close() }
  })

  it('never reads sensitive display names or real basenames, oversized or expired files; verification detects changed/missing sources', async () => {
    const f = await fixture(), available = f.file('present.txt', 'before')
    const reply = f.deliver(taskId => {
      const register = (sourcePath: string, filename?: string) => f.assets.registerArtifact({ sourcePath, filename, taskId, originChannel: 'workspace' })
      for (const [i, name] of ['.env', 'tls.pem', 'private.key', 'id_rsa', 'auth.json', 'id_ed25519-backup'].entries()) register(f.file(name, 'secret fixture'), `label-${i}.txt`)
      mkdirSync(join(dirname(available), '.ssh')); register(f.file('.ssh/config', 'sensitive path'), 'config.csv')
      register(f.file('innocent.csv', 'ordinary'), 'service-token.txt')
      const large = f.file('oversize.csv', ''); truncateSync(large, FEISHU_FILE_MAX_BYTES + 1); register(large)
      register(available); register(f.file('gone.txt', 'once'))
      f.assets.storeManagedBuffer({ filename: 'expired.txt', buffer: Buffer.from('past'), taskId, originChannel: 'workspace', direction: 'output' })
    })
    writeFileSync(available, 'after!')
    const gone = join(dirname(available), 'gone.txt'); expect(realpathSync(gone)).toBe(gone); rmSync(gone)
    f.assets.runGc({ now: Date.now() + 365 * 86_400_000 })
    await vi.waitFor(() => expect(f.finish).toHaveBeenCalledWith(expect.any(String), 'om_delivery'))
    expect(f.uploadImage).not.toHaveBeenCalled(); expect(f.uploadFile).not.toHaveBeenCalled(); expect(f.sendFile).not.toHaveBeenCalled()
    expect(f.read.mock.calls.map(([id]) => reply.assets!.find(asset => asset.assetId === id)!.filename).sort()).toEqual(['gone.txt', 'present.txt'])
    const [id, summary] = f.patch.mock.calls[0]!, rendered = JSON.stringify(summary)
    expect(id).toBe('om_delivery'); expect(rendered).toContain('交付完成'); expect(rendered).toContain('在 Web Studio 查看/下载')
    for (const a of reply.assets!) expect(rendered).toContain(`${a.filename}（${a.sizeBytes} B）`)
    for (const reason of ['敏感', '超过', '已变更', '缺失', '已过期']) expect(rendered).toContain(reason)
    expect(rendered).not.toContain(dirname(available)); expect(rendered).not.toContain('secret fixture')
  })

  it.each(['upload', 'send'] as const)('degrades on %s permission denial, annotates the delivery and recovers on success', async step => {
    const f = await fixture(); (step === 'upload' ? f.uploadImage : f.sendImage).mockResolvedValueOnce(denied)
    f.deliver(taskId => { f.assets.storeManagedBuffer({ filename: 'diagram.png', buffer: png, direction: 'output', originChannel: 'workspace', taskId }) })
    await vi.waitFor(() => expect(f.finish).toHaveBeenCalledWith(expect.any(String), 'om_delivery'))
    expect(f.sendImage).toHaveBeenCalledTimes(step === 'upload' ? 0 : 1); expect(f.sendFile).not.toHaveBeenCalled()
    expect(f.permission.mock.calls).toEqual([[true]])
    const rendered = JSON.stringify(f.patch.mock.calls[0]![1])
    for (const term of ['diagram.png', `${png.length} B`, '缺少飞书媒体权限', '在 Web Studio 查看/下载']) expect(rendered).toContain(term)
    expect(rendered).not.toContain('private vendor diagnostic')
    f.hooks.receive(source('om_recovered', 'image', { image_key: 'after' }))
    await vi.waitFor(() => expect(f.permission.mock.calls).toEqual([[true], [false]]))
  })

  it('does not upload without a confirmed root, even on outbox recovery', async () => {
    const f = await fixture(); f.card.mockRejectedValueOnce(new Error('Uncertain card receipt'))
    f.deliver(taskId => { f.assets.storeManagedBuffer({ filename: 'report.txt', buffer: Buffer.from('result'), direction: 'output', originChannel: 'workspace', taskId }) })
    await vi.waitFor(() => expect(f.finish).toHaveBeenCalledWith(expect.any(String), undefined))
    expect(f.read).not.toHaveBeenCalled(); expect(f.uploadFile).not.toHaveBeenCalled(); expect(f.sendFile).not.toHaveBeenCalled()
    expect(f.store.nextFeishu(scope)).toBeUndefined()
  })

  it('leaves an ambiguous send unconfirmed and reports it as a rooted text part when the card cannot be patched', async () => {
    const f = await fixture(); f.sendFile.mockResolvedValueOnce({ ok: false, permissionDenied: false, reason: 'timeout' })
    f.patch.mockRejectedValueOnce(new Error('Cannot patch'))
    f.deliver(taskId => { f.assets.storeManagedBuffer({ filename: 'report.txt', buffer: Buffer.from('result'), direction: 'output', originChannel: 'workspace', taskId }) })
    await vi.waitFor(() => expect(f.finish).toHaveBeenCalledWith(expect.any(String), undefined))
    expect(f.textPart).toHaveBeenCalledExactlyOnceWith(binding.chatId, 'om_delivery', expect.stringContaining('未确认发送'), expect.any(String), expect.any(AbortSignal))
    expect(f.permission).not.toHaveBeenCalled(); expect(f.store.nextFeishu(scope)).toBeUndefined(); expect(f.sendFile).toHaveBeenCalledOnce()
  })
})

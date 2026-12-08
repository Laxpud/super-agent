import { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { classifyFeishuOutboundAsset, FEISHU_FILE_MAX_BYTES, FEISHU_IMAGE_MAX_BYTES, feishuFileType, StudioFeishuSdk } from '../src/studio/feishu-sdk.ts'

interface Request { url?: string; method?: string; data?: unknown; params?: unknown; signal?: { aborted: boolean }; responseType?: string }
interface Response { data: unknown; headers?: Record<string, string> }
const network = vi.hoisted(() => ({ media: vi.fn<(request: Request) => Response>(), auth: vi.fn<(request: Request) => void>(),
  alternateResource: vi.fn<() => Promise<unknown>>() }))

// 默认只替换 HTTP 适配器，验证真正的 SDK 与 Axios 的流包装、上传表单、请求地址和回执解包。
vi.mock('@larksuiteoapi/node-sdk', async importOriginal => {
  const sdk = await importOriginal<typeof import('@larksuiteoapi/node-sdk')>()
  return { ...sdk, Client: class extends sdk.Client {
    constructor(...args: ConstructorParameters<typeof sdk.Client>) {
      super(...args)
      // 仅用于验证不经过当前 SDK 包装器的其他下载返回形态。
      if (network.alternateResource.getMockImplementation()) Object.assign(this.im.v1.messageResource, { get: network.alternateResource })
    }
  }, defaultHttpInstance: {
    create: (options: Parameters<typeof sdk.defaultHttpInstance.create>[0]) => sdk.defaultHttpInstance.create({ ...options,
      adapter: async config => {
        let response: Response
        if (config.url?.endsWith('/tenant_access_token/internal')) {
          network.auth(config)
          response = { data: { code: 0, tenant_access_token: 'mock-token', expire: 7200 } }
        } else response = network.media(config)
        return { ...response, status: 200, statusText: 'OK', headers: response.headers ?? {}, config }
      },
    }),
  } }
})

const sdk = () => new StudioFeishuSdk('cli_0123456789abcdef', 'mock-secret')
const resource = { messageId: 'om_source', fileKey: 'img_v2-one', type: 'image' as const, maxBytes: 5 }
const failed = { ok: false, permissionDenied: false, reason: expect.any(String) }
const denied = { ok: false, permissionDenied: true, reason: expect.any(String) }
const classify = (filename: string, mimeType: string, sizeBytes: number, state = 'available', limit?: number) =>
  classifyFeishuOutboundAsset({ filename, mimeType, sizeBytes, state }, limit)

beforeEach(() => { network.media.mockReset(); network.auth.mockReset(); network.alternateResource.mockReset() })
afterEach(() => { vi.restoreAllMocks() })

describe('Feishu outbound asset policy', () => {
  it.each(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])('sends %s at but not above the image limit', mime => {
    expect(FEISHU_IMAGE_MAX_BYTES).toBe(10 * 1024 * 1024)
    expect(classify('image', mime, FEISHU_IMAGE_MAX_BYTES)).toEqual({ mode: 'image' })
    expect(classify('image', mime, FEISHU_IMAGE_MAX_BYTES + 1)).toEqual({ mode: 'summary_only', reason: 'too_large' })
  })
  it('accepts ordinary files by extension or MIME, bounded by both policy and the platform limit', () => {
    expect(FEISHU_FILE_MAX_BYTES).toBe(10 * 1024 * 1024)
    for (const ext of ['md', 'csv', 'pdf', 'patch', 'diff', 'txt', 'json', 'yaml', 'yml', 'tsv', 'log', 'xlsx', 'docx', 'pptx', 'zip', 'tar.gz']) {
      expect(classify(`report.${ext}`, 'application/octet-stream', FEISHU_FILE_MAX_BYTES)).toEqual({ mode: 'file' })
    }
    expect(classify('report', 'text/csv; charset=utf-8', 32)).toEqual({ mode: 'file' })
    expect(classify('report.PDF', '', FEISHU_FILE_MAX_BYTES + 1)).toEqual({ mode: 'summary_only', reason: 'too_large' })
    expect(classify('report.pdf', '', 16, 'available', 8)).toEqual({ mode: 'summary_only', reason: 'too_large' })
    expect(classify('report.pdf', '', 30 * 1024 * 1024, 'available', 60 * 1024 * 1024)).toEqual({ mode: 'file' })
    expect(classify('report.pdf', '', 30 * 1024 * 1024 + 1, 'available', 60 * 1024 * 1024)).toEqual({ mode: 'summary_only', reason: 'too_large' })
  })
  it('never sends sensitive names even if they claim an ordinary MIME type', () => {
    for (const name of ['.env', '.env.local', 'config.env', 'key.pem', 'key.p12', 'key.pfx', 'cert.KEY', 'id_rsa', 'C:\\keys\\id_ed25519',
      'credentials.json', 'session-secrets.csv', 'service-token.json', 'api_key.txt', '.ssh/config', 'private.key.txt']) {
      expect(classify(name, 'image/png', 1)).toEqual({ mode: 'summary_only', reason: 'sensitive' })
    }
  })
  it('falls back on unavailable, unsupported or invalid assets', () => {
    for (const state of ['source_missing', 'source_changed', 'expired']) expect(classify('report.pdf', '', 1, state)).toEqual({ mode: 'summary_only', reason: 'unavailable' })
    expect(classify('program.bin', 'application/octet-stream', 42)).toEqual({ mode: 'summary_only', reason: 'unsupported' })
    expect(classify('vector.svg', 'image/svg+xml', 42)).toEqual({ mode: 'summary_only', reason: 'unsupported' })
    for (const size of [-1, NaN, Infinity]) expect(classify('report.pdf', '', size).mode).toBe('summary_only')
  })
  it('maps only Feishu-native file types; other files use stream', () => {
    for (const [name, type] of Object.entries({ 'sound.Opus': 'opus', 'movie.mp4': 'mp4', '论文.PDF': 'pdf', 'a.doc': 'doc', 'a.docx': 'doc',
      'a.xls': 'xls', 'a.xlsx': 'xls', 'a.ppt': 'ppt', 'a.pptx': 'ppt', 'x.tar.gz': 'stream', 'x.csv': 'stream', README: 'stream' })) {
      expect(feishuFileType(name)).toBe(type)
    }
  })
})

describe('Feishu message resource download', () => {
  it.each(['image', 'file'] as const)('reads exact bytes and headers through the SDK %s stream wrapper', async type => {
    const bytes = Buffer.from([0, 255, 1, 2, 3])
    network.media.mockReturnValue({ data: Readable.from([bytes.subarray(0, 2), bytes.subarray(2)]), headers: { 'Content-Type': 'image/png' } })
    expect(await sdk().downloadMessageResource({ ...resource, type })).toEqual({ ok: true, data: bytes, contentType: 'image/png' })
    const request = network.media.mock.calls[0]![0]
    expect(request).toMatchObject({ method: 'get', url: expect.stringMatching(/\/messages\/om_source\/resources\/img_v2-one$/u), params: { type },
      responseType: 'stream', proxy: false, maxRedirects: 0 })
    expect(request.signal).toBeInstanceOf(AbortSignal)
    expect(network.auth.mock.calls[0]![0].signal).toBe(request.signal)
  })
  it.each(['Buffer', 'Uint8Array', 'Axios stream'] as const)('also accepts %s download responses and enforces the same limit', async shape => {
    const bytes = Buffer.from([1, 2, 3])
    network.alternateResource.mockImplementation(async () => shape === 'Buffer' ? bytes : shape === 'Uint8Array' ? Uint8Array.from(bytes)
      : { data: Readable.from([bytes]), headers: { 'content-type': 'text/plain' } })
    const client = sdk()
    expect(await client.downloadMessageResource({ ...resource, maxBytes: 3 })).toEqual({ ok: true, data: bytes, ...(shape === 'Axios stream' ? { contentType: 'text/plain' } : {}) })
    expect(await client.downloadMessageResource({ ...resource, maxBytes: 2 })).toMatchObject({ ...failed, tooLarge: true })
  })
  it('does not treat returned API or Axios error envelopes as files', async () => {
    network.alternateResource.mockResolvedValue({ code: 99991672, data: {} })
    const client = sdk()
    expect(await client.downloadMessageResource(resource)).toEqual(denied)
    network.alternateResource.mockResolvedValue({ status: 403, data: Readable.from(['error']) })
    expect(await client.downloadMessageResource(resource)).toEqual(denied)
  })
  it('destroys an oversized open-ended stream before EOF despite an understated Content-Length', async () => {
    let n = 0
    const stream = new Readable({ read() { if (n++ < 2) this.push(Buffer.alloc(3)) } })
    network.media.mockReturnValue({ data: stream, headers: { 'content-length': '1' } })
    expect(await sdk().downloadMessageResource(resource)).toMatchObject({ ...failed, tooLarge: true })
    expect(stream.destroyed).toBe(true)
  })
  it.each(['caller abort', 'deadline'] as const)('releases a stalled download on %s', async mode => {
    const started = Promise.withResolvers<void>(), stop = new AbortController()
    const stream = new Readable({ read() { started.resolve() } })
    network.media.mockReturnValue({ data: stream })
    if (mode === 'deadline') vi.spyOn(AbortSignal, 'timeout').mockReturnValue(stop.signal)
    const result = sdk().downloadMessageResource(resource, mode === 'caller abort' ? stop.signal : undefined)
    await started.promise
    if (mode === 'deadline') expect(AbortSignal.timeout).toHaveBeenCalledWith(30_000)
    stop.abort()
    expect(await result).toEqual(failed)
    expect(stream.destroyed).toBe(true)
    expect(network.media.mock.calls[0]![0].signal?.aborted).toBe(true)
  })
  it('rejects invalid path coordinates, unbounded sizes and pre-cancelled reads without an HTTP request', async () => {
    const client = sdk()
    for (const input of [{ ...resource, maxBytes: Infinity }, { ...resource, maxBytes: -1 }, { ...resource, fileKey: '../other' }, { ...resource, messageId: 'other' }]) {
      expect(await client.downloadMessageResource(input)).toEqual(failed)
    }
    expect(await client.downloadMessageResource(resource, AbortSignal.abort())).toEqual(failed)
    expect(network.media).not.toHaveBeenCalled(); expect(network.auth).not.toHaveBeenCalled()
  })
  it('classifies business codes, HTTP 403 and scope errors, including JSON error streams on HTTP 400', async () => {
    const client = sdk()
    for (const code of [99991672, 99991679, 230027]) {
      network.media.mockReturnValueOnce({ data: { code, msg: 'private diagnostics' } })
      expect(await client.downloadMessageResource(resource)).toEqual(denied)
    }
    const errorBody = new Readable({ read() {} })
    network.media.mockImplementationOnce(() => { throw { response: { status: 403, data: errorBody } } })
    expect(await client.downloadMessageResource(resource)).toEqual(denied)
    expect(errorBody.destroyed).toBe(true)
    for (const scope of ['im:resource', 'im:message:readonly']) {
      const data = Readable.from([Buffer.from(JSON.stringify({ code: 1, msg: `missing ${scope}; private diagnostics` }))])
      network.media.mockImplementationOnce(() => { throw { response: { status: 400, data } } })
      const result = await client.downloadMessageResource(resource)
      expect(result).toEqual(denied); expect(JSON.stringify(result)).not.toContain('private diagnostics')
    }
    network.media.mockImplementationOnce(() => { throw new Error('Broken connection') })
    expect(await client.downloadMessageResource(resource)).toEqual(failed)
  })
})

describe('Feishu media uploads and delivery', () => {
  it.each(['image', 'file'] as const)('uploads %s bytes in the SDK multipart form and unwraps its key', async type => {
    const client = sdk(), key = `${type}_v3-example`, bytes = Buffer.from('actual-file-bytes')
    network.media.mockReturnValue({ data: { code: 0, data: { [`${type}_key`]: key } } })
    const result = type === 'image' ? await client.uploadImage(bytes, 'figure.png') : await client.uploadFile(bytes, 'report.xlsx')
    expect(result).toEqual({ ok: true, [`${type}Key`]: key })
    const request = network.media.mock.calls[0]![0]
    expect(request).toMatchObject({ method: 'post', url: expect.stringMatching(new RegExp(`/im/v1/${type}s$`)), proxy: false, maxRedirects: 0 })
    const form = request.data
    if (!form || typeof form !== 'object' || !('getBuffer' in form) || typeof form.getBuffer !== 'function') throw new Error('Expected multipart form')
    const multipart: Buffer = form.getBuffer()
    expect(multipart).toBeInstanceOf(Buffer)
    expect(multipart.includes(bytes)).toBe(true)
    expect(multipart.toString()).toContain(`name="${type}_type"\r\n\r\n${type === 'image' ? 'message' : 'xls'}\r\n`)
    expect(multipart.toString()).toContain(`name="${type}"`)
    if (type === 'file') expect(multipart.toString()).toContain('name="file_name"\r\n\r\nreport.xlsx\r\n')
  })
  it.each(['image', 'file'] as const)('classifies %s upload permissions without accepting a missing key or a failed envelope', async type => {
    const client = sdk(), data = Buffer.from('payload')
    const upload = () => type === 'image' ? client.uploadImage(data, 'a.png') : client.uploadFile(data, 'a.pdf')
    network.media.mockReturnValueOnce({ data: { code: 1, msg: 'missing im:resource:upload', data: { [`${type}_key`]: 'invalid_success' } } })
    expect(await upload()).toEqual(denied)
    network.media.mockImplementationOnce(() => { throw { response: { status: 403 } } })
    expect(await upload()).toEqual(denied)
    network.media.mockReturnValueOnce({ data: { code: 0, data: {} } })
    expect(await upload()).toEqual(failed)
  })
  it.each(['image', 'file'] as const)('sends %s only to the requested chat or parent and validates each receipt', async type => {
    const client = sdk(), chat = 'oc_private', key = `${type}_v3-example`
    const send = (parent?: string) => type === 'image' ? client.sendImage(chat, key, parent) : client.sendFile(chat, key, parent)
    for (const parent of [undefined, 'om_parent']) {
      network.media.mockReturnValueOnce({ data: { code: 0, data: { chat_id: chat, message_id: 'om_sent' } } })
      expect(await send(parent)).toEqual({ ok: true, messageId: 'om_sent' })
      const [request] = network.media.mock.lastCall!
      expect(request.url).toBe(`https://open.feishu.cn/open-apis/im/v1/messages${parent ? '/om_parent/reply' : ''}`)
      if (!parent) expect(request.params).toMatchObject({ receive_id_type: 'chat_id' })
      expect(JSON.parse(String(request.data))).toEqual({ msg_type: type, content: JSON.stringify({ [`${type}_key`]: key }),
        ...(parent ? { reply_in_thread: true } : { receive_id: chat }) })
      for (const receipt of [{ chat_id: 'oc_other', message_id: 'om_sent' }, { chat_id: chat, message_id: 'not-a-message-id' }, { chat_id: chat }]) {
        network.media.mockReturnValueOnce({ data: { code: 0, data: receipt } })
        expect(await send(parent)).toEqual(failed)
      }
      network.media.mockImplementationOnce(() => { throw { response: { data: { code: 230027 } } } })
      expect(await send(parent)).toEqual(denied)
    }
    expect(network.media).toHaveBeenCalledTimes(10)
  })
})

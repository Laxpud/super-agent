/** Authenticated, owner-only JSON and live event endpoints for the Studio Client. It never accepts Feishu callbacks over HTTP. */
import type { Context } from '@deepseek-ai/cordis'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-device-hub'
import { closeSync, createReadStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { studioAssetSummary, type StudioAssetManager } from './assets.ts'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { STUDIO_API, STUDIO_EVENTS, STUDIO_HEADER, STUDIO_HEALTH, STUDIO_TASK_STATUSES, STUDIO_TEXT_LIMIT, type StudioEvent, type StudioHealthStatus, type StudioInput, type StudioOp, type StudioResult } from './protocol.ts'
import { StudioError } from './pending.ts'
import { configurationChange, feishuCheck } from './settings-schema.ts'
import { StudioStoreError } from './store.ts'
import { PROJECT_NAME_LIMIT } from '../managed-worker/project-store.ts'
import { WorkspacePathError } from '../managed-worker/workspace.ts'

// IDs are opaque but bounded; text is kept verbatim so native owner evidence can check exact excerpts.
const id = z.string().min(1).max(256).refine(value => value.isWellFormed() && !/[\s\0]/u.test(value))
const validText = (max: number) => z.string().max(max).refine(value => value.isWellFormed() && !value.includes('\0'))
const text = (max: number) => validText(max).refine(value => !!value.trim())
const coord = z.int().nonnegative()
const model = z.strictObject({ provider: id, model: id, reasoningEffort: id.exactOptional() })
const projectCoordinate = { projectId: id, expectedEpoch: coord.positive() }
const projectFields = { name: text(PROJECT_NAME_LIMIT), objective: text(2_000), workspacePath: text(4_096) }
const preferenceScope = { projectId: id.exactOptional() }
const preference = { ...preferenceScope, key: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/u) }
const version = { expectedVersion: coord.positive() }
const feishuMessage = z.strictObject({ messageId: z.string().max(256).regex(/^om_[a-zA-Z0-9_-]+$/u) })
const updateId = z.string().regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u)
const updateRequest = { requestId: id, expectedCurrentFingerprint: z.string().regex(/^[a-f0-9]{64}$/u) }
const schemas = {
  selfUpdateStatus: z.strictObject({ updateId: updateId.exactOptional() }),
  prepareSelfUpdate: z.strictObject({ ...updateRequest, projectId: id.exactOptional(), expectedEpoch: coord.positive().exactOptional() })
    .refine(input => (input.projectId === undefined) === (input.expectedEpoch === undefined)),
  rollbackSelfUpdate: z.strictObject({ ...updateRequest, updateId }),
  state: z.strictObject({}),
  models: z.strictObject({}),
  configuration: z.strictObject({}),
  saveConfiguration: configurationChange,
  feishuCheck,
  settings: z.strictObject({ revision: coord, scope: z.string().regex(/^[a-f0-9]{64}$/u).exactOptional(), assistant: model.nullable(), leader: model.nullable() }),
  uiPreferences: z.strictObject({ showTopicRepliesInMain: z.boolean().exactOptional() }),
  timeline: z.strictObject({ conversationId: id, topicId: id.exactOptional(), threadRootId: id.exactOptional(), includeTopics: z.boolean().exactOptional(),
    before: coord.positive().exactOptional() }).refine(input => input.topicId === undefined || input.threadRootId === undefined),
  topics: z.strictObject({ conversationId: id, before: coord.positive().exactOptional() }),
  message: z.strictObject({ conversationId: id, id }),
  send: z.strictObject({ conversationId: id, requestId: id, text: validText(STUDIO_TEXT_LIMIT), assetIds: z.array(z.uuid()).max(32).exactOptional(), replyTo: id.exactOptional(), quoteId: id.exactOptional() })
    .refine(value => !!value.text.trim() || !!value.assetIds?.length),
  messageStatus: z.strictObject({ conversationId: id, id }),
  feishuMessageStatus: feishuMessage,
  resubmitFeishuMessage: feishuMessage,
  createProject: z.strictObject({ ...projectFields, workspacePath: projectFields.workspacePath.exactOptional() }),
  updateProject: z.strictObject({ ...projectCoordinate, name: projectFields.name.exactOptional(), objective: projectFields.objective.exactOptional(),
    workspacePath: projectFields.workspacePath.nullable().exactOptional() }),
  replaceProjectLeader: z.strictObject(projectCoordinate),
  archiveProject: z.strictObject(projectCoordinate),
  reopenProject: z.strictObject(projectCoordinate),
  projectArchive: z.strictObject({ projectId: id }),
  updateProjectArchive: z.strictObject({ projectId: id, decisions: validText(8_000).exactOptional(), progress: validText(8_000).exactOptional(), openIssues: validText(8_000).exactOptional() }),
  preferences: z.strictObject(preferenceScope),
  savePreference: z.strictObject({ ...preference, text: text(4_000) }),
  updatePreference: z.strictObject({ ...preference, ...version, text: text(4_000) }),
  forgetPreference: z.strictObject({ ...preference, ...version }),
  tasks: z.strictObject({ conversationId: id.exactOptional(), scope: z.enum(['all', 'active', 'terminal']).exactOptional(),
    status: z.enum(STUDIO_TASK_STATUSES).exactOptional(), before: coord.positive().exactOptional() }),
  consultations: z.strictObject({ conversationId: id, taskId: id.exactOptional(), before: coord.positive().exactOptional() }),
  task: z.strictObject({ taskId: id }),
  stopTask: z.strictObject({ taskId: id }),
  pending: z.strictObject({ before: coord.positive().exactOptional() }),
  answer: z.strictObject({ id, value: text(4_000) }),
  records: z.strictObject({ query: z.string().max(256).exactOptional(), before: coord.positive().exactOptional() }),
  record: z.strictObject({ sessionId: id, from: coord.exactOptional() }),
} satisfies { [K in StudioOp]: z.ZodType<StudioInput<K>> }
const envelope = z.strictObject({ op: z.string(), input: z.unknown() })
export type StudioHttpOperations = { [K in StudioOp]: (input: StudioInput<K>, signal: AbortSignal) => StudioResult<K> | Promise<StudioResult<K>> }

async function bytes(request: IncomingMessage, max: number, upload = false): Promise<Buffer> {
  const tooLarge = () => upload ? new StudioError('STUDIO_ASSET_TOO_LARGE', 'Asset exceeds the configured single-file size limit.', 413)
    : new StudioError('REQUEST_TOO_LARGE', 'Studio request is too large.', 413)
  if (Number(request.headers['content-length']) > max) throw tooLarge()
  let bytes = 0
  const parts: Buffer[] = []
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
    bytes += part.length
    if (bytes > max) throw tooLarge()
    parts.push(part)
  }
  return Buffer.concat(parts, bytes)
}

async function body(request: IncomingMessage, allowEmpty = false): Promise<unknown> {
  // 完整设置请求可包含最多 64 个 Worker 模型路由。
  const data = await bytes(request, 512 * 1024)
  if (allowEmpty && !data.length) return {}
  try { return JSON.parse(data.toString('utf8')) as unknown }
  catch { throw new StudioError('INVALID_JSON', 'Expected a Studio JSON request.') }
}

function send(response: ServerResponse, status: number, value: unknown, allow?: string): void {
  if (response.destroyed) return
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
    ...(allow ? { allow } : {}) })
  response.end(JSON.stringify(value))
}

function dispatch<K extends StudioOp>(op: K, input: unknown, operations: StudioHttpOperations, signal: AbortSignal) {
  const data = (schemas[op] as z.ZodType<StudioInput<K>>).parse(input)
  return operations[op](data, signal)
}

const readOnly = new Set<StudioOp>(['state', 'models', 'configuration', 'timeline', 'topics', 'message', 'messageStatus', 'feishuMessageStatus',
  'projectArchive', 'preferences', 'tasks', 'task', 'consultations', 'pending', 'records', 'record', 'selfUpdateStatus'])
const assetRoute = /^\/agent-studio\/api\/assets\/(upload|reference|storage|gc|([a-f0-9-]{36})\/(content|pin))$/u
const reference = z.strictObject({ path: text(4096), conversationId: id.exactOptional() })
const pin = z.strictObject({ pinned: z.boolean().exactOptional() })
const scope = (conversationId?: string) => conversationId === undefined ? {} : { conversationId, projectId: conversationId === 'assistant' ? null : conversationId }

async function assetRequest(route: RegExpExecArray, req: IncomingMessage, res: ServerResponse, assets: StudioAssetManager, check: () => void, signal: AbortSignal) {
  const operation = route[3] ?? route[1], assetId = route[2]!
  if (operation === 'storage') { send(res, 200, assets.storageStats()); return }
  if (operation === 'gc') { send(res, 200, { ...assets.runGc(), stats: assets.storageStats() }); return }
  if (operation === 'upload') {
    const query = new URLSearchParams((req.url ?? '').split('?')[1])
    const filename = text(255).parse(query.get('filename')), conversationId = id.optional().parse(query.get('conversationId') ?? undefined)
    const data = await bytes(req, assets.maxFileBytes, true)
    check()
    const asset = assets.storeManagedBuffer({ buffer: data, filename, mimeType: req.headers['content-type'], direction: 'input', originChannel: 'web', ...scope(conversationId) })
    if (asset.state !== 'available') throw new StudioError('STUDIO_ASSET_QUOTA', 'Insufficient managed storage quota for this upload.', 413)
    send(res, 200, studioAssetSummary(asset)); return
  }
  if (operation === 'reference') {
    const input = reference.parse(await body(req))
    check()
    send(res, 200, studioAssetSummary(assets.registerReference({ sourcePath: input.path, direction: 'input', originChannel: 'web', ...scope(input.conversationId) }))); return
  }
  if (operation === 'pin') {
    const { pinned } = pin.parse(await body(req, true))
    check()
    send(res, 200, studioAssetSummary(assets.setPinned(assetId, pinned ?? !assets.get(assetId).pinned))); return
  }
  const { record, fd, contentDisposition } = assets.openContent(assetId, { descriptor: true })
  let owned = true
  try {
    res.writeHead(200, { 'content-type': record.mimeType, 'content-length': record.sizeBytes, 'content-disposition': contentDisposition,
      'x-content-type-options': 'nosniff', 'cache-control': 'no-store', 'content-security-policy': "sandbox; default-src 'none'" })
    if (!record.sizeBytes) { res.end(); return }
    const stream = createReadStream('', { fd, autoClose: true, start: 0, end: record.sizeBytes - 1 })
    owned = false
    await pipeline(stream, res, { signal })
  } finally { if (owned) closeSync(fd) }
}

interface StudioHttpRuntime {
  assets?: StudioAssetManager
  health(): StudioHealthStatus
  subscribe?(send: (event: StudioEvent) => void): () => void
  stopping?: AbortSignal
  beginWrite(): () => void
}

export function registerStudioHttp(ctx: Context, ready: () => boolean, operations: StudioHttpOperations,
  runtime?: StudioHttpRuntime): () => void {
  // WebServer 已验证凭据。每个浏览器登录有自己的 Peer；/connect 的 API Peer 虽也是 owner，却没有浏览器设备绑定。
  type RequestPeer = Parameters<WebRoute['handler']>[2]
  const admit = (request: IncomingMessage, response: ServerResponse, peer: RequestPeer): peer is NonNullable<RequestPeer> => {
    if (!peer || peer.signal.aborted) { send(response, 401, { error: 'Sign in to the local DSH Web host.' }); return false }
    const origin = request.headers.origin
    const expected = `${request.socket && 'encrypted' in request.socket && request.socket.encrypted ? 'https' : 'http'}://${request.headers.host}`
    if (peer.principal.kind !== 'owner' || !ctx.deviceHub.lookup(peer) || request.headers[STUDIO_HEADER] !== '1'
      || request.headers['sec-fetch-site'] === 'cross-site' || (origin !== undefined && origin !== expected)) {
      send(response, 403, { error: 'A same-origin Studio browser request is required.' }); return false
    }
    return true
  }
  const clients = new Set<ServerResponse>()
  const close = () => { for (const client of clients) client.end(); clients.clear() }
  runtime?.stopping?.addEventListener('abort', close, { once: true })
  // 单一订阅与心跳服务所有浏览器；慢客户端直接断流，避免积压事件，重连后仍以快照为准。
  const broadcast = (frame: string) => {
    for (const client of clients) {
      if (!ready() || client.destroyed || !client.write(frame)) { clients.delete(client); client.destroy() }
    }
  }
  const unsubscribe = runtime?.subscribe?.(event => broadcast(`data: ${JSON.stringify(event)}\n\n`))
  const heartbeat = runtime?.subscribe && setInterval(() => broadcast(': keepalive\n\n'), 15_000)
  heartbeat?.unref()
  const unregister = ctx.webServer.register({ path: '/agent-studio', kind: 'prefix', auth: 'required', async handler(request, response, peer) {
    const path = (request.url ?? STUDIO_API).split('?', 1)[0]
    const asset = assetRoute.exec(path ?? '')
    if (!asset && path !== STUDIO_API && path !== STUDIO_HEALTH && path !== STUDIO_EVENTS) { send(response, 404, { error: 'Studio endpoint not found.' }); return }
    if (!admit(request, response, peer)) return
    if (path === STUDIO_EVENTS) {
      if (request.method !== 'GET') { send(response, 405, { error: 'Expected GET.' }, 'GET'); return }
      if (!ready() || !unsubscribe || runtime?.stopping?.aborted || clients.size >= 32) { send(response, 503, { error: 'Studio event stream unavailable.' }); return }
      clients.add(response)
      const revoke = () => response.destroy()
      peer.signal.addEventListener('abort', revoke, { once: true })
      response.once('close', () => { clients.delete(response); peer.signal.removeEventListener('abort', revoke) })
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
      response.write(': connected\n\n')
      return
    }
    if (path === STUDIO_HEALTH && runtime) {
      if (request.method !== 'GET') { send(response, 405, { error: 'Expected GET.' }, 'GET'); return }
      send(response, 200, runtime.health())
      return
    }
    const expected = asset && (asset[1] === 'storage' || asset[3] === 'content') ? 'GET' : 'POST'
    if (request.method !== expected) { send(response, 405, { error: `Expected ${expected}.` }, expected); return }
    if (!ready()) { send(response, 503, { error: 'Agent Studio is not available.' }); return }
    const abort = new AbortController()
    const closed = () => abort.abort()
    const revoke = () => { abort.abort(); response.destroy() }
    peer.signal.addEventListener('abort', revoke, { once: true })
    response.on('close', closed)
    try {
      if (asset) {
        if (!runtime?.assets) throw new StudioError('STUDIO_ASSET_UNAVAILABLE', 'Studio asset storage unavailable.', 503)
        const signal = runtime.stopping ? AbortSignal.any([abort.signal, runtime.stopping]) : abort.signal
        const check = () => { signal.throwIfAborted(); if (!ready()) throw new StudioError('STUDIO_UNAVAILABLE', 'Studio is unavailable.', 503) }
        check()
        const end = asset[1] === 'storage' ? undefined : runtime.beginWrite()
        try { await assetRequest(asset, request, response, runtime.assets, check, signal) } finally { end?.() }
        return
      }
      const { op, input } = envelope.parse(await body(request))
      abort.signal.throwIfAborted()
      if (!ready()) throw new StudioError('STUDIO_UNAVAILABLE', 'Agent Studio is not available.', 503)
      if (!Object.hasOwn(schemas, op)) throw new StudioError('UNKNOWN_OPERATION', 'Studio operation not found.', 404)
      const operation = op as StudioOp
      const end = !readOnly.has(operation) ? runtime?.beginWrite() : undefined
      try { send(response, 200, await dispatch(operation, input, operations, abort.signal)) }
      finally { end?.() }
    } catch (error) {
      if (abort.signal.aborted || response.headersSent) return
      if (error instanceof StudioError) send(response, error.status, { error: error.message, code: error.code })
      else if (error instanceof WorkspacePathError) send(response, 400, { error: error.message, code: error.code })
      else if (error instanceof StudioStoreError) {
        const status = error.code === 'REPLY_PARENT_NOT_FOUND' || error.code === 'QUOTE_NOT_FOUND' ? 404 : 409
        send(response, status, { error: error.message, code: error.code })
      }
      else if (error instanceof z.ZodError) send(response, 400, { error: 'The Studio request contains invalid fields.', code: 'INVALID_INPUT' })
      else {
        // Native/SQLite errors may include paths, adapter diagnostics or message text. Do not expose them across HTTP.
        ctx.logger.warn('Agent Studio could not finish an API operation')
        send(response, 500, { error: 'The Studio operation could not be confirmed.', code: 'OPERATION_UNCONFIRMED' })
      }
    } finally { response.off('close', closed); peer.signal.removeEventListener('abort', revoke) }
  } })
  return () => { clearInterval(heartbeat); unsubscribe?.(); runtime?.stopping?.removeEventListener('abort', close); close(); unregister() }
}

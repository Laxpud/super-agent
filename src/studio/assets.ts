import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync,
  renameSync, unlinkSync, writeFileSync, writeSync, type Stats } from 'node:fs'
import { basename, dirname, isAbsolute, join, parse, win32 } from 'node:path'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { protectedHostRoots, resolveWorkspaceTarget, worktreeProtectedRoots, type WorktreeScope, WorkspacePathError } from '../managed-worker/workspace.ts'
import { StudioError } from './pending.ts'
import { ASSISTANT_CONVERSATION, STUDIO_ACTIVE_TASK_STATUSES, type StudioAssetSummary, type StudioAssetStorageStats, type StudioAssetGcResult } from './protocol.ts'
import { DEFAULT_ASSET_POLICY, type StudioAssetPolicy } from './settings-protocol.ts'
export type { StudioAssetPolicy, StudioAssetStorageStats, StudioAssetGcResult }

export const { quotaMb: DEFAULT_ASSET_QUOTA_MB, maxFileMb: DEFAULT_ASSET_MAX_FILE_MB, retentionDays: DEFAULT_ASSET_RETENTION_DAYS } = DEFAULT_ASSET_POLICY
export const ASSET_STORAGE_MODES = ['reference', 'managed'] as const
export const ASSET_DIRECTIONS = ['input', 'output'] as const
export const ASSET_ORIGINS = ['web', 'feishu', 'workspace', 'worktree'] as const
export const ASSET_STATES = ['available', 'source_changed', 'source_missing', 'expired'] as const
const MB = 1024 * 1024, DAY = 86_400_000
export interface StudioAssetRecord {
  assetId: string; direction: typeof ASSET_DIRECTIONS[number]; storageMode: typeof ASSET_STORAGE_MODES[number]
  originChannel: typeof ASSET_ORIGINS[number]; conversationId: string | null; projectId: string | null
  taskId: string | null; messageId: string | null; filename: string; mimeType: string; sizeBytes: number; sha256: string
  sourcePath: string | null; managedBlob: string | null; pinned: boolean; state: typeof ASSET_STATES[number]; label: string | null
  /** 时间戳均为 Unix 毫秒；源文件 mtime 保留文件系统提供的小数精度。 */
  createdAt: number; lastAccessedAt: number; expiresAt: number | null; sourceMtimeMs: number | null
}
export function studioAssetSummary(asset: StudioAssetRecord): StudioAssetSummary {
  const { assetId, direction, storageMode, originChannel, filename, mimeType, sizeBytes, sourcePath, label, pinned, state } = asset
  return { assetId, direction, storageMode, originChannel, filename, mimeType, sizeBytes, sourcePath, label, pinned, state,
    safeInline: isPreviewableMime(mimeType) }
}
export interface StudioAssetContent { record: StudioAssetRecord; filePath: string; safeInline: boolean; contentDisposition: string }
interface Registration {
  direction: StudioAssetRecord['direction']; originChannel: StudioAssetRecord['originChannel']; mimeType?: string
  conversationId?: string | null; projectId?: string | null; taskId?: string | null; messageId?: string | null
  label?: string | null; pinned?: boolean
}
export interface RegisterReferenceInput extends Registration { sourcePath: string; filename?: string }
export interface StoreManagedFileInput extends Registration { sourcePath: string; filename?: string }
export interface StoreManagedBufferInput extends Registration { buffer: Uint8Array; filename: string }
export interface RegisterArtifactInput extends Omit<StoreManagedFileInput, 'direction'> { snapshot?: boolean; forceManaged?: boolean }
export interface StudioAssetListOptions {
  taskId?: string; messageId?: string; conversationId?: string; projectId?: string; direction?: StudioAssetRecord['direction']; limit?: number
}
export interface StudioAssetGcOptions { now?: number; activeTaskIds?: ReadonlySet<string>; forceExpiredOnly?: boolean }
export interface StudioAssetManagerOptions { db: DatabaseSync; stateDir: string; protectedRoots: () => readonly string[]; policy: () => StudioAssetPolicy }

const MIME: Readonly<Record<string, string>> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', svg: 'image/svg+xml', svgz: 'image/svg+xml',
  htm: 'text/html', html: 'text/html', xhtml: 'application/xhtml+xml', txt: 'text/plain', log: 'text/plain', patch: 'text/plain', diff: 'text/plain',
  md: 'text/markdown', markdown: 'text/markdown', csv: 'text/csv', json: 'application/json', pdf: 'application/pdf', zip: 'application/zip',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
}
const PREVIEW = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'text/plain', 'text/markdown', 'text/csv', 'application/json'])
const ACTIVE = new Set(['text/html', 'image/svg+xml', 'application/xhtml+xml'])
const plainMime = (value: string) => value.split(';', 1)[0]!.trim().toLowerCase()
export function isPreviewableMime(mime: string): boolean { return PREVIEW.has(plainMime(mime)) }
/** 扩展名和声明类型任一提示 HTML/SVG 时保留主动内容类型，不能用伪造的安全 MIME 请求内联。 */
export function detectAssetMime(filename: string, providedMime?: string): string {
  const ext = parse(win32.basename(filename)).ext.slice(1).toLowerCase()
  const known = Object.hasOwn(MIME, ext) ? MIME[ext] : undefined
  const provided = plainMime(providedMime ?? '')
  if (known && ACTIVE.has(known)) return known
  if (ACTIVE.has(provided)) return provided
  if ((ext === 'patch' || ext === 'diff') && provided === 'text/x-diff') return provided
  if (known) return known
  return /^[a-z0-9][a-z0-9.+_-]*\/[a-z0-9][a-z0-9.+_-]*$/u.test(provided) ? provided : 'application/octet-stream'
}
export function isSensitiveAssetFilename(filename: string): boolean {
  const name = win32.basename(filename).trim().toLowerCase()
  return /(?:^|\.)env(?:\.|$)|\.(?:pem|key|p12|pfx|ppk|jks|kdbx)(?:\.|$)|^id_(?:rsa|ed25519|ecdsa|dsa)(?:[._-]|$)/u.test(name)
    || /(?:^|[._-])(?:credentials?|secrets?|service[._-]account)(?:[._-]|$)/u.test(name)
    || /^(?:\.netrc|\.npmrc|\.pypirc|\.pgpass|\.git-credentials|auth\.json|token\.json)$/u.test(name)
}

/** 保存点可嵌入宿主迁移或消息绑定事务，内部失败不提交外围修改。 */
function atomic<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('SAVEPOINT studio_assets')
  try { const result = fn(); db.exec('RELEASE studio_assets'); return result }
  catch (error) { db.exec('ROLLBACK TO studio_assets; RELEASE studio_assets'); throw error }
}
export function initStudioAssetSchema(db: DatabaseSync): void {
  atomic(db, () => {
    db.exec('CREATE TABLE IF NOT EXISTS studio_schema_extension (name TEXT PRIMARY KEY) STRICT')
    if (db.prepare("SELECT 1 FROM studio_schema_extension WHERE name = 'stage-b-1'").get()) return
    db.exec(`CREATE TABLE IF NOT EXISTS studio_asset (
      asset_id TEXT PRIMARY KEY, direction TEXT NOT NULL CHECK(direction IN ('input','output')),
      storage_mode TEXT NOT NULL CHECK(storage_mode IN ('reference','managed')),
      origin_channel TEXT NOT NULL CHECK(origin_channel IN ('web','feishu','workspace','worktree')),
      conversation_id TEXT, project_id TEXT, task_id TEXT, message_id TEXT, filename TEXT NOT NULL, mime_type TEXT NOT NULL,
      size_bytes INTEGER NOT NULL CHECK(size_bytes >= 0), sha256 TEXT NOT NULL, source_path TEXT, managed_blob TEXT,
      pinned INTEGER NOT NULL DEFAULT 0 CHECK(pinned IN (0,1)), state TEXT NOT NULL DEFAULT 'available'
        CHECK(state IN ('available','source_changed','source_missing','expired')), label TEXT,
      created_at INTEGER NOT NULL, last_accessed_at INTEGER NOT NULL, expires_at INTEGER, source_mtime_ms REAL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_studio_asset_task ON studio_asset(task_id, direction);
    CREATE INDEX IF NOT EXISTS idx_studio_asset_message ON studio_asset(message_id);
    CREATE INDEX IF NOT EXISTS idx_studio_asset_conversation ON studio_asset(conversation_id, project_id);
    CREATE INDEX IF NOT EXISTS idx_studio_asset_blob ON studio_asset(managed_blob);
    CREATE INDEX IF NOT EXISTS idx_studio_asset_gc ON studio_asset(storage_mode, state, pinned, last_accessed_at);
    INSERT INTO studio_schema_extension VALUES ('stage-b-1');`)
  })
}

type Row = Record<string, SQLOutputValue>
const text = (v: SQLOutputValue | undefined) => typeof v === 'string' ? v : null
const num = (v: SQLOutputValue | undefined) => typeof v === 'number' ? v : null
function record(row: Row): StudioAssetRecord {
  return { assetId: String(row.asset_id), direction: row.direction as StudioAssetRecord['direction'],
    storageMode: row.storage_mode as StudioAssetRecord['storageMode'], originChannel: row.origin_channel as StudioAssetRecord['originChannel'],
    conversationId: text(row.conversation_id), projectId: text(row.project_id), taskId: text(row.task_id), messageId: text(row.message_id),
    filename: String(row.filename), mimeType: String(row.mime_type), sizeBytes: Number(row.size_bytes), sha256: String(row.sha256),
    sourcePath: text(row.source_path), managedBlob: text(row.managed_blob), pinned: row.pinned === 1, state: row.state as StudioAssetRecord['state'],
    label: text(row.label), createdAt: Number(row.created_at), lastAccessedAt: Number(row.last_accessed_at), expiresAt: num(row.expires_at),
    sourceMtimeMs: num(row.source_mtime_ms) }
}
const invalid = (msg: string) => new StudioError('STUDIO_ASSET_INVALID', msg)
const changed = () => new StudioError('STUDIO_ASSET_CHANGED', 'The file changed during asset verification.', 409)
const tooLarge = () => new StudioError('STUDIO_ASSET_TOO_LARGE', 'Asset exceeds the configured single-file size limit.', 413)
const ioFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
const sameInode = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino
const blobKey = (sha: string) => `blobs/${sha.slice(0, 2)}/${sha}`
function filenameOf(value: string): string {
  const name = win32.basename(value).trim()
  if (!name || name === '.' || name === '..' || !name.isWellFormed() || /[\x00-\x1f\x7f]/u.test(name)) throw invalid('Invalid asset filename.')
  return name
}
interface Opened { path: string; fd: number; stat: Stats }
/** 使用同一文件描述符分块读取，引用大文件时也不整文件分配内存；复制分支把同一批已哈希字节写入暂存文件。 */
function fingerprint(file: Opened, copyFd?: number): string {
  const hash = createHash('sha256'), bytes = Buffer.allocUnsafe(64 * 1024)
  for (let pos = 0; pos < file.stat.size;) {
    const n = readSync(file.fd, bytes, 0, Math.min(bytes.length, file.stat.size - pos), pos)
    if (!n) throw changed()
    hash.update(bytes.subarray(0, n))
    if (copyFd !== undefined) for (let done = 0; done < n;) done += writeSync(copyFd, bytes, done, n - done)
    pos += n
  }
  // 部分虚拟文件报告 size=0 却仍能读到内容，不能把它们登记为空文件后让 HTTP 流式读取。
  if (readSync(file.fd, bytes, 0, 1, file.stat.size) !== 0) throw changed()
  const after = fstatSync(file.fd)
  if (after.size !== file.stat.size || after.mtimeMs !== file.stat.mtimeMs || after.ctimeMs !== file.stat.ctimeMs
    || realpathSync.native(file.path) !== file.path || !sameInode(lstatSync(file.path), after)) throw changed()
  return hash.digest('hex')
}
function withFile<T>(path: string, fn: (file: Opened) => T, retained?: { fd?: number }): T {
  const entry = lstatSync(path)
  if (!entry.isFile()) throw invalid('Asset requires a regular file.')
  let fd: number
  try { fd = openSync(path, ioFlags) }
  catch (error) {
    if (['EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw invalid('Asset file is not readable.')
    throw error
  }
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || !sameInode(entry, stat) || realpathSync.native(path) !== path || !sameInode(lstatSync(path), stat)) throw changed()
    return fn({ path, fd, stat })
  } finally { if (retained?.fd !== fd) closeSync(fd) }
}
interface StoredFile { filename: string; size: number; sha: string; source?: Opened; managed: boolean; independent?: boolean }
interface Candidate { id: string; blob: string; size: number; protected: boolean; expiry: number | null; ended: number | null; created: number }

/** 宿主同步资产账本；调用方鉴权并提供可信的会话/项目坐标。本类不启动后台任务，也不持有 SQLite 连接的关闭权。 */
export class StudioAssetManager {
  private readonly db: DatabaseSync
  private readonly root: string
  constructor(private readonly options: StudioAssetManagerOptions) {
    this.db = options.db
    mkdirSync(options.stateDir, { recursive: true, mode: 0o700 })
    this.root = join(realpathSync.native(options.stateDir), 'assets')
    this.directory(this.root, true); this.directory(join(this.root, 'blobs'), true); this.directory(join(this.root, 'tmp'), true)
    initStudioAssetSchema(this.db)
  }

  get maxFileBytes(): number { return this.policy().max }

  private policy() {
    const { quotaMb, maxFileMb, retentionDays } = this.options.policy()
    const [quota, max, retention] = [quotaMb * MB, maxFileMb * MB, retentionDays * DAY].map(Math.floor) as [number, number, number]
    if (![quota, max, retention].every(v => Number.isSafeInteger(v) && v >= 0)) throw invalid('Invalid asset storage policy.')
    return { quota, max, retention }
  }

  /** 只使用 stateDir 中的真实目录，防止分片或 tmp 被替换成指向工作区的链接后误写/误删。 */
  private directory(path: string, create = false): string {
    if (create && !lstatSync(path, { throwIfNoEntry: false })) mkdirSync(path, { mode: 0o700 })
    if (!lstatSync(path).isDirectory() || realpathSync.native(path) !== path) throw invalid('Unsafe asset storage directory.')
    return path
  }
  private blobPath(sha: string, key: string, create = false): string {
    if (!/^[a-f0-9]{64}$/u.test(sha) || key !== blobKey(sha)) throw invalid('Invalid managed blob key.')
    const base = this.directory(join(this.root, 'blobs'))
    return join(this.directory(join(base, sha.slice(0, 2)), create), sha)
  }
  private source<T>(input: string, fn: (file: Opened) => T, retained?: { fd?: number }, scope?: WorktreeScope): T {
    if (!isAbsolute(input)) throw invalid('Asset requires an absolute source path.')
    const roots = protectedHostRoots(this.options.stateDir, [dirname(this.root), ...this.options.protectedRoots(),
      ...(process.platform === 'linux' ? ['/proc', '/sys'] : [])])
    let path: string
    try { path = resolveWorkspaceTarget(scope?.effectiveWorkspacePath ?? parse(input).root, input, { mode: 'read', protectedRoots: scope ? worktreeProtectedRoots(roots, scope) : roots }) }
    catch (error) {
      if (error instanceof WorkspacePathError && error.code === 'STUDIO_OUTSIDE_WORKSPACE') {
        throw new StudioError('STUDIO_ASSET_PROTECTED', 'Asset path is in a protected or disallowed location.', 403)
      }
      throw invalid('Asset requires an existing readable regular file.')
    }
    return withFile(path, file => {
      // 未知硬链接不能用来绕过凭据目录保护。只接受原文件和已登记 CAS 目录项这一对已知链接。
      if (file.stat.nlink !== 1 && !(file.stat.nlink === 2 && this.db.prepare(`SELECT DISTINCT sha256 FROM studio_asset
        WHERE source_path = ? AND storage_mode = 'managed'`).all(path).some(row => {
        const sha = String(row.sha256)
        try {
          const blob = lstatSync(this.blobPath(sha, blobKey(sha)), { throwIfNoEntry: false })
          return blob?.isFile() && sameInode(blob, file.stat)
        } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; return false }
      }))) throw new StudioError('STUDIO_ASSET_PROTECTED', 'Asset source has an unverified hard link.', 403)
      return fn(file)
    }, retained)
  }

  private insert(input: Registration, file: StoredFile): StudioAssetRecord {
    const now = Date.now(), id = randomUUID(), pinned = !!input.pinned
    this.db.prepare(`INSERT INTO studio_asset (asset_id,direction,storage_mode,origin_channel,conversation_id,project_id,task_id,message_id,
      filename,mime_type,size_bytes,sha256,source_path,managed_blob,pinned,label,created_at,last_accessed_at,expires_at,source_mtime_ms)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, input.direction, file.managed ? 'managed' : 'reference', input.originChannel,
      input.conversationId ?? null, input.projectId ?? null, input.taskId ?? null, input.messageId ?? null, file.filename,
      detectAssetMime(file.filename, input.mimeType), file.size, file.sha, file.source?.path ?? null, file.managed ? blobKey(file.sha) : null,
      +pinned, input.label ?? null, now, now, file.managed && !pinned ? now + this.policy().retention : null, file.source?.stat.mtimeMs ?? null)
    return this.get(id)
  }

  /** 在 SQLite 写锁内索引与发布 CAS；只能 rename 完整暂存项，绝不通过已有硬链接原地覆写用户文件。 */
  private managed(input: Registration, file: StoredFile, stage: (tmp: string) => void): StudioAssetRecord {
    const saved = atomic(this.db, () => {
      const row = this.insert(input, file), path = this.blobPath(row.sha256, row.managedBlob!, true)
      const existing = lstatSync(path, { throwIfNoEntry: false })
      if (existing && (!file.independent || existing.nlink === 1) && withFile(path, f => f.stat.size === file.size && fingerprint(f) === file.sha)) return row
      const tmp = join(this.directory(join(this.root, 'tmp')), randomUUID())
      try { stage(tmp); renameSync(tmp, path) }
      finally { if (lstatSync(tmp, { throwIfNoEntry: false })) unlinkSync(tmp) }
      return row
    })
    const used = this.db.prepare(`SELECT sum(bytes) AS used FROM (SELECT max(size_bytes) AS bytes FROM studio_asset
      WHERE managed_blob IS NOT NULL AND state='available' GROUP BY managed_blob)`).get()?.used
    if (Number(used) > this.policy().quota) { this.runGc(); return this.get(saved.assetId) }
    return saved
  }
  storeManagedBuffer(input: StoreManagedBufferInput): StudioAssetRecord {
    const bytes = input.buffer, size = bytes.byteLength
    if (size > this.policy().max) throw tooLarge()
    const sha = createHash('sha256').update(bytes).digest('hex')
    return this.managed(input, { filename: filenameOf(input.filename), size, sha, managed: true, independent: true }, tmp => writeFileSync(tmp, bytes, { flag: 'wx', mode: 0o600 }))
  }
  private fromFile(input: RegisterReferenceInput, source: Opened, managed: boolean, independent = false): StudioAssetRecord {
    const size = source.stat.size, filename = filenameOf(input.filename ?? basename(source.path))
    if (managed && size > this.policy().max) throw tooLarge()
    const sha = fingerprint(source), file = { filename, size, sha, source, managed, independent }
    if (!managed) return this.insert(input, file)
    return this.managed(input, file, tmp => {
      if (!independent && source.stat.nlink === 1) {
        let linked = false
        try { linkSync(source.path, tmp); linked = true }
        catch (error) {
          if (!['EXDEV', 'EPERM', 'EACCES', 'EMLINK', 'ENOTSUP', 'ENOSYS'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
        }
        if (linked) {
          // linkSync 改变 ctime，不改变内容；核验实际链接的 inode 和内容，防止路径在登记中途被替换。
          withFile(tmp, f => { if (!sameInode(f.stat, source.stat) || f.stat.size !== size || fingerprint(f) !== sha) throw changed() })
          return
        }
      }
      const out = openSync(tmp, 'wx', 0o600)
      try { if (fingerprint(source, out) !== sha) throw changed() } finally { closeSync(out) }
    })
  }
  storeManagedFromPath(input: StoreManagedFileInput): StudioAssetRecord {
    return this.source(input.sourcePath, f => this.fromFile(input, f, true))
  }
  registerReference(input: RegisterReferenceInput): StudioAssetRecord {
    return this.source(input.sourcePath, f => this.fromFile(input, f, false))
  }
  registerArtifact(input: RegisterArtifactInput, scope?: WorktreeScope): { record: StudioAssetRecord; downgradedToReference: boolean; reason?: string } {
    return this.source(input.sourcePath, f => {
      const mandatory = input.forceManaged || input.originChannel === 'worktree'
      const downgrade = !mandatory && !!input.snapshot && f.stat.size > this.policy().max
      const managed = !!mandatory || (!!input.snapshot && !downgrade)
      // 活动工作树仍可能原地修改同一文件；登记当时就分离 inode，不能等到清理后再固定字节。
      const independent = !!scope || !!input.snapshot && !mandatory
      return { record: this.fromFile({ ...input, direction: 'output' }, f, managed, independent), downgradedToReference: downgrade,
        ...(downgrade ? { reason: 'File exceeds the snapshot size limit; registered a reference without copying.' } : {}) }
    }, undefined, input.originChannel === 'worktree' && input.forceManaged ? scope : undefined)
  }

  private bind(ids: readonly string[], column: 'task_id' | 'message_id', target: string, room: string, project: string | null): void {
    atomic(this.db, () => {
      const update = this.db.prepare(`UPDATE studio_asset SET ${column}=?, conversation_id=?, project_id=? WHERE asset_id=?`)
      for (const id of new Set(ids)) {
        const asset = this.get(id), previous = column === 'task_id' ? asset.taskId : asset.messageId
        if ((asset.conversationId !== null && asset.conversationId !== room) || (asset.projectId !== null && asset.projectId !== project)
          || (previous !== null && previous !== target)) throw new StudioError('STUDIO_ASSET_BINDING', 'Asset belongs to a different conversation, project, message or task.', 409)
        update.run(target, room, project, id)
      }
    })
  }
  bindToMessage(ids: readonly string[], messageId: string, conversationId: string, projectId: string | null): void {
    this.bind(ids, 'message_id', messageId, conversationId, projectId)
  }
  bindToTask(ids: readonly string[], taskId: string, projectId: string | null): void {
    this.bind(ids, 'task_id', taskId, projectId ?? ASSISTANT_CONVERSATION, projectId)
  }

  /** 已核准转发或跨任务复用时复制登记，不移动原消息的归属，也不复制文件内容。 */
  copyInput(id: string, conversationId: string, projectId: string | null, messageId: string | null): StudioAssetRecord {
    const item = this.get(id)
    if (item.direction !== 'input') throw invalid('Only an input can be copied into an assignment.')
    const copy = randomUUID(), now = Date.now()
    this.db.prepare(`INSERT INTO studio_asset (asset_id,direction,storage_mode,origin_channel,conversation_id,project_id,message_id,
      filename,mime_type,size_bytes,sha256,source_path,managed_blob,state,label,created_at,last_accessed_at,expires_at,source_mtime_ms)
      SELECT ?,direction,storage_mode,origin_channel,?,?,?,filename,mime_type,size_bytes,sha256,source_path,managed_blob,state,label,?,?,?,source_mtime_ms
      FROM studio_asset WHERE asset_id=?`).run(copy, conversationId, projectId, messageId, now, now,
      item.storageMode === 'managed' ? now + this.policy().retention : null, id)
    return this.get(copy)
  }

  get(assetId: string, options: { verify?: boolean } = {}): StudioAssetRecord {
    const row = this.db.prepare('SELECT * FROM studio_asset WHERE asset_id=?').get(assetId)
    if (!row) throw new StudioError('STUDIO_ASSET_NOT_FOUND', 'Asset not found.', 404)
    const asset = record(row)
    if (options.verify) this.verify(asset)
    return asset
  }
  private verify(asset: StudioAssetRecord, retained?: { fd?: number }): string | undefined {
    let path: string | undefined, state: StudioAssetRecord['state'] = 'available'
    const matches = (f: Opened) => {
      if (f.stat.size !== asset.sizeBytes || fingerprint(f) !== asset.sha256) return false
      if (retained) retained.fd = f.fd
      return true
    }
    if (asset.storageMode === 'reference') {
      try {
        this.source(asset.sourcePath!, f => {
          if (f.path === asset.sourcePath && matches(f)) path = f.path
          else state = 'source_changed'
        }, retained)
      } catch (error) { state = error instanceof StudioError && error.code === 'STUDIO_ASSET_CHANGED' ? 'source_changed' : 'source_missing' }
    } else {
      if (asset.state === 'expired') return
      try {
        const blob = this.blobPath(asset.sha256, asset.managedBlob!)
        // 同文件系统快照可能仍与源文件共享 inode；不能把外部原地改写后的字节以旧哈希交付。
        if (withFile(blob, matches, retained)) path = blob
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof StudioError)) throw error }
      if (!path) state = 'expired'
    }
    if (state !== asset.state) {
      this.db.prepare(`UPDATE studio_asset SET state=?,managed_blob=CASE WHEN ?='expired' THEN NULL ELSE managed_blob END WHERE asset_id=?`)
        .run(state, state, asset.assetId)
      asset.state = state
      if (state === 'expired') asset.managedBlob = null
    }
    return path
  }
  list(options: StudioAssetListOptions = {}): StudioAssetRecord[] {
    const where: string[] = [], args: (string | number)[] = []
    for (const [key, column] of [['taskId','task_id'], ['messageId','message_id'], ['conversationId','conversation_id'],
      ['projectId','project_id'], ['direction','direction']] as const) {
      if (options[key] !== undefined) { where.push(`${column}=?`); args.push(options[key]!) }
    }
    if (options.limit !== undefined) {
      if (!Number.isSafeInteger(options.limit) || options.limit < 0) throw invalid('Invalid asset list limit.')
      args.push(options.limit)
    }
    return this.db.prepare(`SELECT * FROM studio_asset ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY created_at DESC,rowid DESC ${options.limit !== undefined ? 'LIMIT ?' : ''}`).all(...args).map(record)
  }
  openContent(assetId: string): StudioAssetContent
  openContent(assetId: string, options: { descriptor: true }): StudioAssetContent & { fd: number }
  openContent(assetId: string, options?: { descriptor: true }): StudioAssetContent & { fd?: number } {
    // HTTP 接管核验过的描述符，而不是重新按路径打开。即使父目录随后被替换也不会跳到另一文件。
    const retained: { fd?: number } | undefined = options?.descriptor ? {} : undefined
    try {
      return this.content(assetId, retained)
    } catch (error) { if (retained?.fd !== undefined) closeSync(retained.fd); throw error }
  }
  private content(assetId: string, retained?: { fd?: number }): StudioAssetContent & { fd?: number } {
    const asset = this.get(assetId), filePath = this.verify(asset, retained)
    if (!filePath) throw new StudioError('STUDIO_ASSET_UNAVAILABLE', `Asset content is ${asset.state}.`, asset.state === 'expired' ? 410 : 409)
    asset.lastAccessedAt = Date.now()
    this.db.prepare('UPDATE studio_asset SET last_accessed_at=? WHERE asset_id=?').run(asset.lastAccessedAt, assetId)
    const safeInline = isPreviewableMime(asset.mimeType), ascii = asset.filename.replace(/[^a-zA-Z0-9._ -]/gu, '_')
    const encoded = encodeURIComponent(asset.filename).replace(/['()*]/gu, c => `%${c.charCodeAt(0).toString(16)}`)
    return { ...retained, record: asset, filePath, safeInline, contentDisposition: `${safeInline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encoded}` }
  }
  /** 外传前对实际读取的有界字节再次验哈希；核验或读取失败时不交付任何部分内容。 */
  readContentBuffer(assetId: string, maxBytes: number): Buffer {
    const expected = this.get(assetId)
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || expected.sizeBytes > maxBytes) throw tooLarge()
    const { fd, record } = this.openContent(assetId, { descriptor: true })
    try {
      const buffer = Buffer.allocUnsafe(record.sizeBytes)
      for (let pos = 0; pos < buffer.length;) {
        const n = readSync(fd, buffer, pos, buffer.length - pos, pos)
        if (!n) throw changed()
        pos += n
      }
      if (createHash('sha256').update(buffer).digest('hex') !== record.sha256) throw changed()
      return buffer
    } finally { closeSync(fd) }
  }
  setPinned(assetId: string, pinned: boolean): StudioAssetRecord {
    const asset = this.get(assetId)
    if (asset.state === 'expired' && pinned) throw new StudioError('STUDIO_ASSET_UNAVAILABLE', 'An expired asset cannot be pinned.', 410)
    this.db.prepare('UPDATE studio_asset SET pinned=?, expires_at=? WHERE asset_id=?')
      .run(+pinned, pinned || asset.storageMode === 'reference' ? null : Date.now() + this.policy().retention, assetId)
    return this.get(assetId)
  }
  readablePathsForTask(taskId: string): string[] {
    const paths = new Set<string>()
    for (const asset of this.list({ taskId, direction: 'input' })) {
      const path = this.verify(asset)
      if (path) paths.add(path)
    }
    return [...paths]
  }

  /** 配置切换在旧库封存后调用。只向新目录复制仍被引用的唯一 blob，不跟随链接、复制用户原件或覆盖既存内容。 */
  copyManagedBlobsTo(targetStateDir: string): void {
    const live = this.db.prepare("SELECT DISTINCT sha256, managed_blob FROM studio_asset WHERE state='available' AND managed_blob IS NOT NULL").all()
    if (!live.length) return
    const target = join(this.directory(targetStateDir), 'assets')
    mkdirSync(target, { mode: 0o700 })
    const base = this.directory(join(this.directory(target), 'blobs'), true)
    for (const row of live) {
      const sha = String(row.sha256), path = this.blobPath(sha, String(row.managed_blob))
      const shard = this.directory(join(base, sha.slice(0, 2)), true)
      withFile(path, file => {
        const fd = openSync(join(shard, sha), 'wx', 0o600)
        try { if (fingerprint(file, fd) !== sha) throw changed(); fsyncSync(fd) } finally { closeSync(fd) }
      })
    }
  }

  /** 只取存活受管项；独立运行时没有任务表。宿主活跃状态与调用方正在执行的任务取并集。 */
  private candidates(active?: ReadonlySet<string>): Candidate[] {
    const columns = (table: 'studio_task' | 'studio_project') => new Set(this.db.prepare(`PRAGMA table_info(${table})`).all().map(r => r.name))
    const task = columns('studio_task'), project = columns('studio_project')
    const rows = this.db.prepare(`SELECT a.asset_id,a.managed_blob,a.size_bytes,a.task_id,a.pinned,a.expires_at,a.created_at,
      ${task.size ? 't.status' : 'NULL'} AS status, ${task.has('updated_at') ? 't.updated_at' : 'NULL'} AS task_at,
      ${project.size ? 'p.state' : 'NULL'} AS project_state, ${project.has('updated_at') ? 'p.updated_at' : 'NULL'} AS project_at
      FROM studio_asset a ${task.size ? 'LEFT JOIN studio_task t ON t.task_id=a.task_id' : ''}
      ${project.size ? 'LEFT JOIN studio_project p ON p.project_id=a.project_id' : ''}
      WHERE a.storage_mode='managed' AND a.state='available' AND a.managed_blob IS NOT NULL ORDER BY a.last_accessed_at,a.rowid`).all()
    const timestamp = (v: SQLOutputValue | undefined) => typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : NaN
    const activeStates: readonly string[] = STUDIO_ACTIVE_TASK_STATUSES
    return rows.map(r => {
      const isActive = activeStates.includes(String(r.status))
      const ended = [r.status && !isActive ? timestamp(r.task_at) : NaN, r.project_state === 'archived' ? timestamp(r.project_at) : NaN].filter(Number.isFinite)
      return { id: String(r.asset_id), blob: String(r.managed_blob), size: Number(r.size_bytes),
        protected: r.pinned === 1 || isActive || !!(typeof r.task_id === 'string' && active?.has(r.task_id)), expiry: num(r.expires_at),
        created: Number(r.created_at), ended: ended.length ? Math.min(...ended) : null }
    })
  }
  storageStats(activeTaskIds?: ReadonlySet<string>): StudioAssetStorageStats {
    const assets = this.candidates(activeTaskIds), blobs = new Map(assets.map(r => [r.blob, r.size])), protectedBlobs = new Set(assets.filter(r => r.protected).map(r => r.blob))
    const counts = this.db.prepare(`SELECT count(*) FILTER (WHERE storage_mode='reference') AS refs, count(*) FILTER (WHERE pinned=1) AS pins,
      count(*) FILTER (WHERE state='expired') AS expired FROM studio_asset`).get()!
    let managedBytes = 0, reclaimableBytes = 0
    for (const [blob, size] of blobs) { managedBytes += size; if (!protectedBlobs.has(blob)) reclaimableBytes += size }
    return { managedBytes, quotaBytes: this.policy().quota, managedCount: assets.length, referenceCount: Number(counts.refs),
      pinnedCount: Number(counts.pins), expiredCount: Number(counts.expired), reclaimableBytes, reclaimableCount: assets.filter(r => !r.protected).length }
  }
  /** 文件删除不可回滚。过期记录先提交，再在写锁内核对所有存活引用；崩溃或外围回滚遗留的 CAS 项也可在下次 GC 回收。 */
  private sweepBlobs(result: StudioAssetGcResult): void {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const live = new Set(this.db.prepare("SELECT DISTINCT managed_blob FROM studio_asset WHERE managed_blob IS NOT NULL AND state='available'").all().map(r => r.managed_blob))
      const base = this.directory(join(this.root, 'blobs'))
      for (const shard of readdirSync(base)) {
        if (!/^[a-f0-9]{2}$/u.test(shard)) continue
        const dir = this.directory(join(base, shard))
        for (const sha of readdirSync(dir)) {
          if (!/^[a-f0-9]{64}$/u.test(sha) || sha.slice(0, 2) !== shard || live.has(blobKey(sha))) continue
          const path = this.blobPath(sha, blobKey(sha)), stat = lstatSync(path)
          if (!stat.isFile()) throw invalid('Unsafe managed blob file.')
          unlinkSync(path); result.removedBlobs++; result.freedBytes += stat.size
        }
      }
    } finally { this.db.exec('COMMIT') }
  }
  /** 外围事务中仅淘汰元数据；宿主提交后调用 runGc（或下次定时 GC）才可安全移除无引用文件。 */
  runGc(options: StudioAssetGcOptions = {}): StudioAssetGcResult {
    const { retention, quota } = this.policy(), now = options.now ?? Date.now()
    const result: StudioAssetGcResult = { expiredCount: 0, removedBlobs: 0, freedBytes: 0 }
    atomic(this.db, () => {
      const rows = this.candidates(options.activeTaskIds), refs = new Map<string, number>(), evicted = new Set<string>()
      let bytes = 0
      for (const row of rows) { if (!refs.has(row.blob)) bytes += row.size; refs.set(row.blob, (refs.get(row.blob) ?? 0) + 1) }
      const expire = this.db.prepare("UPDATE studio_asset SET state='expired',managed_blob=NULL WHERE asset_id=?")
      const evict = (r: Candidate) => {
        expire.run(r.id); evicted.add(r.id); result.expiredCount++
        const count = refs.get(r.blob)! - 1; refs.set(r.blob, count)
        if (!count) bytes -= r.size
      }
      for (const r of rows) if (!r.protected && ((r.expiry !== null && r.expiry <= now)
        || (r.ended !== null && Math.max(r.created, r.ended) + retention <= now))) evict(r)
      if (!options.forceExpiredOnly) for (const r of rows) {
        if (bytes <= quota) break
        if (!r.protected && !evicted.has(r.id)) evict(r)
      }
    })
    if (!this.db.isTransaction) this.sweepBlobs(result)
    return result
  }
}

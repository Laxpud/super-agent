import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync,
  statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { ASSET_DIRECTIONS, ASSET_ORIGINS, ASSET_STATES, ASSET_STORAGE_MODES, DEFAULT_ASSET_MAX_FILE_MB, DEFAULT_ASSET_QUOTA_MB,
  DEFAULT_ASSET_RETENTION_DAYS, StudioAssetManager, detectAssetMime, initStudioAssetSchema, isPreviewableMime, isSensitiveAssetFilename,
  type StoreManagedBufferInput, type StudioAssetPolicy } from '../src/studio/assets.ts'

// 只有跨设备用例令第一次 linkSync 返回真实的 EXDEV 错误码；后备复制与其余文件操作都使用实际文件系统。
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return { ...fs, linkSync: vi.fn(fs.linkSync) }
})
const MB = 1024 * 1024, DAY = 86_400_000
const material = { direction: 'input', originChannel: 'workspace' } as const
function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'studio-assets-')), stateDir = join(root, 'state'), work = join(root, 'work')
  const protectedRoots: string[] = [], policy: StudioAssetPolicy = { quotaMb: 2048, maxFileMb: 50, retentionDays: 30 }
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA user_version=2')
  mkdirSync(work)
  onTestFinished(() => {
    db.close(); vi.restoreAllMocks()
    if (realpathSync(root) !== root || dirname(root) !== realpathSync(tmpdir()) || !basename(root).startsWith('studio-assets-')) throw new Error('Unsafe fixture cleanup')
    rmSync(root, { recursive: true })
  })
  const manager = new StudioAssetManager({ stateDir, db, protectedRoots: () => protectedRoots, policy: () => policy })
  const file = (name: string, bytes = name) => { const path = join(work, name); writeFileSync(path, bytes); return path }
  const put = (s: string, extra?: Partial<StoreManagedBufferInput>) => manager.storeManagedBuffer({
    buffer: Buffer.from(s), filename: 'input.txt', direction: 'input', originChannel: 'web', ...extra })
  return { root, stateDir, work, db, manager, file, put, policy, protectedRoots, blobs: join(stateDir, 'assets', 'blobs'), tmp: join(stateDir, 'assets', 'tmp') }
}

describe('Studio asset schema and content-addressed storage', () => {
  it('migrates inside the caller transaction, records one extension and leaves user_version alone', () => {
    const db = new DatabaseSync(':memory:'); onTestFinished(() => db.close())
    db.exec("PRAGMA user_version=2; CREATE TABLE studio_schema_extension(name TEXT PRIMARY KEY) STRICT; INSERT INTO studio_schema_extension VALUES('stage-a-1'); BEGIN")
    initStudioAssetSchema(db); db.exec('ROLLBACK')
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE name='studio_asset'").get()).toBeUndefined()
    initStudioAssetSchema(db); initStudioAssetSchema(db)
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 2 })
    expect(db.prepare('SELECT name FROM studio_schema_extension ORDER BY name').all()).toEqual([{ name: 'stage-a-1' }, { name: 'stage-b-1' }])
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE type='index' AND name LIKE 'idx_studio_asset_%' ORDER BY name").all().map(r => r.name))
      .toEqual(['blob','conversation','gc','message','task'].map(s => `idx_studio_asset_${s}`))
    expect([DEFAULT_ASSET_QUOTA_MB, DEFAULT_ASSET_MAX_FILE_MB, DEFAULT_ASSET_RETENTION_DAYS]).toEqual([2048, 50, 30])
    expect(ASSET_STORAGE_MODES).toEqual(['reference', 'managed']); expect(ASSET_DIRECTIONS).toEqual(['input', 'output'])
    expect(ASSET_ORIGINS).toEqual(['web', 'feishu', 'workspace', 'worktree']); expect(ASSET_STATES).toEqual(['available', 'source_changed', 'source_missing', 'expired'])
  })

  it('deduplicates by bytes across uploads and path snapshots, not by filename or binding', () => {
    const f = fixture(), sha = createHash('sha256').update('shared').digest('hex')
    const a = f.put('shared'), b = f.put('shared', { filename: 'other.md', originChannel: 'feishu' })
    const c = f.manager.storeManagedFromPath({ ...material, sourcePath: f.file('local.txt', 'shared') })
    expect(new Set([a.assetId,b.assetId,c.assetId]).size).toBe(3)
    for (const r of [a,b,c]) expect(r).toMatchObject({ managedBlob: `blobs/${sha.slice(0, 2)}/${sha}`, sha256: sha, sizeBytes: 6, state: 'available' })
    expect(f.manager.storageStats()).toEqual({ managedBytes: 6, quotaBytes: 2048 * MB, managedCount: 3, referenceCount: 0, pinnedCount: 0,
      expiredCount: 0, reclaimableCount: 3, reclaimableBytes: 6 })
    const blob = join(f.blobs, sha.slice(0, 2), sha)
    expect(readFileSync(blob, 'utf8')).toBe('shared'); expect(statSync(blob).mode & 0o777).toBe(0o600); expect(readdirSync(f.tmp)).toEqual([])
  })

  it('hardlinks a same-device file, retains it after worktree removal, and only unlinks the owned name during GC', () => {
    const f = fixture(), src = f.file('report.txt'), before = statSync(src)
    const a = f.manager.storeManagedFromPath({ ...material, sourcePath: src }), blob = f.manager.openContent(a.assetId).filePath
    expect(statSync(blob).ino).toBe(before.ino); expect(statSync(src).nlink).toBe(2)
    f.manager.runGc({ now: a.expiresAt! })
    expect(existsSync(blob)).toBe(false); expect(readFileSync(src, 'utf8')).toBe('report.txt'); expect(statSync(src).nlink).toBe(1)
    const b = f.manager.storeManagedFromPath({ ...material, sourcePath: src }); unlinkSync(src)
    expect(readFileSync(f.manager.openContent(b.assetId).filePath, 'utf8')).toBe('report.txt')
  })

  it('falls back on EXDEV to a byte-identical independent file and removes its staging entry', () => {
    const f = fixture(), sourcePath = f.file('plot.csv', 'x,y\n1,2\n')
    vi.mocked(linkSync).mockImplementationOnce(() => { throw Object.assign(new Error('Cross-device link'), { code: 'EXDEV' }) })
    const a = f.manager.storeManagedFromPath({ ...material, sourcePath }), blob = f.manager.openContent(a.assetId).filePath
    expect(statSync(blob).ino).not.toBe(statSync(sourcePath).ino); expect(statSync(blob).mode & 0o777).toBe(0o600)
    writeFileSync(sourcePath, 'replacement'); expect(readFileSync(blob, 'utf8')).toBe('x,y\n1,2\n')
    expect(f.manager.get(a.assetId, { verify: true }).state).toBe('available'); expect(readdirSync(f.tmp)).toEqual([])
  })

  it('never serves bytes changed through a shared inode, and never writes back into the source when repairing a CAS entry', () => {
    const f = fixture(), src = f.file('mutable.txt', 'old'), a = f.manager.storeManagedFromPath({ ...material, sourcePath: src })
    writeFileSync(src, 'new')
    const replacement = f.put('old')
    expect(readFileSync(f.manager.openContent(replacement.assetId).filePath, 'utf8')).toBe('old'); expect(readFileSync(src, 'utf8')).toBe('new')
    expect(f.manager.get(a.assetId, { verify: true }).state).toBe('available')
    const b = f.manager.storeManagedFromPath({ ...material, sourcePath: src }); writeFileSync(src, 'bad')
    expect(() => f.manager.openContent(b.assetId)).toThrow('expired'); expect(readFileSync(src, 'utf8')).toBe('bad')
    expect(f.manager.get(b.assetId)).toMatchObject({ state: 'expired', managedBlob: null })
  })

  it('detaches explicit persistent-workspace snapshots and uploads from mutable workspace inodes', () => {
    const f = fixture(), src = f.file('snapshot.md', 'first')
    const linked = f.manager.storeManagedFromPath({ ...material, sourcePath: src })
    const snapshot = f.manager.registerArtifact({ originChannel: 'workspace', sourcePath: src, snapshot: true }).record
    expect(snapshot.managedBlob).toBe(linked.managedBlob)
    writeFileSync(src, 'second'); expect(readFileSync(f.manager.openContent(snapshot.assetId).filePath, 'utf8')).toBe('first')
    const next = f.manager.storeManagedFromPath({ ...material, sourcePath: src }), upload = f.put('second')
    expect(next.managedBlob).toBe(upload.managedBlob)
    writeFileSync(src, 'third'); expect(readFileSync(f.manager.openContent(upload.assetId).filePath, 'utf8')).toBe('second')
  })

  it('rejects oversized uploads and mandatory snapshots without partial records or temporary files', () => {
    const f = fixture(); f.policy.maxFileMb = 3 / MB
    const a = f.put('123'); expect(a.sizeBytes).toBe(3)
    expect(() => f.put('1234')).toThrow(expect.objectContaining({ code: 'STUDIO_ASSET_TOO_LARGE', status: 413 }))
    const sourcePath = f.file('big', '1234')
    expect(() => f.manager.storeManagedFromPath({ ...material, sourcePath })).toThrow('single-file')
    expect(() => f.manager.registerArtifact({ originChannel: 'workspace', sourcePath, forceManaged: true, snapshot: true })).toThrow('single-file')
    expect(f.manager.list()).toEqual([a]); expect(readdirSync(f.tmp)).toEqual([]); expect(readFileSync(sourcePath, 'utf8')).toBe('1234')
  })
})

describe('reference integrity, routing and task isolation', () => {
  it('uses zero-copy metadata; detects backdated same-length edits, disappearance and restoration', () => {
    const f = fixture(), sourcePath = f.file('note.txt', 'abc'), when = new Date('2020-01-01T01:02:03Z')
    utimesSync(sourcePath, when, when)
    const a = f.manager.registerReference({ ...material, sourcePath })
    expect(a).toMatchObject({ storageMode: 'reference', sourcePath, sourceMtimeMs: when.getTime(), managedBlob: null, expiresAt: null,
      sizeBytes: 3, sha256: createHash('sha256').update('abc').digest('hex') })
    expect(statSync(sourcePath).nlink).toBe(1); expect(readdirSync(f.blobs)).toEqual([]); expect(readdirSync(f.tmp)).toEqual([])
    expect(f.manager.openContent(a.assetId).filePath).toBe(sourcePath)
    writeFileSync(sourcePath, 'xyz'); utimesSync(sourcePath, when, when)
    expect(f.manager.get(a.assetId).state).toBe('available'); expect(f.manager.get(a.assetId, { verify: true }).state).toBe('source_changed')
    expect(() => f.manager.openContent(a.assetId)).toThrow('source_changed'); expect(f.manager.get(a.assetId).sha256).toBe(a.sha256)
    unlinkSync(sourcePath); expect(f.manager.get(a.assetId, { verify: true }).state).toBe('source_missing')
    writeFileSync(sourcePath, 'abc'); expect(f.manager.get(a.assetId, { verify: true }).state).toBe('available')
    f.policy.quotaMb = 0; f.manager.runGc({ now: a.createdAt + 99 * DAY }); expect(readFileSync(sourcePath, 'utf8')).toBe('abc')
    expect(f.manager.storageStats()).toMatchObject({ managedBytes: 0, expiredCount: 0, referenceCount: 1 })
  })

  it('prefers references, snapshots explicitly or for worktrees, and reports optional oversize downgrades', () => {
    const f = fixture(), sourcePath = f.file('out.md','data'), src = { sourcePath, originChannel: 'workspace' } as const
    expect(f.manager.registerArtifact(src)).toMatchObject({ record: { direction: 'output', storageMode: 'reference' }, downgradedToReference: false })
    expect(f.manager.registerArtifact({ ...src, snapshot: true }).record.storageMode).toBe('managed')
    expect(f.manager.registerArtifact({ ...src, forceManaged: true }).record.storageMode).toBe('managed')
    expect(f.manager.registerArtifact({ ...src, originChannel: 'worktree' }).record.storageMode).toBe('managed')
    f.policy.maxFileMb = 3 / MB
    expect(f.manager.registerArtifact({ ...src, snapshot: true })).toMatchObject({ record: { storageMode: 'reference', sizeBytes: 4, managedBlob: null },
      downgradedToReference: true, reason: expect.stringContaining('without copying') })
  })

  it('rejects direct, symlinked, and hardlinked protected files; a sibling with a matching prefix is allowed', () => {
    const f = fixture(), credentials = join(f.root, 'profile'), secret = join(credentials, 'token')
    mkdirSync(credentials); writeFileSync(secret, 'secret'); f.protectedRoots.push(credentials)
    const dbPath = join(f.stateDir,'database'); writeFileSync(dbPath,'db')
    const l = join(f.work,'symlink'), h = join(f.work,'hardlink'); symlinkSync(credentials, l, 'dir'); linkSync(secret,h)
    for (const sourcePath of [dbPath,secret,join(l,'token'),h]) {
      expect(() => f.manager.registerReference({ ...material, sourcePath })).toThrow(expect.objectContaining({ status: 403 }))
      expect(() => f.manager.storeManagedFromPath({ ...material, sourcePath })).toThrow(expect.objectContaining({ status: 403 }))
    }
    expect(f.manager.list()).toEqual([])
    const similar = join(f.root, 'profile-public'); writeFileSync(similar, 'public')
    const alias = join(f.work, 'alias'); symlinkSync(similar, alias)
    expect(f.manager.registerReference({ ...material, sourcePath: alias }).sourcePath).toBe(similar)
  })

  it('rechecks reference paths against newly protected roots and symlink substitutions on every handoff', () => {
    const f = fixture(), path = f.file('input'), a = f.manager.registerReference({ ...material, sourcePath: path, taskId: 't' })
    f.protectedRoots.push(path); expect(f.manager.readablePathsForTask('t')).toEqual([]); f.protectedRoots.pop()
    expect(f.manager.readablePathsForTask('t')).toEqual([path])
    const secret = join(f.stateDir, 'other'); writeFileSync(secret, 'input'); unlinkSync(path); symlinkSync(secret, path)
    expect(() => f.manager.openContent(a.assetId)).toThrow('source_missing'); expect(f.manager.readablePathsForTask('t')).toEqual([])
  })

  it('rejects relative paths, directories and missing files without registering them', () => {
    const f = fixture()
    for (const sourcePath of ['relative.txt', f.work, join(f.work,'missing')]) expect(() => f.manager.registerReference({ ...material, sourcePath })).toThrow()
    expect(f.manager.list()).toEqual([])
  })
  it.skipIf(process.platform === 'win32')('rejects FIFOs and devices before opening them', () => {
    const f = fixture(), fifo = join(f.work,'fifo'); execFileSync('mkfifo',[fifo])
    for (const sourcePath of [fifo, '/dev/null']) expect(() => f.manager.storeManagedFromPath({ ...material, sourcePath })).toThrow('regular file')
  })

  it('binds idempotently and atomically, refuses cross-room and cross-task adoption, and filters task read paths', () => {
    const f = fixture(), a = f.put('aa'), path = f.file('read.md'), ref = f.manager.registerReference({ ...material, sourcePath: path })
    const output = f.put('output', { direction: 'output' }), other = f.put('other', { conversationId: 'elsewhere' })
    const ids = [a.assetId,ref.assetId,output.assetId]
    expect(() => f.manager.bindToMessage([a.assetId, 'absent'], 'm','project','project')).toThrow('not found')
    expect(() => f.manager.bindToMessage([a.assetId, other.assetId], 'm','project','project')).toThrow('different')
    expect(f.manager.get(a.assetId).messageId).toBeNull()
    f.manager.bindToMessage(ids, 'm','project','project'); f.manager.bindToMessage(ids, 'm','project','project')
    expect(() => f.manager.bindToTask(ids, 'task', 'elsewhere')).toThrow('different')
    f.manager.bindToTask(ids, 'task','project'); expect(() => f.manager.bindToTask(ids, 'task-2','project')).toThrow('different')
    const free = f.put('free'); f.manager.bindToTask([free.assetId], 'personal', null); expect(f.manager.get(free.assetId).conversationId).toBe('assistant')
    expect(f.manager.list({ taskId: 'task', messageId: 'm', conversationId: 'project', projectId: 'project', direction: 'input' }).map(r => r.assetId).sort())
      .toEqual([a.assetId,ref.assetId].sort())
    expect(f.manager.list({ messageId: 'm', limit: 1 })).toHaveLength(1)
    expect(f.manager.readablePathsForTask('task').sort()).toEqual([path, f.manager.openContent(a.assetId).filePath].sort())
    writeFileSync(path,'changed'); expect(f.manager.readablePathsForTask('task')).toEqual([f.manager.openContent(a.assetId).filePath])
    expect(f.manager.readablePathsForTask('task-2')).toEqual([])
  })
})

describe('Studio asset retention and safe collection', () => {
  it('expires only unpinned inactive managed rows, preserving history and shared bytes until the last reference expires', () => {
    const f = fixture(), now = Date.now(), clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    const a = f.put('common', { label: 'first', projectId: 'p' }), pinned = f.put('common'), active = f.put('active', { taskId: 'busy' })
    const src = f.file('original'); f.manager.registerReference({ ...material, sourcePath: src })
    const blob = f.manager.openContent(a.assetId).filePath, activeTasks = new Set(['busy'])
    expect(f.manager.setPinned(pinned.assetId,true)).toMatchObject({ pinned: true, expiresAt: null })
    expect(f.manager.storageStats(activeTasks)).toMatchObject({ managedBytes: 12, pinnedCount: 1, referenceCount: 1, reclaimableCount: 1, reclaimableBytes: 0 })
    const end = now + 31 * DAY
    expect(f.manager.runGc({ now: end, activeTaskIds: activeTasks })).toEqual({ expiredCount: 1, removedBlobs: 0, freedBytes: 0 })
    expect(f.manager.get(a.assetId)).toMatchObject({ ...a, state: 'expired', managedBlob: null }); expect(readFileSync(blob,'utf8')).toBe('common')
    expect(() => f.manager.openContent(a.assetId)).toThrow(expect.objectContaining({ status: 410 })); expect(f.manager.get(active.assetId).state).toBe('available')
    clock.mockReturnValue(end); expect(f.manager.setPinned(pinned.assetId,false).expiresAt).toBe(end + 30 * DAY)
    expect(f.manager.runGc({ now: end })).toEqual({ expiredCount: 1, removedBlobs: 1, freedBytes: 6 }); expect(existsSync(blob)).toBe(true)
    expect(f.manager.runGc({ now: end + 30 * DAY })).toEqual({ expiredCount: 1, removedBlobs: 1, freedBytes: 6 }); expect(existsSync(blob)).toBe(false)
    expect(f.manager.storageStats()).toMatchObject({ managedBytes: 0, managedCount: 0, expiredCount: 3 }); expect(readFileSync(src,'utf8')).toBe('original')
  })

  it('honors all four live task statuses plus the explicit active set, even over quota; reclaims old terminal and archived copies', () => {
    const f = fixture(), then = Date.now(), now = then + 40 * DAY
    vi.spyOn(Date, 'now').mockReturnValue(then)
    f.db.exec(`CREATE TABLE studio_task(task_id TEXT PRIMARY KEY,status TEXT,updated_at TEXT);
      CREATE TABLE studio_project(project_id TEXT PRIMARY KEY,state TEXT,updated_at TEXT);`)
    const states = ['queued','running','waiting_approval','blocked','delivered']
    for (const state of states) {
      f.db.prepare('INSERT INTO studio_task VALUES(?,?,?)').run(state,state,new Date(then).toISOString()); f.put(state, { taskId: state })
    }
    f.db.prepare('INSERT INTO studio_project VALUES(?,?,?)').run('p','archived',new Date(then).toISOString())
    const archived = f.put('archived', { projectId: 'p' }), extra = f.put('extra', { taskId: 'transient' })
    f.db.prepare('UPDATE studio_asset SET expires_at=?').run(now + DAY)
    f.policy.quotaMb = 0
    expect(f.manager.runGc({ now, activeTaskIds: new Set(['transient']) })).toMatchObject({ expiredCount: 2, removedBlobs: 2 })
    expect(f.manager.get(archived.assetId).state).toBe('expired'); expect(f.manager.list({ taskId: 'delivered' })[0]?.state).toBe('expired')
    for (const id of states.slice(0,4)) expect(f.manager.list({ taskId: id })[0]?.state).toBe('available')
    expect(f.manager.get(extra.assetId).state).toBe('available'); expect(f.manager.storageStats(new Set(['transient'])).reclaimableBytes).toBe(0)
  })

  it('collects due rows before quota LRU and uses content access, not listing, to update recency', () => {
    const f = fixture(), clock = vi.spyOn(Date,'now').mockReturnValue(1_000)
    const oldest = f.put('aaaa'); clock.mockReturnValue(2_000); const cold = f.put('bbbb')
    clock.mockReturnValue(3_000); const due = f.put('cccc'); clock.mockReturnValue(4_000); f.manager.openContent(oldest.assetId)
    f.db.prepare('UPDATE studio_asset SET expires_at=1 WHERE asset_id=?').run(due.assetId)
    f.policy.quotaMb = 4 / MB
    expect(f.manager.runGc({ now: 4_000, forceExpiredOnly: true })).toEqual({ expiredCount: 1, removedBlobs: 1, freedBytes: 4 })
    expect(f.manager.get(due.assetId).state).toBe('expired'); expect(f.manager.storageStats().managedBytes).toBe(8)
    expect(f.manager.list()).toHaveLength(3); expect(f.manager.runGc()).toEqual({ expiredCount: 1, removedBlobs: 1, freedBytes: 4 })
    expect(f.manager.get(cold.assetId).state).toBe('expired'); expect(f.manager.get(oldest.assetId).lastAccessedAt).toBe(4_000)
    clock.mockReturnValue(5_000); const fresh = f.put('dddd')
    expect(f.manager.get(oldest.assetId).state).toBe('expired'); expect(fresh.state).toBe('available'); expect(f.manager.storageStats().managedBytes).toBe(4)
  })

  it('keeps filesystem deletions outside rollbackable host transactions and later sweeps unreferenced CAS entries', () => {
    const f = fixture(), a = f.put('original'), path = f.manager.openContent(a.assetId).filePath
    f.db.exec('BEGIN'); f.policy.quotaMb = 0
    const b = f.put('rolled back')
    expect(b.state).toBe('expired'); expect(f.manager.get(a.assetId).state).toBe('expired'); expect(existsSync(path)).toBe(true)
    f.db.exec('ROLLBACK'); f.policy.quotaMb = 2048
    expect(f.manager.get(a.assetId).state).toBe('available'); expect(() => f.manager.get(b.assetId)).toThrow('not found')
    expect(f.manager.runGc()).toEqual({ expiredCount: 0, removedBlobs: 1, freedBytes: 11 }); expect(readFileSync(path, 'utf8')).toBe('original')
  })

  it('observes missing blobs, keeps metadata and does not accidentally rehydrate expired records', () => {
    const f = fixture(), a = f.put('lost'), path = f.manager.openContent(a.assetId).filePath; unlinkSync(path)
    expect(f.manager.get(a.assetId, { verify: true })).toMatchObject({ state: 'expired', managedBlob: null, filename: a.filename, sha256: a.sha256 })
    const next = f.put('lost'); expect(f.manager.openContent(next.assetId).filePath).toBe(path); expect(() => f.manager.openContent(a.assetId)).toThrow('expired')
  })

  it('does not unlink a workspace file if a blob directory is replaced by a symlink', () => {
    const f = fixture(), a = f.put('victim'), owned = f.manager.openContent(a.assetId).filePath, shard = dirname(owned)
    const decoy = f.file(basename(owned), 'keep me'); renameSync(shard, `${shard}-old`); symlinkSync(f.work,shard,'dir')
    expect(() => f.manager.runGc({ now: a.expiresAt! })).toThrow('Unsafe asset storage directory')
    expect(readFileSync(decoy, 'utf8')).toBe('keep me')
  })
})

describe('Studio asset delivery policy', () => {
  it('classifies only passive preview types and overrides misleading declarations on HTML and SVG', () => {
    for (const mime of ['image/png','image/jpeg','image/webp','image/gif','text/plain','text/markdown','text/csv','application/json']) expect(isPreviewableMime(mime)).toBe(true)
    for (const mime of ['text/html','image/svg+xml','application/xhtml+xml','application/pdf','application/javascript','application/octet-stream']) expect(isPreviewableMime(mime)).toBe(false)
    expect(isPreviewableMime(' Text/Plain; charset=utf-8')).toBe(true)
    expect(detectAssetMime('plot.SVG','image/png')).toBe('image/svg+xml'); expect(detectAssetMime('x.htm','text/plain')).toBe('text/html')
    expect(detectAssetMime('safe.txt','text/html; charset=utf-8')).toBe('text/html'); expect(detectAssetMime('extensionless','IMAGE/WEBP')).toBe('image/webp')
    expect(detectAssetMime('file.bin','malformed')).toBe('application/octet-stream'); expect(detectAssetMime('a.PDF')).toBe('application/pdf')
    expect(detectAssetMime('table.CsV')).toBe('text/csv')
  })
  it('produces header-safe dispositions and never offers an HTML/SVG attachment as an inline preview', () => {
    const f = fixture(), png = f.put('data', { filename: '目录/中文"(1).png' }), content = f.manager.openContent(png.assetId)
    expect(content.safeInline).toBe(true); expect(content.contentDisposition).toMatch(/^inline; filename="[\w. -]+"; filename\*=UTF-8''%/u)
    expect(content.contentDisposition).not.toContain('目录'); expect(content.contentDisposition).toContain('%22%281%29')
    for (const filename of ['unsafe.svg','unsafe.HTML']) {
      const c = f.manager.openContent(f.put('data', { filename, mimeType: 'image/png' }).assetId)
      expect(c.safeInline).toBe(false); expect(c.contentDisposition).toMatch(/^attachment;/u)
    }
    expect(() => f.put('x',{ filename: 'a.txt\r\nX-Header: injected' })).toThrow('filename')
  })
  it('treats credential, environment and private key filenames as sensitive regardless of path or case', () => {
    for (const name of ['.env','.env.local','prod.env','private.PEM','key.p12','archive.PFX','tls.key','id_rsa','C:\\keys\\ID_ED25519',
      '/private/credentials.json','.git-credentials','client_secret_123.json','secret.yaml','.npmrc']) expect(isSensitiveAssetFilename(name),name).toBe(true)
    for (const name of ['figure.png','report.pdf','data.csv','envoy.md','monkey.txt','identity.md']) expect(isSensitiveAssetFilename(name),name).toBe(false)
  })
})

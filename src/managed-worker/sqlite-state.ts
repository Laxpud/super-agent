import { chmodSync, constants, copyFileSync, lstatSync, mkdtempSync, renameSync, rmdirSync, unlinkSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { atomicJson, syncPath } from '../studio/self-update-files.ts'

export const V1_TABLES = [
  'studio_bot', 'studio_project', 'studio_project_leader', 'studio_session', 'studio_task', 'studio_task_execution',
  'studio_project_archive', 'studio_preference', 'studio_host_run',
  'agent_studio_assistant', 'agent_studio_settings', 'agent_studio_message', 'agent_studio_parallel_turn', 'agent_studio_route_control',
  'agent_studio_session', 'agent_studio_pending', 'agent_studio_feishu_binding', 'agent_studio_feishu_outbox',
] as const
export const V2_TABLES = [...V1_TABLES, 'studio_project_forward', 'studio_project_forward_notice'] as const
export const CURRENT_STUDIO_VERSION = 2
const sqliteSidecars = ['-wal', '-shm', '-journal'] as const

/** 只验证约定的现役图；迁移保存的只读旧表允许保留已知的不完整外键。 */
export function validateForeignKeys(db: DatabaseSync, tables: readonly string[], subject: string): void {
  for (const table of tables) {
    if (db.prepare(`PRAGMA foreign_key_check("${table.replaceAll('"', '""')}")`).get()) throw new Error(`${subject} failed foreign key validation: ${table}`)
  }
}

/** 完整验证独立备份、状态目录副本或脱离宿主探针读到的数据库版本。 */
export function validateStudioCopy(db: DatabaseSync): void {
  const integrity = db.prepare('PRAGMA quick_check').all()
  if (integrity.length !== 1 || integrity[0]?.quick_check !== 'ok') throw new Error('Studio database copy did not pass integrity checking')
  const version = db.prepare('PRAGMA user_version').get()?.user_version
  if (version !== CURRENT_STUDIO_VERSION) throw new Error(`Unsupported Studio database copy user_version: ${String(version)}`)
  validateForeignKeys(db, V2_TABLES, 'Studio database copy')
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'studio_schema_extension'").get()) return
  if (db.prepare("SELECT 1 FROM studio_schema_extension WHERE name = 'stage-a-1'").get()) {
    validateForeignKeys(db, ['studio_task_retry', 'studio_advisor_consultation'], 'Studio database copy')
  }
  // 旧 V2 副本仍可恢复；声明已升级的副本必须保留短号唯一约束。
  if (db.prepare("SELECT 1 FROM studio_schema_extension WHERE name = 'v2.1-1'").get()
    && !db.prepare(`SELECT 1 FROM pragma_index_list('studio_task') i WHERE i."unique" = 1 AND i.partial = 0
      AND (SELECT group_concat(name) FROM pragma_index_info(i.name)) = 'display_code'`).get()) {
    throw new Error('Studio database copy lacks a unique task display code index')
  }
}

/** 拒绝缺失或被替换为非普通文件的主库和 SQLite 旁文件；校验不依赖 DSH 宿主服务。 */
export function validateStudioDatabase(path: string, sealedRunId?: string): void {
  if (!lstatSync(path).isFile()) throw new Error('Missing Studio database')
  for (const suffix of sqliteSidecars) {
    const sidecar = lstatSync(path + suffix, { throwIfNoEntry: false })
    if (sidecar && !sidecar.isFile()) throw new Error('Invalid Studio SQLite sidecar')
  }
  using db = new DatabaseSync(path, { readOnly: true })
  validateStudioCopy(db)
  if (sealedRunId !== undefined) {
    const run = db.prepare('SELECT run_id, clean FROM studio_host_run WHERE singleton = 1').get()
    if (run?.run_id !== sealedRunId || run.clean !== 1) throw new Error('Studio database does not contain the sealed run')
  }
}

export function unlinkIfPresent(path: string): void {
  try { unlinkSync(path) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
}

/** 以零等待申请 SQLite 写锁，避免把宿主锁误当成独立 SQLite 连接不会写入的证明。 */
function excludeSqliteWriter(path: string): DatabaseSync {
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(path)
    db.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;')
    return db
  } catch (error) {
    db?.close()
    throw new Error('Studio SQLite is locked by another writer or its exclusive lock could not be acquired; no database was restored', { cause: error })
  }
}

/** 在宿主退出并受宿主互斥保护后，验证独立快照，再替换主库；原库和旁文件始终可从同文件系统的恢复目录找回。 */
export function restoreStudioDatabase(path: string, backupPath: string, sealedRunId: string, requireExclusive = false): string {
  const lookup = { throwIfNoEntry: false } as const
  const info = lstatSync(backupPath)
  if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) || info.nlink !== 1) throw new Error('Invalid Studio SQLite backup')
  if (sqliteSidecars.some(suffix => lstatSync(backupPath + suffix, lookup))) throw new Error('Studio backup must be standalone')
  validateStudioDatabase(backupPath, sealedRunId)
  const parent = dirname(path), originals = [path, ...sqliteSidecars.map(suffix => path + suffix)]
  const existing = (file: string) => {
    const stat = lstatSync(file, lookup)
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('Unsafe Studio SQLite file or sidecar')
    return !!stat
  }
  const hadDatabase = existing(path)
  originals.slice(1).forEach(existing)
  const recovery = mkdtempSync(join(parent, '.sqlite-recovery-')), staged = join(recovery, 'replacement.sqlite')
  const moved: string[] = []
  let exclusive: DatabaseSync | undefined, installed = false, committed = false, recovered = false
  const release = () => {
    if (!exclusive) return
    const db = exclusive; exclusive = undefined
    try { db.exec('ROLLBACK;') } finally { db.close() }
  }
  try {
    // 在原件搬移前准备并同步同文件系统的替换库和恢复清单；进程若中断，清单列出应在两处检查的文件。
    copyFileSync(backupPath, staged, constants.COPYFILE_EXCL)
    chmodSync(staged, 0o600)
    validateStudioDatabase(staged, sealedRunId)
    syncPath(staged)
    if (requireExclusive && hadDatabase) exclusive = excludeSqliteWriter(path)
    const files = originals.filter(existing)
    atomicJson(recovery, 'restore.json', { files: files.map(file => basename(file)) })
    syncPath(parent)
    for (const file of files) {
      renameSync(file, join(recovery, basename(file)))
      moved.push(file)
    }
    syncPath(recovery)
    renameSync(staged, path)
    installed = true
    // WAL 锁保持到旧主库及旁文件搬离；此时关闭旧连接不会在原路径上对原库执行 checkpoint。
    release()
    syncPath(parent)
    committed = true
    return recovery
  } catch (error) {
    try {
      release()
      if (installed) unlinkSync(path)
      for (const file of moved.reverse()) renameSync(join(recovery, basename(file)), file)
      if (installed || moved.length) { syncPath(recovery); syncPath(parent) }
      recovered = true
    } catch (recoveryError) {
      throw new AggregateError([error, recoveryError], `Studio SQLite restore could not be reverted; recover original files from ${recovery}`)
    }
    throw error
  } finally {
    if (!committed && recovered) {
      unlinkIfPresent(staged)
      unlinkIfPresent(join(recovery, 'restore.json'))
      rmdirSync(recovery)
    }
  }
}

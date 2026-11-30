import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { accessSync, chmodSync, closeSync, constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync,
  readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { lockSync } from 'proper-lockfile'
import { restoreStudioDatabase, validateStudioDatabase } from '../managed-worker/sqlite-state.ts'
import { clearDeadStudioHostLock, tryStudioStateGuard } from '../managed-worker/state-lock.ts'
import { BUILD_ID_PATTERN, RELEASE_ASSETS } from './build-info.ts'
import { isStudioLoopbackOrigin, probeStudioHealth } from './health.ts'
import { localProcessState, type LocalProcessIdentity } from './local-process.ts'
import { STUDIO_SELF_UPDATE_FAILURE_CODES, STUDIO_SELF_UPDATE_PHASES, type StudioHealthStatus, type StudioSelfUpdateRecord } from './protocol.ts'
import { minimalEnvironment, verifySource } from './self-update-build.ts'
import { assertStudioInstallOwner, atomicJson, canonicalDirectory, copyRelease, fingerprintPattern, lockStudioInstallRoot, overlaps, privateDirectory,
  readPrivateJson, releaseTarget, switchRelease, syncPath, updateIdPattern, validateReloadCommand, verifyRelease, within } from './self-update-files.ts'
import { updateRecordView } from './self-update-ledger.ts'
import { confirmStudioDirectory, STUDIO_DB } from './settings-directory.ts'
import type { StudioSelfUpdateConfig } from './settings-protocol.ts'

const studioRows = ['agent-studio-managed-worker', 'agent-studio-managed-worker-preset', 'agent-studio-assistant-preset', 'agent-studio-leader-preset'] as const
const hostId = studioRows[0]
const retiredKeys = ['guiDocumentInbox', 'documentContinuations', 'advisor', 'memory', 'feishuDocumentInbox', 'feishuTextInbox']
const runtimeDeps = ['@larksuiteoapi/node-sdk', 'proper-lockfile', 'zod']
const runtimePeers = ['@deepseek-ai/dsh-host-webserver', '@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-session', '@deepseek-ai/schemastery']
const profileNamePattern = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u
const packageNamePattern = /^(?:@[a-z\d_.-]+\/)?[a-z\d_-][a-z\d_.-]*$/u
const versionPattern = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[a-zA-Z\d-]+(?:\.[a-zA-Z\d-]+)*)?(?:\+[a-zA-Z\d-]+(?:\.[a-zA-Z\d-]+)*)?$/u
const releaseReceipt = '.studio-release.json'
const patchName = 'cordis.patch.yml'
const noEntry = { throwIfNoEntry: false } as const

type Mapping = Record<string, unknown>
type Patch = Mapping & { id?: string; insert?: Mapping[] }
type Receipt = { buildId: string; artifactFingerprint: string }
type Build = (repo: string, buildId: string, script: 'check' | 'build') => void
export interface StudioDeployDependencies {
  /** 测试可替换耗时的门禁执行；构建后的发布仍按生产规则验证。 */
  build?: Build
  progress?: (message: string) => void
}
export interface DeployProfileOptions { profile: string; dshHome?: string }
export interface DeployBootstrapOptions extends DeployProfileOptions {
  repo: string; installRoot: string; port: number; stateDir?: string; dshBin?: string; nodeBin?: string; skipCheck?: boolean; dryRun?: boolean
}
export interface DeployPackOptions { repo: string; outDir?: string; dshVersion?: string; stateDir?: string; skipBuild?: boolean }
export interface DeployRollbackOptions extends DeployProfileOptions { to: string; restoreDb?: boolean; yes?: boolean }

const mapping = (value: unknown): Mapping | undefined => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Mapping : undefined
const text = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined
const owns = (value: object, name: string) => Object.hasOwn(value, name)
const jsonFile = (path: string): Mapping => {
  if (!lstatSync(path).isFile()) throw new Error('Expected a regular JSON file')
  const value = mapping(JSON.parse(readFileSync(path, 'utf8')))
  if (!value) throw new Error('Expected a JSON object')
  return value
}

/** 检查未创建路径的最近现存祖先；拒绝符号链接和路径别名，避免通过不同拼写绕过隔离检查。 */
function absolutePath(path: string, label: string): string {
  if (!isAbsolute(path) || !path.isWellFormed() || /[\x00-\x1f\x7f]/u.test(path)) throw new Error(`${label} must be an absolute path`)
  const result = resolve(path)
  let parent = result
  while (!lstatSync(parent, noEntry)) parent = dirname(parent)
  if (realpathSync(parent) !== parent || !lstatSync(parent).isDirectory()) throw new Error(`${label} must be a canonical directory without symbolic links`)
  return result
}

function disjoint(installRoot: string, stateDir: string, dshHome: string, profileDir: string, repo: string): void {
  if ([stateDir, dshHome, profileDir, repo].some(path => overlaps(installRoot, path))) throw new Error('Install root must not overlap the repository, state directory, or DSH home/profile')
  if ([stateDir, dshHome].some(path => overlaps(repo, path))) throw new Error('Repository must not overlap the state directory or DSH home')
}

function checkedProfile(options: DeployProfileOptions) {
  if (!profileNamePattern.test(options.profile)) throw new Error('A valid explicit --profile is required')
  const dshHome = absolutePath(options.dshHome ?? (process.env.DSH_HOME || join(homedir(), '.dsh')), 'DSH home')
  const profileDir = join(dshHome, 'profiles', options.profile)
  if (!lstatSync(profileDir, noEntry)) throw new Error('DSH profile directory does not exist')
  canonicalDirectory(profileDir)
  const info = lstatSync(profileDir)
  if (info.uid !== process.getuid?.() || (info.mode & 0o022)) throw new Error('DSH profile directory must be owner controlled')
  return { profile: options.profile, dshHome, profileDir, patchPath: join(profileDir, patchName), packagePath: join(profileDir, 'package.json') }
}

function checkedRepository(path: string) {
  const repo = absolutePath(path, 'Studio repository')
  verifySource(repo)
  const git = (args: string[]) => execFileSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null',
    '-C', repo, ...args], { encoding: 'utf8', env: { ...minimalEnvironment(), GIT_CONFIG_NOSYSTEM: '1' }, stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000 }).trim()
  let sha: string
  try {
    if (git(['rev-parse', '--show-toplevel']) !== repo) throw new Error()
    sha = git(['rev-parse', '--verify', 'HEAD'])
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(sha)) throw new Error()
  } catch { throw new Error('Studio repository must be a Git worktree root with a valid HEAD') }
  return { repo, shortSha: sha.slice(0, 7), manifest: jsonFile(join(repo, 'package.json')) }
}

function executable(path: string) {
  if (!isAbsolute(path)) throw new Error('Executable override must be an absolute path')
  const real = realpathSync(path)
  if (!lstatSync(real).isFile()) throw new Error('Expected an executable file')
  accessSync(real, constants.X_OK)
  return real
}

function readPrefix(path: string, size: number): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW), buffer = Buffer.alloc(size)
  try { return buffer.subarray(0, readSync(fd, buffer)) } finally { closeSync(fd) }
}

function nodeBinary(path: string): string {
  const binary = executable(path)
  // Linux 托管重载要追踪真实 DSH PID，拒绝可能派生额外进程的 shell 包装器。
  if (process.platform === 'linux' && !readPrefix(binary, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) {
    throw new Error('Node binary must be a native executable, not a wrapper')
  }
  return binary
}

function dshScript(path: string): string {
  const script = executable(path)
  const firstLine = readPrefix(script, 256).toString('utf8').split('\n')[0] ?? ''
  const nodeShebang = /^#!\s*\/\S*\/(?:node(?:js)?|env\s+(?:-S\s+)?node(?:js)?)(?:\s|$)/u
  if (!/\.(?:c|m)?js$/u.test(script) || (firstLine.startsWith('#!') && !nodeShebang.test(firstLine))) {
    throw new Error('DSH binary must be a direct Node.js script, not a wrapper')
  }
  return script
}

interface DshInstall { root: string; script: string; version: string }
const dshName = '@deepseek-ai/dsh'
function installationAt(root: string): DshInstall {
  const physical = realpathSync(root), manifest = jsonFile(join(physical, 'package.json'))
  const version = text(manifest.version), bin = text(mapping(manifest.bin)?.dsh) ?? text(manifest.bin)
  if (manifest.name !== dshName || !version || !versionPattern.test(version) || !bin || !within(physical, resolve(physical, bin))) {
    throw new Error('Invalid DSH installation manifest')
  }
  const script = dshScript(resolve(physical, bin))
  if (!within(physical, script)) throw new Error('DSH binary leaves the installation directory')
  return { root: physical, script, version }
}

function installationOf(script: string): DshInstall | undefined {
  for (let parent = dirname(script); dirname(parent) !== parent; parent = dirname(parent)) {
    try { const install = installationAt(parent); if (install.script === script) return install } catch { /* wrapper 或中间目录不代表 DSH 安装。 */ }
  }
}

/** 不执行 PATH 上的 Desktop shell shim；仅使用已验证的安装清单和物理 JS 入口。 */
function findDsh(): DshInstall | undefined {
  const paths = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute)
  for (const binary of paths.map(path => join(path, 'dsh'))) {
    try { const install = installationOf(dshScript(binary)); if (install) return install } catch { /* 不运行或解释 shim。 */ }
  }
  for (const candidate of [process.env.DSH_INSTALL_DIR, join(dirname(process.execPath), '..', 'lib', 'node_modules', dshName),
    join(homedir(), '.local', 'share', 'dsh-tauri', 'dependencies', 'dsh', 'node_modules', dshName)]) {
    if (!candidate || !isAbsolute(candidate)) continue
    try { return installationAt(candidate) } catch { /* 尝试下一个已知安装位置。 */ }
  }
}

interface PatchCodec { parse(source: string): Patch[]; write(patches: Patch[]): string; rows(patches: Patch[]): Mapping[] }
/** 借用运行中 DSH 的 Include schema，读写 `!!js` 作为值而不求值；源码依赖可作为未安装 DSH 时的离线解析器。 */
async function patchCodec(installation: DshInstall | undefined): Promise<PatchCodec> {
  const req = createRequire(import.meta.url)
  const include = installation ? createRequire(join(installation.root, 'package.json')).resolve('@deepseek-ai/cordis-plugin-include')
    : createRequire(req.resolve('@deepseek-ai/cordis/package.json')).resolve('@deepseek-ai/cordis-plugin-include')
  const { entryListSchema: schema, applyEntryPatches } = await import(pathToFileURL(include).href) as {
    entryListSchema: unknown; applyEntryPatches(data: Mapping[], patches: Patch[], warn: () => void): Mapping[]
  }
  const yaml = createRequire(include)('js-yaml') as {
    load(source: string, options: { schema: unknown }): unknown
    dump(value: Patch[], options: { schema: unknown; lineWidth: number }): string
  }
  return {
    parse(source) {
      try {
        const value = yaml.load(source, { schema }) ?? []
        if (!Array.isArray(value) || !value.every(row => mapping(row) && (row.id === undefined || typeof row.id === 'string') &&
          (row.insert === undefined || (Array.isArray(row.insert) && row.insert.every(mapping))))) throw new Error()
        return value
      } catch { throw new Error('Invalid Cordis patch YAML (configuration values omitted)') }
    },
    write(patches) {
      try { return yaml.dump(patches, { schema, lineWidth: -1 }) }
      catch { throw new Error('Unable to serialize Cordis patch YAML (configuration values omitted)') }
    },
    rows(patches) {
      let warned = false
      const entries = applyEntryPatches([], patches, () => { warned = true })
      if (warned) throw new Error('Cordis Include reported a patch warning')
      return entries
    },
  }
}

function optionalFile(path: string): Buffer | undefined {
  const stat = lstatSync(path, noEntry)
  if (!stat) return
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4 * 1024 * 1024) throw new Error('Profile configuration must be a regular file')
  return readFileSync(path)
}

function studioTemplates(codec: PatchCodec, repo: string): Mapping[] {
  const entries = codec.rows(codec.parse(readFileSync(join(repo, patchName), 'utf8')))
  return studioRows.map(id => {
    const matches = entries.filter(row => row.id === id)
    if (matches.length !== 1 || !text(matches[0]?.name)) throw new Error('Repository patch is missing a unique Studio row')
    const row = { ...matches[0] }
    delete row.disabled
    return row
  })
}

/** 保留原来的非 Studio 行及顺序；将 Studio 的插入和后续覆盖收敛为独立插入，不依赖旧 bundle。 */
function readStudioRows(patches: Patch[]) {
  const rows = new Map<unknown, Mapping>()
  const isStudio = (id: unknown) => studioRows.some(studioId => studioId === id)
  const take = (row: Mapping) => {
    rows.set(row.id, { ...rows.get(row.id), ...row })
  }
  const retainInsert = (entries: Mapping[], stack = new Set<Mapping[]>()): Mapping[] => {
    if (stack.has(entries)) throw new Error('Cyclic Cordis entry list')
    const nextStack = new Set([...stack, entries])
    return entries.flatMap(row => {
      if (isStudio(row.id)) { take(row); return [] }
      if (row.group === true && Array.isArray(row.config) && row.config.every(mapping)) {
        const nested = retainInsert(row.config, nextStack)
        return [{ ...row, config: nested }]
      }
      return [row]
    })
  }
  const retained = patches.flatMap(patch => {
    if (patch.insert) {
      if (isStudio(patch.id)) throw new Error('Cannot take over a Studio row used as a Cordis insert group')
      const insert = retainInsert(patch.insert)
      return insert.length ? [{ ...patch, insert }] : []
    }
    if (isStudio(patch.id)) { take(patch); return [] }
    return [patch]
  })
  return { rows, retained }
}

function hostConfig(row: Mapping | undefined): Mapping {
  const config = mapping(row?.config)
  if (row?.config != null && (!config || owns(config, '__jsExpr'))) throw new Error('Studio Host config must be a YAML mapping')
  return config ?? {}
}

function configuredState(value: unknown, dshHome: string): string {
  if (value === undefined || value === null) return join(dshHome, 'agent-studio')
  if (mapping(value)?.__jsExpr === "dshHomePath('agent-studio')") return join(dshHome, 'agent-studio')
  if (typeof value !== 'string') throw new Error('Studio stateDir must be an absolute path (or pass --state-dir)')
  return value
}

function duplicateBundle(bytes: Buffer | undefined): boolean {
  if (!bytes) return false
  try {
    const pkg = mapping(JSON.parse(bytes.toString('utf8')))
    if (!pkg) throw new Error()
    const bundles = mapping(mapping(pkg.dsh)?.profile)?.bundles
    return owns(mapping(pkg.dependencies) ?? {}, 'agent-studio') || (Array.isArray(bundles) && bundles.includes('agent-studio'))
  } catch { throw new Error('Invalid profile package.json (configuration values omitted)') }
}

const unique = () => `${Date.now()}-${randomUUID().slice(0, 8)}`
const buildIdFor = (shortSha: string) => `studio-${shortSha}-${unique()}`
const defaultBuild: Build = (repo, buildId, script) => {
  // 只使用已安装依赖；完整门禁执行固定 argv，避免 pnpm 在执行子脚本前重装依赖。
  const commands = script === 'check' ? [['exec', 'tsc', '--noEmit'], ['exec', 'vitest', 'run'], ['exec', 'tsdown']] : [['build']]
  for (const args of commands) execFileSync('pnpm', ['--config.verify-deps-before-run=false', ...args], {
    cwd: repo, env: { ...process.env, AGENT_STUDIO_BUILD_ID: buildId }, stdio: ['ignore', 2, 2],
  })
}

function newBuild(repo: string, shortSha: string, script: 'check' | 'build', dependencies: StudioDeployDependencies) {
  const buildId = buildIdFor(shortSha)
  dependencies.progress?.(script === 'check' ? 'Running pnpm check.' : 'Running pnpm build (full checks skipped).')
  const build = dependencies.build ?? defaultBuild
  build(repo, buildId, script)
  return buildId
}

function buildIdIn(root: string): string {
  const client = join(root, 'studio-web/lib/client.js')
  if (realpathSync(client) !== client || !lstatSync(client).isFile()) throw new Error('Invalid Studio Web Client entry')
  const match = /^\/\* agent-studio-build:([^\r\n]*) \*\/\n/u.exec(readPrefix(client, 256).toString('utf8'))?.[1]
  if (!match || !BUILD_ID_PATTERN.test(match)) throw new Error('Studio Web Client has no valid build ID')
  return match
}

function release(root: string, known?: Receipt): Receipt {
  const receiptPath = join(root, releaseReceipt)
  const receipt = lstatSync(receiptPath, noEntry) ? readPrivateJson<Receipt | null>(receiptPath) : undefined
  const buildId = known?.buildId ?? receipt?.buildId ?? buildIdIn(root)
  const fingerprint = known?.artifactFingerprint ?? receipt?.artifactFingerprint
  if (receipt !== undefined && (!receipt || typeof receipt.buildId !== 'string' || !BUILD_ID_PATTERN.test(receipt.buildId) ||
    receipt.buildId !== buildId || typeof receipt.artifactFingerprint !== 'string' || !fingerprintPattern.test(receipt.artifactFingerprint) ||
    receipt.artifactFingerprint !== fingerprint)) throw new Error('Studio release receipt does not match the deployment')
  return { buildId, artifactFingerprint: verifyRelease(root, buildId, fingerprint) }
}

function fileTree(from: string, to: string, dirMode: number, fileMode: number, skipNodeModules = false): void {
  const stat = lstatSync(from)
  if (stat.isFile()) { copyFileSync(from, to, constants.COPYFILE_EXCL); chmodSync(to, fileMode); return }
  if (!stat.isDirectory()) throw new Error('Package tree must contain only regular files and directories')
  mkdirSync(to, { mode: dirMode })
  chmodSync(to, dirMode)
  for (const name of readdirSync(from)) {
    if (!skipNodeModules || name !== 'node_modules') fileTree(join(from, name), join(to, name), dirMode, fileMode, skipNodeModules)
  }
}

function runtimePins(manifest: Mapping): Record<string, string> {
  const dependencies = mapping(manifest.dependencies)
  return Object.fromEntries(runtimeDeps.map(name => {
    const version = text(dependencies?.[name])
    if (!version || !versionPattern.test(version)) throw new Error(`Unpinned runtime dependency ${name}`)
    return [name, version]
  }))
}

function packageRoot(from: string, name: string): string | undefined {
  if (!packageNamePattern.test(name) || name.split('/').some(part => part === '.' || part === '..' || part === '@.' || part === '@..')) {
    throw new Error('Invalid runtime dependency name')
  }
  for (const search of createRequire(join(from, 'package.json')).resolve.paths(name) ?? []) {
    const candidate = join(search, name)
    if (!lstatSync(join(candidate, 'package.json'), noEntry)) continue
    const physical = realpathSync(candidate)
    if (jsonFile(join(physical, 'package.json')).name === name) return physical
  }
}

/** 复制 pnpm 已解析的第三方依赖树；DSH peers 则指向同一 DSH 安装，保持宿主服务与标识符的模块身份。 */
function prepareRuntime(repo: string, installRoot: string, dsh: DshInstall | undefined): void {
  const target = join(installRoot, 'node_modules')
  const stage = mkdtempSync(join(installRoot, '.modules-'))
  const copy = (from: string, name: string, into: string, inherited: ReadonlyMap<string, string>, optional = false, expectedVersion?: string) => {
    const source = packageRoot(from, name)
    if (!source) {
      if (optional) return
      throw new Error(`Missing runtime dependency ${name}; run pnpm install in the trusted repository`)
    }
    if (inherited.get(name) === source) return
    const attrs = jsonFile(join(source, 'package.json')), out = join(into, name)
    if (expectedVersion !== undefined && attrs.version !== expectedVersion) throw new Error(`Runtime dependency ${name} does not match the repository pin`)
    privateDirectory(dirname(out))
    fileTree(source, out, 0o700, 0o600, true)
    const next = new Map([...inherited, [name, source]])
    const optionalDeps = mapping(attrs.optionalDependencies) ?? {}
    for (const dep of new Set([...Object.keys(mapping(attrs.dependencies) ?? {}), ...Object.keys(optionalDeps)])) {
      copy(source, dep, join(out, 'node_modules'), next, owns(optionalDeps, dep))
    }
  }
  try {
    for (const [name, version] of Object.entries(runtimePins(jsonFile(join(repo, 'package.json'))))) {
      copy(repo, name, stage, new Map(), false, version)
    }
    if (dsh) for (const name of runtimePeers) {
      const source = packageRoot(dsh.root, name)
      if (!source) throw new Error(`Installed DSH is missing runtime peer ${name}`)
      const link = join(stage, name)
      privateDirectory(dirname(link)); symlinkSync(source, link, 'dir')
    }
    if (lstatSync(target, noEntry)) {
      // 不替换既有共享依赖，以免中断仍加载旧发布的 Host。只接受与这次准备完全相同的依赖树。
      canonicalDirectory(target, true)
      if (treeHash(target) !== treeHash(stage)) throw new Error('Existing runtime dependencies differ; choose a fresh install root')
    } else { renameSync(stage, target); syncPath(installRoot) }
  } finally { rmSync(stage, { recursive: true, force: true }) }
}

function treeHash(root: string): string {
  const hash = createHash('sha256')
  function walk(dir: string): void {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name), stat = lstatSync(path)
      hash.update(JSON.stringify([relative(root, path), stat.mode & 0o777, stat.isDirectory() ? 'dir' : stat.isSymbolicLink() ? readlinkSync(path)
        : stat.isFile() ? createHash('sha256').update(readFileSync(path)).digest('hex') : 'invalid']) + '\n')
      if (stat.isDirectory()) walk(path)
    }
  }
  walk(root)
  return hash.digest('hex')
}

const sidecars = ['-wal', '-shm', '-journal']
function checkDatabasePaths(db: string): boolean {
  const stat = lstatSync(db, noEntry)
  for (const path of [db, ...sidecars.map(suffix => db + suffix)]) {
    const file = lstatSync(path, noEntry)
    if (file && (!file.isFile() || file.nlink !== 1)) throw new Error('Unsafe Studio SQLite file or sidecar')
  }
  return !!stat
}

/** SQLite 自己读取 WAL 一致性快照；不把仍在运行的主库文件当作可用备份。 */
async function snapshotDatabase(source: string, target: string): Promise<void> {
  if (!checkDatabasePaths(source)) return
  closeSync(openSync(target, 'wx', 0o600))
  using input = new DatabaseSync(source, { readOnly: true })
  await backup(input, target)
  {
    // SQLite backup 沿用源库的 WAL 标志；把独立备份转换为不需要旁文件的回滚日志模式。
    using copy = new DatabaseSync(target)
    if (copy.prepare('PRAGMA journal_mode=DELETE').get()?.journal_mode !== 'delete') throw new Error('Cannot make Studio SQLite backup standalone')
    const results = copy.prepare('PRAGMA quick_check').all()
    if (results.length !== 1 || results[0]?.quick_check !== 'ok') throw new Error('Studio SQLite backup failed integrity checking')
  }
  syncPath(target)
}

function selectRelease(installRoot: string, target: string, previous?: string): void {
  if (previous) { switchRelease(installRoot, target, previous); return }
  // 首次接管没有旧指针。symlink 本身原子创建目录项，且不会覆盖并发出现的 current。
  canonicalDirectory(target, true)
  canonicalDirectory(join(installRoot, 'releases'), true)
  if (dirname(target) !== join(installRoot, 'releases')) throw new Error('Studio release must be a direct child of releases')
  symlinkSync(relative(installRoot, target), join(installRoot, 'current'), 'dir')
  syncPath(installRoot)
}

function privateIfPresent(path: string): void {
  if (lstatSync(path, noEntry)) canonicalDirectory(path, true)
}

async function liveHost(stateDir: string): Promise<boolean> {
  if (await probeStudioHealth(stateDir, 1_500).catch(() => undefined)) return true
  return !!lstatSync(`${stateDir}.lock`, noEntry)
}

/** 接管前完成只读规划；构建、备份和安装校验均成功后，才将已验证的发布和配置交给 profile。 */
export async function bootstrapStudio(options: DeployBootstrapOptions, dependencies: StudioDeployDependencies = {}) {
  if (!Number.isSafeInteger(options.port) || options.port < 1 || options.port > 65_535) throw new Error('Port must be an integer between 1 and 65535')
  const profile = checkedProfile(options)
  const { repo, shortSha } = checkedRepository(options.repo)
  const installRoot = absolutePath(options.installRoot, 'Install root')
  const override = options.dshBin && dshScript(options.dshBin)
  const install = override ? installationOf(override) : findDsh()
  const script = override || install?.script
  if (!script) throw new Error('Cannot locate installed DSH Node.js entry; pass --dsh-bin with the absolute JS entry path')
  const executablePath = nodeBinary(options.nodeBin ?? process.execPath)
  const codec = await patchCodec(install ?? findDsh())
  const profileBytes = optionalFile(profile.patchPath), packageBytes = optionalFile(profile.packagePath)
  const { rows, retained } = readStudioRows(codec.parse(profileBytes?.toString('utf8') ?? ''))
  const config = { ...hostConfig(rows.get(hostId)) }
  const stateDir = absolutePath(options.stateDir ?? configuredState(config.stateDir, profile.dshHome), 'Studio state directory')
  disjoint(installRoot, stateDir, profile.dshHome, profile.profileDir, repo)
  if (Buffer.byteLength(join(stateDir, 'runtime', 'health.sock')) >= 104) throw new Error('Studio state directory is too long for the health socket')
  privateIfPresent(stateDir); privateIfPresent(installRoot); privateIfPresent(join(installRoot, 'releases'))
  privateIfPresent(join(installRoot, 'node_modules')); privateIfPresent(join(stateDir, 'deploy-backups'))
  const dbPath = join(stateDir, STUDIO_DB)
  checkDatabasePaths(dbPath)
  const directoryToken = text(config.studioDirectoryToken)
  if (directoryToken) confirmStudioDirectory(stateDir, directoryToken)
  if (lstatSync(installRoot, noEntry)) assertStudioInstallOwner(installRoot, stateDir)
  optionalCurrent(installRoot)
  const cwd = canonicalDirectory(realpathSync(text(config.studioCwd) || process.cwd()))
  const reloadCommand = { executable: executablePath, args: [script, '--profile', options.profile, '--host', '127.0.0.1', '--port', String(options.port), '--no-open'],
    cwd, dshHome: profile.dshHome, profileName: options.profile }
  validateReloadCommand(reloadCommand)
  const selfUpdate = { repoPath: repo, installRoot, healthTimeoutMs: 30_000, reloadCommand } satisfies StudioSelfUpdateConfig
  const entry = pathToFileURL(join(installRoot, 'current', 'studio-web', 'index.js')).href
  for (const key of retiredKeys) delete config[key]
  const enabled = studioTemplates(codec, repo).map(template => {
    const prior = rows.get(template.id)
    const row = { ...prior, ...template }
    delete row.disabled
    if (template.id === hostId) return { ...row, name: entry, config: { ...config, stateDir, selfUpdate } }
    return row
  })
  const rewritten = codec.write([...retained, { insert: enabled }])
  const warnings = duplicateBundle(packageBytes) ? ['Remove the old agent-studio bundle dependency before restarting to avoid duplicate Studio rows.'] : []
  const existingHost = await liveHost(stateDir)
  const plan = { profile: options.profile, profilePatch: profile.patchPath, entry, stateDir, selfUpdate, existingHost, warnings,
    build: options.skipCheck ? 'pnpm build (full checks skipped)' : 'pnpm check' }
  if (options.dryRun) return { ...plan, dryRun: true as const, actions: ['Build and verify release', 'Prepare runtime dependencies',
    'Back up SQLite and profile files', 'Claim install root and switch current', 'Write the profile patch without restarting DSH'] }

  const buildId = newBuild(repo, shortSha, options.skipCheck ? 'build' : 'check', dependencies)
  const sourceFingerprint = verifyRelease(repo, buildId)
  privateDirectory(stateDir)
  privateDirectory(installRoot)
  const unlock = lockStudioInstallRoot(installRoot, stateDir)
  const assertUnchanged = () => {
    canonicalDirectory(profile.profileDir)
    for (const [path, before] of [[profile.patchPath, profileBytes], [profile.packagePath, packageBytes]] as const) {
      const after = optionalFile(path)
      if (before ? !after?.equals(before) : after) throw new Error('Profile configuration changed during bootstrap; retry after reviewing the new configuration')
    }
  }
  try {
    assertUnchanged()
    const releases = privateDirectory(join(installRoot, 'releases'))
    const previous = optionalCurrent(installRoot)
    const releaseId = buildId, target = join(releases, releaseId)
    prepareRuntime(repo, installRoot, install)
    const artifactFingerprint = copyRelease(repo, target, buildId, sourceFingerprint)
    atomicJson(target, releaseReceipt, { buildId, artifactFingerprint })
    const backups = privateDirectory(join(stateDir, 'deploy-backups')), backupDir = join(backups, unique())
    const staging = mkdtempSync(join(backups, '.pending-'))
    try {
      assertUnchanged()
      if (profileBytes) writeFileSync(join(staging, patchName), profileBytes, { mode: 0o600, flag: 'wx', flush: true })
      if (packageBytes) writeFileSync(join(staging, 'package.json'), packageBytes, { mode: 0o600, flag: 'wx', flush: true })
      await snapshotDatabase(dbPath, join(staging, STUDIO_DB))
      syncPath(staging); renameSync(staging, backupDir); syncPath(backups)
    } finally { rmSync(staging, { recursive: true, force: true }) }
    const staged = join(profile.profileDir, `.${patchName}.${randomUUID()}`)
    writeFileSync(staged, rewritten, { mode: 0o600, flag: 'wx', flush: true })
    try {
      assertUnchanged()
      try {
        selectRelease(installRoot, target, previous)
        renameSync(staged, profile.patchPath)
      } catch (error) {
        if (lstatSync(join(installRoot, 'current'), noEntry) && releaseTarget(installRoot) === target) {
          if (previous) switchRelease(installRoot, previous, target)
          else { unlinkSync(join(installRoot, 'current')); syncPath(installRoot) }
        }
        throw error
      }
      syncPath(profile.profileDir)
    } finally { rmSync(staged, { force: true }) }
    return { ...plan, dryRun: false as const, releaseId, buildId, artifactFingerprint, backupDir }
  } finally { unlock() }
}

/** 归档保留完整运行资产，但仅挂载 Studio 四行；归档版本绑定同一构建和实际打包配置。 */
export async function packStudio(options: DeployPackOptions, dependencies: StudioDeployDependencies = {}) {
  const { repo, shortSha, manifest } = checkedRepository(options.repo)
  const installation = findDsh()
  const dshVersion = options.dshVersion ?? installation?.version
  if (!dshVersion || !versionPattern.test(dshVersion)) throw new Error('A valid DSH version is required; pass --dsh-version when DSH is not installed')
  const stateDir = options.stateDir === undefined ? { __jsExpr: "dshHomePath('agent-studio')" } : absolutePath(options.stateDir, 'Studio state directory')
  const output = absolutePath(options.outDir ?? join(repo, '.artifacts', `agent-studio-local-${shortSha}`), 'Output directory')
  if (RELEASE_ASSETS.some(name => within(join(repo, name), output))) throw new Error('Archive output must not be inside release assets')
  const codec = await patchCodec(installation)
  const templates = studioTemplates(codec, repo)
  const buildId = options.skipBuild ? buildIdIn(repo) : newBuild(repo, shortSha, 'build', dependencies)
  const sourceFingerprint = verifyRelease(repo, buildId)
  const patch = codec.write([{ insert: templates.map(row => row.id === hostId ? { ...row, config: { ...hostConfig(row), stateDir } } : row) }])
  const rows = codec.rows(codec.parse(patch))
  if (rows.length !== studioRows.length || rows.some((row, index) => row.id !== studioRows[index] || row.disabled)) {
    throw new Error('Expected four enabled Studio rows and zero Cordis Include warnings')
  }
  const scope = mapping(manifest.peerDependencies)
  const peers = Object.fromEntries(runtimePeers.map(name => {
    if (name.startsWith('@deepseek-ai/dsh-')) return [name, dshVersion]
    const installed = installation && packageRoot(installation.root, name)
    return [name, (installed && text(jsonFile(join(installed, 'package.json')).version)) || text(scope?.[name]) || '*']
  }))
  const packedManifest = { name: 'agent-studio', private: true, license: manifest.license, type: 'module',
    description: 'Agent Studio for single-owner DSH Web profiles.', engines: { node: mapping(manifest.engines)?.node, dsh: dshVersion },
    exports: { './package.json': './package.json', './managed-worker': './lib/managed-worker.js', './locale/*.json': './locale/*.json', './icon': './studio-web/icon.svg' },
    files: [...RELEASE_ASSETS, 'README.md', 'LICENSE'], dsh: { bundle: { patch: './cordis.patch.yml' }, manifestVersion: 1 },
    dependencies: runtimePins(manifest), peerDependencies: peers,
  }
  mkdirSync(output, { recursive: true })
  canonicalDirectory(output)
  const stage = mkdtempSync(join(output, '.studio-pack-'))
  try {
    const root = join(stage, 'package')
    mkdirSync(root, { mode: 0o755 }); chmodSync(root, 0o755)
    for (const asset of [...RELEASE_ASSETS, 'README.md', 'LICENSE']) fileTree(join(repo, asset), join(root, asset), 0o755, 0o644)
    verifyRelease(root, buildId, sourceFingerprint)
    const hash = createHash('sha256').update(JSON.stringify([sourceFingerprint, patch, packedManifest]))
    for (const file of ['README.md', 'LICENSE']) hash.update(createHash('sha256').update(readFileSync(join(root, file))).digest())
    const version = `0.1.0-local.g${shortSha}.h${hash.digest('hex').slice(0, 12)}`
    writeFileSync(join(root, patchName), patch)
    writeFileSync(join(root, 'package.json'), JSON.stringify({ ...packedManifest, version }, null, 2) + '\n')
    const artifactFingerprint = verifyRelease(root, buildId)
    const archive = join(output, `agent-studio-${version}.tgz`), stagedArchive = join(stage, 'studio.tgz')
    execFileSync('tar', ['-czf', stagedArchive, '--owner=0', '--group=0', '--numeric-owner', '--sort=name', '--mtime=@0', '-C', stage, 'package'],
      { env: minimalEnvironment(), stdio: ['ignore', 2, 2] })
    syncPath(stagedArchive)
    // 同名归档来自同一内容版本；rename 不会沿目标符号链接写入其他文件。
    renameSync(stagedArchive, archive)
    syncPath(output)
    return { archive, version, buildId, artifactFingerprint, dshVersion, rows: studioRows.length, warnings: 0 }
  } finally { rmSync(stage, { recursive: true, force: true }) }
}

async function profileConfiguration(options: DeployProfileOptions) {
  const profile = checkedProfile(options), codec = await patchCodec(findDsh())
  const { rows } = readStudioRows(codec.parse(optionalFile(profile.patchPath)?.toString('utf8') ?? ''))
  const host = rows.get(hostId)
  const config = hostConfig(host), update = mapping(config.selfUpdate)
  return { ...profile, host, config, update, stateDir: absolutePath(configuredState(config.stateDir, profile.dshHome), 'Studio state directory') }
}

function currentRelease(installRoot: string, stateDir: string) {
  const target = releaseTarget(installRoot), releaseId = basename(target)
  return { releaseId, path: target, ...release(target, updateReleaseIdentity(stateDir, releaseId)) }
}

const optionalCurrent = (installRoot: string) => lstatSync(join(installRoot, 'current'), noEntry) ? releaseTarget(installRoot) : undefined

function portFromRecipe(recipe: Mapping | undefined) {
  const args = recipe?.args
  if (!Array.isArray(args)) return undefined
  for (let index = 0; index < args.length; index++) {
    const arg = text(args[index])
    const port = arg === '--port' ? text(args[index + 1]) : arg?.startsWith('--port=') ? arg.slice(7) : undefined
    if (port && /^\d{1,5}$/u.test(port) && Number(port) >= 1 && Number(port) <= 65_535) return Number(port)
  }
}

// 状态只返回本地路径、无用户信息的回环 Origin 和协议允许字段；不能把任意配置、URL 或探针对象原样输出。
function safeLocation(value: unknown): string | null {
  const path = text(value)
  return path && isAbsolute(path) && !/[\x00-\x1f\x7f]/u.test(path) ? path : null
}
function safeEntry(value: unknown): string | null {
  const name = text(value)
  if (!name) return null
  try {
    if (name.startsWith('file:')) {
      const url = new URL(name)
      return !url.search && !url.hash && !url.username && !url.password && !url.host ? pathToFileURL(fileURLToPath(url)).href : null
    }
  } catch { return null }
  if (/^(?:\.\/)?(?:@[\w.-]+\/)?[\w.-]+(?:\/[\w.-]+)*$/u.test(name)) return name
  return safeLocation(name)
}

function readUpdate(stateDir: string, id: string) {
  if (!updateIdPattern.test(id)) throw new Error('Invalid Studio update ID')
  canonicalDirectory(join(stateDir, 'updates'), true)
  const dir = canonicalDirectory(join(stateDir, 'updates', id), true)
  const value = readPrivateJson<StudioSelfUpdateRecord>(join(dir, 'state.json'))
  if (value?.updateId !== id || !Number.isSafeInteger(value.updatedAt) || !STUDIO_SELF_UPDATE_PHASES.includes(value.phase)) {
    throw new Error('Invalid Studio update record')
  }
  return { dir, record: updateRecordView(value) }
}

function updateReleaseIdentity(stateDir: string, releaseId: string): Receipt | undefined {
  // 自更新控制器的发布目录以更新 ID 命名，账本中的批准指纹应优先于重新计算的磁盘指纹。
  const baseline = releaseId.endsWith('-baseline'), id = baseline ? releaseId.slice(0, -9) : releaseId
  if (!updateIdPattern.test(id) || !lstatSync(join(stateDir, 'updates', id), noEntry)) return
  const { record } = readUpdate(stateDir, id)
  const buildId = text(baseline ? record.baselineBuildId : record.candidateBuildId)
  const artifactFingerprint = text(baseline ? record.baselineFingerprint : record.candidateFingerprint)
  if (!buildId || !BUILD_ID_PATTERN.test(buildId) || !artifactFingerprint || !fingerprintPattern.test(artifactFingerprint)) {
    throw new Error('Update does not identify a verified release')
  }
  return { buildId, artifactFingerprint }
}

function latestUpdate(stateDir: string) {
  try {
    const updates = canonicalDirectory(join(stateDir, 'updates'), true)
    const records = readdirSync(updates).flatMap(id => {
      try { return [readUpdate(stateDir, id).record] } catch { return [] }
    })
    const record = records.sort((a, b) => b.updatedAt - a.updatedAt || b.updateId.localeCompare(a.updateId))[0]
    if (!record) return null
    const { updateId, phase, failureCode, logRef } = record
    return { updateId, phase, failureCode: failureCode && STUDIO_SELF_UPDATE_FAILURE_CODES.includes(failureCode) ? failureCode : null, logRef }
  } catch { return null }
}

function diskSqlite(stateDir: string) {
  // 只读主文件头而不打开 SQLite，避免查询状态时生成 WAL/SHM；有 WAL 时以宿主的报告为准。
  const db = join(stateDir, STUDIO_DB)
  try {
    if (!checkDatabasePaths(db)) return { exists: false, version: null }
    if (lstatSync(db + '-wal', noEntry)?.size) return { exists: true, version: null }
    const header = readPrefix(db, 64)
    return { exists: true, version: header.length === 64 && header.subarray(0, 16).toString('binary') === 'SQLite format 3\0' ? header.readUInt32BE(60) : null }
  } catch { return { exists: null, version: null } }
}

/** 只读状态汇总不读取凭据、日志正文或更新命令完整 argv。 */
export async function statusStudio(options: DeployProfileOptions) {
  const profile = await profileConfiguration(options)
  const installRoot = safeLocation(profile.update?.installRoot)
  const repoPath = safeLocation(profile.update?.repoPath)
  let current: (ReturnType<typeof currentRelease> & { verified: true }) | { verified: false } | null = null
  if (installRoot) {
    try {
      assertStudioInstallOwner(installRoot, profile.stateDir)
      current = { ...currentRelease(installRoot, profile.stateDir), verified: true }
    } catch { current = { verified: false } }
  }
  const value = await probeStudioHealth(profile.stateDir, 1_500).catch(() => undefined)
  const feishu: readonly StudioHealthStatus['feishu'][] = ['disabled', 'connecting', 'online', 'offline', 'identity-mismatch', 'credential-missing']
  const health = value ? { pid: Number.isSafeInteger(value.pid) && value.pid > 1 ? value.pid : null, ready: value.ready === true,
    ok: value.ok === true, configOk: value.configOk === true, phase: ['ready', 'starting', 'draining'].includes(value.phase) ? value.phase : null,
    buildId: typeof value.buildId === 'string' && BUILD_ID_PATTERN.test(value.buildId) ? value.buildId : null,
    artifactFingerprint: typeof value.artifactFingerprint === 'string' && fingerprintPattern.test(value.artifactFingerprint) ? value.artifactFingerprint : null,
    origin: isStudioLoopbackOrigin(value.origin) ? value.origin : null,
    sqlite: Number.isSafeInteger(value.sqlite?.version) ? { version: value.sqlite.version, ok: value.sqlite.ok === true } : null,
    feishu: feishu.includes(value.feishu) ? value.feishu : null } : null
  const backupsPath = join(profile.stateDir, 'deploy-backups')
  let backups: string[] = []
  try { backups = readdirSync(canonicalDirectory(backupsPath, true), { withFileTypes: true }).filter(entry => entry.isDirectory() && /^\d+-[a-f\d]{8}$/u.test(entry.name))
    .map(entry => entry.name).sort().reverse() } catch { /* 无已验证的备份目录。 */ }
  const sqlite = diskSqlite(profile.stateDir)
  return { profile: profile.profile, entry: safeEntry(profile.host?.name), enabled: !!profile.host && profile.host.disabled !== true, stateDir: profile.stateDir,
    selfUpdate: profile.update ? { repoPath, installRoot, port: portFromRecipe(mapping(profile.update.reloadCommand)) ?? null,
      healthTimeoutMs: typeof profile.update.healthTimeoutMs === 'number' && Number.isSafeInteger(profile.update.healthTimeoutMs)
        && profile.update.healthTimeoutMs >= 1 && profile.update.healthTimeoutMs <= 300_000 ? profile.update.healthTimeoutMs : null } : null,
    current, health, sqlite: { ...sqlite, version: health?.sqlite?.version ?? sqlite.version }, backups,
    latestUpdate: latestUpdate(profile.stateDir) }
}

function rollbackTarget(installRoot: string, stateDir: string, id: string, restoreDb: boolean) {
  if (!profileNamePattern.test(id)) throw new Error('Invalid rollback release or update ID')
  const direct = join(installRoot, 'releases', id)
  if (!restoreDb && lstatSync(direct, noEntry)) {
    return { source: canonicalDirectory(direct, true), ...release(direct, updateReleaseIdentity(stateDir, id)), update: undefined, database: undefined }
  }
  if (!updateIdPattern.test(id)) throw new Error(restoreDb ? 'Database restoration requires a Studio update ID' : 'Unknown Studio release or update ID')
  const { dir, record } = readUpdate(stateDir, id)
  const source = canonicalDirectory(join(dir, 'baseline'), true)
  if (!fingerprintPattern.test(record.baselineFingerprint)) throw new Error('Update has no verified baseline fingerprint')
  const identity = release(source, { buildId: record.baselineBuildId, artifactFingerprint: record.baselineFingerprint })
  if (!restoreDb) return { source, ...identity, update: id, database: undefined }
  const path = join(source, `${STUDIO_DB}.bak`)
  const seal = readPrivateJson<{ checkpointed?: boolean; runId?: string; sealedAt?: string }>(join(dir, 'seal.json'))
  const controller = readPrivateJson<{ runId?: string; stateDir?: string; installRoot?: string; record?: StudioSelfUpdateRecord }>(join(dir, 'controller.json'))
  if (seal?.checkpointed !== true || !seal.runId || !Number.isFinite(Date.parse(seal.sealedAt ?? '')) || seal.runId !== controller?.runId ||
    controller.stateDir !== stateDir || controller.installRoot !== installRoot || controller.record?.updateId !== id ||
    controller.record.baselineBuildId !== identity.buildId || controller.record.baselineFingerprint !== identity.artifactFingerprint) {
    throw new Error('Update SQLite backup lacks a matching seal receipt')
  }
  const info = lstatSync(path)
  if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) || info.nlink !== 1 ||
    sidecars.some(suffix => lstatSync(path + suffix, noEntry)) || !readPrefix(path, 20).subarray(18).equals(Buffer.from([1, 1]))) {
    // 备份必须已由控制器切换为 DELETE 日志模式；只读预览也不能打开可能生成 WAL 旁文件的主库。
    throw new Error('Studio SQLite backup is not a private standalone file')
  }
  validateStudioDatabase(path, seal.runId)
  return { source, ...identity, update: id, database: { path, runId: seal.runId } }
}

async function assertStopped(stateDir: string): Promise<void> {
  if (await probeStudioHealth(stateDir, 1_500).catch(() => undefined)) throw new Error('Studio Host is still running; stop it before restoring SQLite')
  const runtime = join(stateDir, 'runtime'), ownerPath = join(runtime, 'host-lock.json')
  privateIfPresent(runtime)
  if (lstatSync(ownerPath, noEntry) && localProcessState(readPrivateJson<LocalProcessIdentity>(ownerPath)) !== 'gone') {
    throw new Error('Studio Host is running or its exit cannot be confirmed; SQLite was not restored')
  }
  if (lstatSync(`${stateDir}.lock`, noEntry) && !lstatSync(ownerPath, noEntry)) {
    throw new Error('Studio Host lock has no verifiable owner; SQLite was not restored')
  }
}

/** 应急回滚默认只核验。需要替换 SQLite 时同时持有安装锁、宿主内核锁与旧宿主兼容锁。 */
export async function rollbackStudio(options: DeployRollbackOptions) {
  const profile = await profileConfiguration(options)
  const root = text(profile.update?.installRoot), repoPath = text(profile.update?.repoPath)
  if (!root || !repoPath) throw new Error('Profile has no managed Studio deployment')
  const installRoot = absolutePath(root, 'Install root'), repo = absolutePath(repoPath, 'Studio repository')
  const { stateDir } = profile
  disjoint(installRoot, stateDir, profile.dshHome, profile.profileDir, repo)
  canonicalDirectory(stateDir, true)
  assertStudioInstallOwner(installRoot, stateDir)
  canonicalDirectory(join(installRoot, 'releases'), true)
  const previous = optionalCurrent(installRoot)
  const target = rollbackTarget(installRoot, stateDir, options.to, !!options.restoreDb)
  const releaseId = target.update ? `rollback-${unique()}` : basename(target.source)
  const result = { profile: options.profile, installRoot, previous: previous ? basename(previous) : null, releaseId, buildId: target.buildId,
    artifactFingerprint: target.artifactFingerprint, restoreDb: !!options.restoreDb, dryRun: !options.yes }
  if (!options.yes) return result
  if (target.database) await assertStopped(stateDir)
  const unlock = lockStudioInstallRoot(installRoot, stateDir)
  let guard: (() => void) | undefined, stateUnlock: (() => void) | undefined
  try {
    if (optionalCurrent(installRoot) !== previous) throw new Error('Studio current changed after rollback verification')
    if (target.database) {
      guard = tryStudioStateGuard(stateDir)
      if (!guard) throw new Error('Studio Host is still running or starting; SQLite was not restored')
      await assertStopped(stateDir)
      clearDeadStudioHostLock(stateDir)
      stateUnlock = lockSync(stateDir, { stale: Infinity, update: 10_000 })
    }
    const destination = target.update ? join(installRoot, 'releases', releaseId) : target.source
    if (target.update) {
      copyRelease(target.source, destination, target.buildId, target.artifactFingerprint)
      atomicJson(destination, releaseReceipt, { buildId: target.buildId, artifactFingerprint: target.artifactFingerprint })
    } else release(target.source, target)
    if (target.database) {
      const db = join(stateDir, STUDIO_DB)
      checkDatabasePaths(db)
      restoreStudioDatabase(db, target.database.path, target.database.runId)
    }
    if (destination !== previous) selectRelease(installRoot, destination, previous)
    return result
  } finally { try { stateUnlock?.() } finally { try { guard?.() } finally { unlock() } } }
}

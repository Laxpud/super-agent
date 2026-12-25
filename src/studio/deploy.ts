import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { accessSync, chmodSync, closeSync, constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync,
  readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { isIP } from 'node:net'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { lockSync } from 'proper-lockfile'
import satisfies from 'semver/functions/satisfies.js'
import studio from '../../package.json' with { type: 'json' }
import { restoreStudioDatabase, unlinkIfPresent, validateStudioDatabase } from '../managed-worker/sqlite-state.ts'
import { clearDeadStudioHostLock, tryStudioStateGuard } from '../managed-worker/state-lock.ts'
import { BUILD_ID_PATTERN, RELEASE_ASSETS } from './build-info.ts'
import { isStudioLoopbackOrigin, probeStudioHealth } from './health.ts'
import { STUDIO_RUNTIME_PEERS } from './host-runtime.ts'
import { localProcessState, type LocalProcessIdentity } from './local-process.ts'
import { STUDIO_SELF_UPDATE_FAILURE_CODES, STUDIO_SELF_UPDATE_PHASES, type StudioHealthStatus, type StudioSelfUpdateRecord } from './protocol.ts'
import { minimalEnvironment, verifySource } from './self-update-build.ts'
import { assertStudioInstallOwner, atomicJson, canonicalDirectory, copyRelease, directReleaseDirectory, fingerprintPattern, lockStudioInstallRoot, overlaps, privateDirectory,
  readPrivateJson, releaseTarget, switchRelease, syncPath, updateIdPattern, validateReloadCommand, verifyRelease, within } from './self-update-files.ts'
import { updateRecordView } from './self-update-ledger.ts'
import { confirmStudioDirectory, STUDIO_DB } from './settings-directory.ts'
import type { StudioSelfUpdateConfig } from './settings-protocol.ts'

const studioRows = ['agent-studio-managed-worker', 'agent-studio-managed-worker-preset', 'agent-studio-assistant-preset', 'agent-studio-leader-preset'] as const
const hostId = studioRows[0]
const retiredKeys = ['guiDocumentInbox', 'documentContinuations', 'advisor', 'memory', 'feishuDocumentInbox', 'feishuTextInbox']
const runtimeDeps = ['@larksuiteoapi/node-sdk', 'proper-lockfile', 'zod']
const runtimePeers = STUDIO_RUNTIME_PEERS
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
  repo: string; installRoot: string; port?: number; stateDir?: string; dshBin?: string; nodeBin?: string; skipCheck?: boolean; dryRun?: boolean
  removeBundle?: boolean; allowLivePatch?: boolean; remountHost?: boolean
}
export interface DeployPackOptions { repo: string; outDir?: string; dshVersion?: string; stateDir?: string; skipBuild?: boolean }
export interface DeployRollbackOptions extends DeployProfileOptions { to?: string; release?: string; update?: string; restoreDb?: boolean; yes?: boolean }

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

const dshHomePath = (override?: string) => absolutePath(override ?? (process.env.DSH_HOME || join(homedir(), '.dsh')), 'DSH home')

function checkedProfile(options: DeployProfileOptions) {
  if (!profileNamePattern.test(options.profile)) throw new Error('A valid explicit --profile is required')
  const dshHome = dshHomePath(options.dshHome)
  const profilesDir = join(dshHome, 'profiles'), profileDir = join(profilesDir, options.profile)
  if (!lstatSync(profileDir, noEntry)) throw new Error('DSH profile directory does not exist')
  canonicalDirectory(profileDir)
  const uid = process.getuid?.(), info = lstatSync(profileDir)
  const ownerOnly = (path: string) => {
    const parent = lstatSync(path)
    return parent.isDirectory() && parent.uid === uid && !(parent.mode & 0o077)
  }
  // DSH 在 umask 0002 下可创建组可写的 profile；只有不可被其他用户穿越的上级目录才能隔离它。
  if (info.uid !== uid || (info.mode & 0o002) || ((info.mode & 0o020) && ![dshHome, profilesDir].some(ownerOnly))) {
    throw new Error('DSH profile directory must be owner controlled')
  }
  return { profile: options.profile, dshHome, profileDir, patchPath: join(profileDir, patchName), packagePath: join(profileDir, 'package.json'),
    homePatchPath: join(dshHome, patchName) }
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

function nodeBinary(path: string): { path: string; version: string } {
  const binary = executable(path)
  // Linux 托管重载要追踪真实 DSH PID，拒绝可能派生额外进程的 shell 包装器。
  if (process.platform === 'linux' && !readPrefix(binary, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) {
    throw new Error('Node binary must be a native executable, not a wrapper')
  }
  const options: ExecFileSyncOptionsWithStringEncoding = { encoding: 'utf8', env: minimalEnvironment(), stdio: ['ignore', 'pipe', 'pipe'], timeout: 5_000, maxBuffer: 4096 }
  try {
    const version = execFileSync(binary, ['-v'], options).trim()
    if (satisfies(version, studio.engines.node) &&
      execFileSync(binary, ['-p', 'process.release.name'], options).trim() === 'node') return { path: binary, version }
  } catch { /* 不回显任意可执行文件的 stdout 或 stderr。 */ }
  throw new Error(`Node binary must satisfy Node.js ${studio.engines.node} and report a valid version with node -v`)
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

function assertRuntimePeers(install: DshInstall): void {
  const req = createRequire(install.script)
  for (const name of runtimePeers) {
    try {
      const root = packageRoot(install.root, name), entry = realpathSync(req.resolve(name))
      if (root && within(root, entry) && lstatSync(entry).isFile()) continue
    } catch { /* 仅报告允许列出的包名。 */ }
    throw new Error(`Installed DSH is missing a resolvable runtime peer: ${name}`)
  }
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
/** 借用目标 DSH 的 Include 解析器，读写 `!!js` 作为值而不求值；源码依赖可作为未安装 DSH 时的离线解析器。 */
async function patchCodec(installation: DshInstall | undefined): Promise<PatchCodec> {
  const req = createRequire(import.meta.url)
  let selectedInclude: string | undefined
  if (installation && satisfies(installation.version, studio.engines.dsh)) {
    try { selectedInclude = createRequire(installation.script).resolve('@deepseek-ai/cordis-plugin-include') }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND') throw error }
  }
  const include = selectedInclude ?? req.resolve('@deepseek-ai/cordis-plugin-include')
  const { parseEntryYaml, stringifyEntryYaml, applyEntryPatches } = await import(pathToFileURL(include).href) as {
    parseEntryYaml(source: string): unknown
    stringifyEntryYaml(value: Patch[], options: { lineWidth: number }): string
    applyEntryPatches(data: Mapping[], patches: Patch[], warn: () => void): { data: Mapping[] }
  }
  if (typeof parseEntryYaml !== 'function' || typeof stringifyEntryYaml !== 'function') throw new Error('Studio requires Cordis Include 1.2 or newer')
  return {
    parse(source) {
      try {
        const value = parseEntryYaml(source) ?? []
        if (!Array.isArray(value) || !value.every(row => mapping(row) && (row.id === undefined || typeof row.id === 'string') &&
          (row.insert === undefined || (Array.isArray(row.insert) && row.insert.every(mapping))))) throw new Error()
        return value
      } catch { throw new Error('Invalid Cordis patch YAML (configuration values omitted)') }
    },
    write(patches) {
      try { return stringifyEntryYaml(patches, { lineWidth: -1 }) }
      catch { throw new Error('Unable to serialize Cordis patch YAML (configuration values omitted)') }
    },
    rows(patches) {
      let warned = false
      const { data: entries } = applyEntryPatches([], patches, () => { warned = true })
      if (warned) throw new Error('Cordis Include reported a patch warning')
      return entries
    },
  }
}

function optionalFile(path: string, kind: 'profile' | 'bundle' = 'profile'): Buffer | undefined {
  const stat = lstatSync(path, noEntry)
  if (!stat) return
  if (!stat.isFile() || stat.nlink < 1 || (kind === 'profile' && stat.nlink !== 1) || stat.size > 4 * 1024 * 1024) {
    throw new Error(kind === 'profile' ? 'Profile configuration must be a regular file' : 'Installed agent-studio bundle patch must be a regular file no larger than 4 MiB')
  }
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
function studioId(id: unknown) {
  return studioRows.find(role => id === role || id === `include:${role}`)
}

/** 按 DSH 层顺序收集同一角色，后置行替换提供的字段（包括整份 config）；保留非 Studio 条目及顺序。 */
function readStudioRows(patches: Patch[], initial = new Map<string, Mapping>()) {
  const rows = new Map(initial), counts = new Map<string, number>()
  const take = (row: Mapping) => {
    const role = studioId(row.id)
    const id = role ?? (row.id === 'webserver' || row.id === 'include:webserver' ? 'webserver' : undefined)
    if (!id) return false
    counts.set(id, (counts.get(id) ?? 0) + 1)
    rows.set(id, { ...rows.get(id), ...row, id })
    return !!role
  }
  const retainInsert = (entries: Mapping[], stack = new Set<Mapping[]>()): Mapping[] => {
    if (stack.has(entries)) throw new Error('Cyclic Cordis entry list')
    const nextStack = new Set([...stack, entries])
    return entries.flatMap(row => {
      if (take(row)) return []
      if (row.group === true && Array.isArray(row.config) && row.config.every(mapping)) {
        return [{ ...row, config: retainInsert(row.config, nextStack) }]
      }
      return [row]
    })
  }
  const retained = patches.flatMap(patch => {
    if (patch.insert) {
      if (studioId(patch.id)) throw new Error('Cannot take over a Studio row used as a Cordis insert group')
      const insert = retainInsert(patch.insert)
      return insert.length || !patch.insert.length ? [{ ...patch, insert }] : []
    }
    return take(patch) ? [] : [patch]
  })
  return { rows, counts, retained }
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

function profileBundle(bytes: Buffer | undefined) {
  if (!bytes) return { detected: false, active: false, rewritten: undefined }
  try {
    const pkg = mapping(JSON.parse(bytes.toString('utf8')))
    if (!pkg) throw new Error()
    const dependencies = mapping(pkg.dependencies), profile = mapping(mapping(pkg.dsh)?.profile), bundles = profile?.bundles
    const active = Array.isArray(bundles) && bundles.includes('agent-studio')
    const detected = active || owns(dependencies ?? {}, 'agent-studio')
    if (!detected) return { detected, active, rewritten: undefined }
    if (dependencies) delete dependencies['agent-studio']
    if (profile && Array.isArray(bundles)) profile.bundles = bundles.filter(bundle => bundle !== 'agent-studio')
    return { detected, active, rewritten: JSON.stringify(pkg, null, 2) + '\n' }
  } catch { throw new Error('Invalid profile package.json (configuration values omitted)') }
}

function installedStudioPatches(profileDir: string, install: DshInstall | undefined, codec: PatchCodec): Patch[] {
  const root = (install && packageRoot(install.root, 'agent-studio')) ?? packageRoot(profileDir, 'agent-studio')
  if (!root) return []
  const patch = mapping(mapping(jsonFile(join(root, 'package.json')).dsh)?.bundle)?.patch
  return (Array.isArray(patch) ? patch : [patch]).flatMap(value => {
    if (typeof value !== 'string') return []
    const file = resolve(root, value)
    if (!within(root, file) || realpathSync(file) !== file) throw new Error('Installed agent-studio bundle patch must be inside its package')
    // 安装补丁只读解析；pnpm 可以把包文件硬链接到内容仓库，不能把它视同待写入的 profile 文件。
    return codec.parse(optionalFile(file, 'bundle')?.toString('utf8') ?? '')
  })
}

/** 以与 DSH 一致的次序读取 Studio bundle、profile 与全局覆盖；读写入口共用配置和来源判定。 */
async function inspectProfile(profile: ReturnType<typeof checkedProfile>, install: DshInstall | undefined) {
  const codec = await patchCodec(install)
  const profileBytes = optionalFile(profile.patchPath), packageBytes = optionalFile(profile.packagePath), homeBytes = optionalFile(profile.homePatchPath)
  const bundle = profileBundle(packageBytes)
  const bundled = bundle.active ? readStudioRows(installedStudioPatches(profile.profileDir, install, codec)).rows : undefined
  const local = readStudioRows(codec.parse(profileBytes?.toString('utf8') ?? ''), bundled)
  const home = readStudioRows(codec.parse(homeBytes?.toString('utf8') ?? ''), local.rows)
  const homeStudioConflict = studioRows.some(id => home.counts.has(id))
  const host = home.rows.get(hostId), webserver = home.rows.get('webserver')
  const config = hostConfig(host), update = mapping(config.selfUpdate)
  return { ...profile, codec, profileBytes, packageBytes, homeBytes, bundle, homeStudioConflict, host, config, update, webserver,
    retained: local.retained, rows: home.rows }
}

function isolatedState(path: string, profileDir: string): string {
  const stateDir = absolutePath(path, 'Studio state directory')
  if (overlaps(stateDir, profileDir)) throw new Error('Studio state directory must not overlap the DSH profile directory')
  return stateDir
}

const validPort = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= 65_535
const defaultPort = 3080
function reconcileWebserver(row: Mapping | undefined, requested: number | undefined) {
  const config = mapping(row?.config) ?? {}
  if (row?.disabled === true || (row?.config != null && (!mapping(row.config) || owns(config, '__jsExpr')))) {
    throw new Error('Cannot verify the effective webserver configuration for loopback HTTP')
  }
  const host = config.host === undefined ? '127.0.0.1' : text(config.host)
  const bind = host && (isIP(host) === 6 ? `[${host}]` : host)
  if (!host || !bind || !isIP(host) || !isStudioLoopbackOrigin(new URL(`http://${bind}`).origin)) {
    throw new Error('webserver.host must be a loopback IP address for Studio managed reload')
  }
  if (['tls', 'ssl', 'https'].some(key => config[key] !== undefined && config[key] !== null && config[key] !== false)) {
    throw new Error('webserver TLS/SSL/HTTPS is incompatible with Studio managed reload, which requires loopback HTTP')
  }
  if (config.port !== undefined && !validPort(config.port)) throw new Error('webserver.port must be a fixed integer between 1 and 65535')
  if (requested !== undefined && config.port !== undefined && requested !== config.port) {
    throw new Error(`--port does not match webserver.port; pass --port ${config.port}`)
  }
  return { host, port: config.port ?? requested ?? defaultPort }
}

const unique = () => `${Date.now()}-${randomUUID().slice(0, 8)}`
const buildIdFor = (shortSha: string) => `studio-${shortSha}-${unique()}`
const buildEnvKeys = ['PATH', 'HOME', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'TMPDIR', 'LANG',
  'LC_ALL', 'LC_CTYPE', 'NODE_OPTIONS', 'PNPM_HOME', 'COREPACK_HOME', 'CI'] as const
const defaultBuild: Build = (repo, buildId, script) => {
  // 只使用已安装依赖；固定 argv 且不继承凭据等宿主环境变量，避免门禁意外接触部署环境。
  const env = { ...minimalEnvironment(), AGENT_STUDIO_BUILD_ID: buildId }
  const childEnv: NodeJS.ProcessEnv = env
  for (const key of buildEnvKeys) if (key !== 'PATH' && process.env[key] !== undefined) childEnv[key] = process.env[key]
  const commands = script === 'check' ? [['exec', 'tsc', '--noEmit'], ['exec', 'vitest', 'run'], ['exec', 'tsdown']] : [['build']]
  for (const args of commands) execFileSync('pnpm', ['--config.verify-deps-before-run=false', ...args], {
    cwd: repo, env: childEnv, stdio: ['ignore', 2, 2],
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

/** 复制 pnpm 已解析的第三方依赖树；不再写入静态 `@deepseek-ai/*` 软链接，DSH peers 由入口钩子在运行时动态绑定到当前宿主。 */
function prepareRuntime(repo: string, installRoot: string, hostStopped: boolean): void {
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
    if (lstatSync(target, noEntry)) {
      canonicalDirectory(target, true)
      if (treeHash(target) === treeHash(stage)) return
      // 仅在宿主已确认停止时允许原地原子替换旧依赖树（例如清理遗留的静态 @deepseek-ai/* 软链接），以免中断运行中的 Host。
      if (!hostStopped) throw new Error('Existing runtime dependencies differ; stop the Host or choose a fresh install root')
      const backupTarget = join(installRoot, `.modules-old-${randomUUID()}`)
      let movedOld = false
      try {
        renameSync(target, backupTarget)
        movedOld = true
        renameSync(stage, target)
        syncPath(installRoot)
      } catch (error) {
        if (movedOld && !lstatSync(target, noEntry)) {
          try { renameSync(backupTarget, target); syncPath(installRoot) } catch { /* 保留旧目录备份供人工排查。 */ }
        }
        throw error
      }
      rmSync(backupTarget, { recursive: true, force: true })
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
  directReleaseDirectory(installRoot, target)
  symlinkSync(relative(installRoot, target), join(installRoot, 'current'), 'dir')
  syncPath(installRoot)
}

function privateIfPresent(path: string): void {
  if (lstatSync(path, noEntry)) canonicalDirectory(path, true)
}

/** socket 不可用时只读核对锁和进程身份；没有 PID 证据的残锁不能当作宿主已退出。 */
async function observeHost(stateDir: string) {
  const health = await probeStudioHealth(stateDir, 1_500).catch(() => undefined)
  if (health) return { health, state: 'running' as const }
  try {
    const runtime = join(stateDir, 'runtime'), ownerPath = join(runtime, 'host-lock.json')
    privateIfPresent(runtime)
    const lock = lstatSync(`${stateDir}.lock`, { ...noEntry, bigint: true })
    if (lstatSync(ownerPath, noEntry)) {
      const owner = readPrivateJson<LocalProcessIdentity & { dev?: string; ino?: string }>(ownerPath)
      if (localProcessState(owner) !== 'gone' || (lock && (!lock.isDirectory() || lock.uid !== BigInt(process.getuid!()) ||
        owner.dev !== String(lock.dev) || owner.ino !== String(lock.ino)))) return { state: 'unreachable' as const }
      return { state: 'stopped' as const }
    }
    if (lock || lstatSync(join(runtime, 'health.sock'), noEntry)) return { state: 'unreachable' as const }
  } catch { return { state: 'unreachable' as const } }
  return { state: 'stopped' as const }
}

const bundleConflict = 'The old agent-studio bundle is still listed in the profile package.json. Remove it with plugin_manager or dsh plugin, or pass --remove-bundle.'
const livePatchConflict = 'DSH HMR watches cordis.patch.yml and the Studio Host is running or its exit cannot be confirmed. Stop the Host (and remove any old npm bundle first) or explicitly pass --allow-live-patch.'

/** 只为显式跨根重挂载等待 HMR；不能把写入配置成功或旧实例仍在响应当成新代码已经加载。 */
async function waitForHost(stateDir: string, accept: (value: Awaited<ReturnType<typeof observeHost>>) => boolean, failure: string) {
  const deadline = performance.now() + 20_000
  do {
    if (accept(await observeHost(stateDir))) return
    await delay(250)
  } while (performance.now() < deadline)
  throw new Error(failure)
}

/** 接管前完成只读规划；构建、备份和安装校验均成功后，才将已验证的发布和配置交给 profile。 */
export async function bootstrapStudio(options: DeployBootstrapOptions, dependencies: StudioDeployDependencies = {}) {
  if (options.port !== undefined && !validPort(options.port)) throw new Error('Port must be an integer between 1 and 65535')
  const selectedProfile = checkedProfile(options)
  const override = options.dshBin === undefined ? undefined : dshScript(options.dshBin)
  const install = override ? installationOf(override) : findDsh()
  if (!install) throw new Error('Cannot locate an installed @deepseek-ai/dsh package whose bin maps to the entry; pass --dsh-bin with its absolute JS entry path')
  if (!satisfies(install.version, studio.engines.dsh)) throw new Error(`Studio requires DSH ${studio.engines.dsh}; found ${install.version}`)
  assertRuntimePeers(install)
  const node = nodeBinary(options.nodeBin ?? process.execPath)
  const profile = await inspectProfile(selectedProfile, install)
  if (profile.homeStudioConflict) throw new Error('DSH home cordis.patch.yml contains conflicting Studio rows; remove or migrate them before bootstrap (the home patch is read-only here)')
  const { codec, profileBytes, packageBytes, homeBytes, bundle, rows, retained } = profile
  const config = { ...profile.config }
  const previousState = isolatedState(configuredState(config.stateDir, profile.dshHome), profile.profileDir)
  const stateDir = isolatedState(options.stateDir ?? previousState, profile.profileDir)
  const { repo, shortSha } = checkedRepository(options.repo)
  const installRoot = absolutePath(options.installRoot, 'Install root')
  const { host, port } = reconcileWebserver(profile.webserver, options.port)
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
  const reloadCommand = { executable: node.path, args: [install.script, '--profile', options.profile, '--host', host, '--port', String(port), '--no-open'],
    cwd, dshHome: profile.dshHome, profileName: options.profile,
    // 未显式固定 --node-bin/--dsh-bin 时标记为跟随宿主运行时，避免以后升级 Node 小版本后启动失败。
    ...(options.nodeBin === undefined && options.dshBin === undefined ? { followHostRuntime: true } : {}) }
  validateReloadCommand(reloadCommand)
  const selfUpdate = { repoPath: repo, installRoot, healthTimeoutMs: 30_000, reloadCommand } satisfies StudioSelfUpdateConfig
  const entry = pathToFileURL(join(installRoot, 'current', 'studio-web', 'index.js')).href
  for (const key of retiredKeys) delete config[key]
  const enabled = studioTemplates(codec, repo).map(template => {
    const prior = rows.get(text(template.id) ?? '')
    const row = { ...prior, ...template }
    delete row.disabled
    if (template.id === hostId) return { ...row, name: entry, config: { ...config, stateDir, selfUpdate } }
    return row
  })
  const rewritten = codec.write([...retained, { insert: enabled }])
  const roundTrip = readStudioRows(codec.parse(rewritten))
  if (studioRows.some(id => roundTrip.counts.get(id) !== 1)) throw new Error('Expected exactly one row for each managed Studio role')

  const hostMayBeLive = async () => (await Promise.all([...new Set([stateDir, previousState])].map(observeHost))).some(result => result.state !== 'stopped')
  const existingHost = await hostMayBeLive(), npmBundleDetected = bundle.detected
  const replacementManifest = options.removeBundle ? bundle.rewritten : undefined
  const remount = options.remountHost === true
  const assertRemount = async () => {
    const live = await statusStudio(selectedProfile)
    if (!options.allowLivePatch || !profileBytes || bundle.detected || previousState !== stateDir || !live.enabled
      || !live.selfUpdate?.installRoot || live.selfUpdate.installRoot === installRoot || live.entry === entry
      || !live.current?.verified || !live.runningBuildMatchesCurrent || live.health?.artifactFingerprint !== live.current.artifactFingerprint
      || live.health.phase === 'draining' || !live.health.sqlite?.ok || live.health.origin !== `http://${host}:${port}`) {
      throw new Error('--remount-host requires --allow-live-patch, a running verified managed Host, a new install root and unchanged state and origin')
    }
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      if (db.prepare("SELECT 1 FROM studio_task WHERE status IN ('queued','running','waiting_approval') LIMIT 1").get()
        || db.prepare("SELECT 1 FROM agent_studio_message WHERE status IN ('queued','running') LIMIT 1").get()) {
        throw new Error('Studio has unfinished work; wait for idle before remounting')
      }
    } finally { db.close() }
  }
  if (remount) await assertRemount()
  const warnings = [...(npmBundleDetected && !replacementManifest ? [bundleConflict] : []), ...(existingHost && !options.allowLivePatch ? [livePatchConflict] : [])]
  const plan = { profile: options.profile, profilePatch: profile.patchPath, entry, stateDir, existingHost, npmBundleDetected,
    npmBundleRemovalPlanned: replacementManifest !== undefined, warnings, build: options.skipCheck ? 'pnpm build (full checks skipped)' : 'pnpm check',
    selfUpdate: { repoPath: repo, installRoot, healthTimeoutMs: selfUpdate.healthTimeoutMs,
      reload: { nodeVersion: node.version, dshVersion: install.version, profile: options.profile, port, host, configured: true as const } } }
  if (options.dryRun) return { ...plan, dryRun: true as const, actions: ['Build and verify release', 'Prepare runtime dependencies',
    'Back up SQLite and profile files', 'Claim install root and switch current', ...(replacementManifest ? ['Remove agent-studio from profile package.json'] : []),
    ...(remount ? ['Temporarily disable the Studio Host, wait for shutdown and verify the replacement build'] : ['Write the profile patch without restarting DSH'])] }
  if (warnings.length) throw new Error(warnings.join(' '))

  const buildId = newBuild(repo, shortSha, options.skipCheck ? 'build' : 'check', dependencies)
  const sourceFingerprint = verifyRelease(repo, buildId)
  privateDirectory(stateDir)
  privateDirectory(installRoot)
  const unlock = lockStudioInstallRoot(installRoot, stateDir)
  const assertUnchanged = (expectedPatch = profileBytes) => {
    checkedProfile(profile)
    for (const [path, before] of [[profile.patchPath, expectedPatch], [profile.packagePath, packageBytes], [profile.homePatchPath, homeBytes]] as const) {
      const after = optionalFile(path)
      if (before ? !after?.equals(before) : after) throw new Error('Profile configuration changed during bootstrap; retry after reviewing the new configuration')
    }
  }
  const assertNoLivePatch = async () => {
    if (!options.allowLivePatch && await hostMayBeLive()) throw new Error(livePatchConflict)
    assertUnchanged()
  }
  try {
    await assertNoLivePatch()
    const releases = privateDirectory(join(installRoot, 'releases'))
    const previous = optionalCurrent(installRoot)
    const releaseId = buildId, target = join(releases, releaseId)
    prepareRuntime(repo, installRoot, !existingHost)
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
    const paused = `${staged}.paused`, originalPatch = `${staged}.original`
    const stagedPackage = join(profile.profileDir, `.package.json.${randomUUID()}`), originalPackage = `${stagedPackage}.original`
    const stageOptions = { mode: 0o600, flag: 'wx', flush: true } as const
    try {
      writeFileSync(staged, rewritten, stageOptions)
      if (replacementManifest && packageBytes) {
        writeFileSync(stagedPackage, replacementManifest, stageOptions)
        writeFileSync(originalPackage, packageBytes, stageOptions)
      }
      await assertNoLivePatch()
      let packageChanged = false
      let pausedBytes: Buffer | undefined
      try {
        if (remount && profileBytes) {
          // RC.2 对同一行仅更新配置会保留旧模块。只暂停 Studio 行，等宿主释放库锁后再启用新入口。
          const disabled = enabled.map(row => row.id === hostId ? { ...row, disabled: true } : row)
          const bytes = Buffer.from(codec.write([...retained, { insert: disabled }]))
          writeFileSync(paused, bytes, stageOptions)
          writeFileSync(originalPatch, profileBytes, stageOptions)
          await assertRemount()
          assertUnchanged()
          renameSync(paused, profile.patchPath)
          pausedBytes = bytes
          syncPath(profile.profileDir)
          await waitForHost(stateDir, value => value.state === 'stopped' && !lstatSync(`${stateDir}.lock`, noEntry), 'Studio Host did not stop for remount')
          assertUnchanged(bytes)
        }
        selectRelease(installRoot, target, previous)
        if (replacementManifest) {
          // 先撤去旧 bundle，再发布 HMR 可能立即读取的 patch；避免任意时刻出现双重挂载。
          renameSync(stagedPackage, profile.packagePath)
          packageChanged = true
          syncPath(profile.profileDir)
        }
        renameSync(staged, profile.patchPath)
      } catch (error) {
        try {
          if (pausedBytes && optionalFile(profile.patchPath)?.equals(pausedBytes)) { renameSync(originalPatch, profile.patchPath); syncPath(profile.profileDir) }
          if (packageChanged) { renameSync(originalPackage, profile.packagePath); syncPath(profile.profileDir) }
        } finally {
          if (lstatSync(join(installRoot, 'current'), noEntry) && releaseTarget(installRoot) === target) {
            if (previous) switchRelease(installRoot, previous, target)
            else { unlinkSync(join(installRoot, 'current')); syncPath(installRoot) }
          }
        }
        throw error
      }
      syncPath(profile.profileDir)
    } finally { for (const path of [staged, stagedPackage, originalPackage, paused, originalPatch]) unlinkIfPresent(path) }
    if (remount) await waitForHost(stateDir, ({ health }) => health?.buildId === buildId && health.artifactFingerprint === artifactFingerprint,
      `Profile updated but Studio did not confirm the new build; check status and restart DSH if needed. Backup: ${backupDir}`)
    return { ...plan, dryRun: false as const, releaseId, buildId, artifactFingerprint, backupDir }
  } finally { unlock() }
}

/** 归档保留完整运行资产，但仅挂载 Studio 四行；归档版本绑定同一构建和实际打包配置。 */
export async function packStudio(options: DeployPackOptions, dependencies: StudioDeployDependencies = {}) {
  const { repo, shortSha, manifest } = checkedRepository(options.repo)
  const installation = findDsh()
  const dshVersion = options.dshVersion ?? installation?.version
  if (!dshVersion || !versionPattern.test(dshVersion)) throw new Error('A valid DSH version is required; pass --dsh-version when DSH is not installed')
  if (!satisfies(dshVersion, studio.engines.dsh)) throw new Error(`Studio requires DSH ${studio.engines.dsh}; found ${dshVersion}`)
  const stateDir = options.stateDir === undefined ? { __jsExpr: "dshHomePath('agent-studio')" } : absolutePath(options.stateDir, 'Studio state directory')
  const output = absolutePath(options.outDir ?? join(repo, '.artifacts', `agent-studio-local-${shortSha}`), 'Output directory')
  const home = dshHomePath(), profileDir = process.env.DSH_PROFILE_DIR
  if (overlaps(output, home) || (profileDir && isAbsolute(profileDir) && overlaps(output, absolutePath(profileDir, 'DSH profile directory')))) {
    throw new Error('Archive output must not overlap DSH home or the DSH profile directory')
  }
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
    const installed = installation?.version === dshVersion && packageRoot(installation.root, name)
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
  const profile = await inspectProfile(checkedProfile(options), findDsh())
  return { ...profile, stateDir: isolatedState(configuredState(profile.config.stateDir, profile.dshHome), profile.profileDir) }
}

function currentRelease(installRoot: string, stateDir: string) {
  const target = releaseTarget(installRoot), releaseId = basename(target)
  return { releaseId, path: target, ...release(target, updateReleaseIdentity(stateDir, releaseId)) }
}

const optionalCurrent = (installRoot: string) => lstatSync(join(installRoot, 'current'), noEntry) ? releaseTarget(installRoot) : undefined

function recipeFlag(recipe: Mapping | undefined, flag: '--port' | '--host') {
  const args = recipe?.args
  if (!Array.isArray(args)) return undefined
  let value: string | undefined
  for (let index = 0; index < args.length; index++) {
    const arg = text(args[index])
    if (arg === flag) value = text(args[++index])
    else if (arg?.startsWith(`${flag}=`)) value = arg.slice(flag.length + 1)
  }
  return value
}

function portFromRecipe(recipe: Mapping | undefined) {
  const port = recipeFlag(recipe, '--port')
  return port && /^\d{1,5}$/u.test(port) && validPort(Number(port)) ? Number(port) : null
}

const safeHost = (value: unknown): string | null => typeof value === 'string' && (isIP(value) || value === 'localhost') ? value : null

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
  const value = readPrivateJson<StudioSelfUpdateRecord & { previousReleaseId?: unknown; baselineReleaseId?: unknown }>(join(dir, 'state.json'))
  if (value?.updateId !== id || !Number.isSafeInteger(value.updatedAt) || !STUDIO_SELF_UPDATE_PHASES.includes(value.phase)) {
    throw new Error('Invalid Studio update record')
  }
  return { dir, record: updateRecordView(value), baselineReleaseId: value.baselineReleaseId ?? value.previousReleaseId }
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

function withReadOnlyDatabase<T>(path: string, read: (db: DatabaseSync) => T): T {
  const header = readPrefix(path, 100)
  if (header.length !== 100 || header.subarray(0, 16).toString('binary') !== 'SQLite format 3\0') throw new Error('Invalid Studio SQLite database')
  const hasWal = !!lstatSync(path + '-wal', noEntry)?.size
  if (hasWal && !lstatSync(path + '-shm', noEntry)) throw new Error('SQLite WAL cannot be inspected without creating a shared-memory sidecar')
  // 没有 WAL 或回滚日志时用 immutable 读取，防止 SQLite 在只读状态查询中创建任何旁文件。
  const uri = hasWal || lstatSync(path + '-journal', noEntry)?.size ? path : `${pathToFileURL(path).href}?immutable=1`
  using db = new DatabaseSync(uri, { readOnly: true })
  db.exec('PRAGMA busy_timeout = 0;')
  return read(db)
}

function diskSqlite(stateDir: string, health: { version: number; ok: boolean } | null | undefined) {
  const db = join(stateDir, STUDIO_DB)
  try {
    if (!checkDatabasePaths(db)) return { state: 'missing' as const, userVersion: null }
    const version = health?.ok ? health.version : withReadOnlyDatabase(db, reader => reader.prepare('PRAGMA user_version').get()?.user_version)
    if (typeof version === 'number' && Number.isSafeInteger(version)) return { state: 'readable' as const, userVersion: version }
  } catch { /* 不回显 SQLite 错误中的文件或 SQL 字段。 */ }
  return { state: 'unreadable' as const, userVersion: null }
}

function effectiveWebserver(profile: Awaited<ReturnType<typeof profileConfiguration>>, healthOrigin: string | null | undefined) {
  const config = mapping(profile.webserver?.config) ?? {}, recipe = mapping(profile.update?.reloadCommand)
  const origin = healthOrigin ? new URL(healthOrigin) : undefined
  const host = owns(config, 'host') ? safeHost(config.host) : safeHost(recipeFlag(recipe, '--host')) ?? safeHost(origin?.hostname.replace(/^\[|\]$/gu, ''))
  const port = owns(config, 'port') ? (validPort(config.port) ? config.port : null) : portFromRecipe(recipe) ?? (origin ? Number(origin.port || (origin.protocol === 'https:' ? 443 : 80)) : null)
  const tls = ['tls', 'ssl', 'https'].some(key => config[key] !== undefined && config[key] !== null && config[key] !== false)
  return { host, port, tls: tls || origin?.protocol === 'https:' }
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
  const observation = await observeHost(profile.stateDir), value = observation.health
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
  const sqlite = diskSqlite(profile.stateDir, health?.sqlite), webserver = effectiveWebserver(profile, health?.origin)
  const enabled = !!profile.host && profile.host.disabled !== true
  const hostState = observation.state === 'stopped' && !enabled ? 'disabled' : observation.state
  const runningBuildMatchesCurrent = current?.verified && health?.buildId
    ? health.buildId === current.buildId && (!health.artifactFingerprint || health.artifactFingerprint === current.artifactFingerprint) : null
  return { profile: profile.profile, entry: safeEntry(profile.host?.name), enabled, stateDir: profile.stateDir, hostState, runningBuildMatchesCurrent,
    npmBundleDetected: profile.bundle.detected, homeStudioConflict: profile.homeStudioConflict, webserver,
    selfUpdate: profile.update ? { repoPath, installRoot, port: webserver.port,
      healthTimeoutMs: typeof profile.update.healthTimeoutMs === 'number' && Number.isSafeInteger(profile.update.healthTimeoutMs)
        && profile.update.healthTimeoutMs >= 1 && profile.update.healthTimeoutMs <= 300_000 ? profile.update.healthTimeoutMs : null } : null,
    current, health, sqlite, backups, latestUpdate: latestUpdate(profile.stateDir) }
}

function ledgerUpdate(stateDir: string, id: string) {
  if (!updateIdPattern.test(id)) return
  if (lstatSync(join(stateDir, 'updates', id, 'state.json'), noEntry)) return readUpdate(stateDir, id)
  const path = join(stateDir, STUDIO_DB)
  if (!checkDatabasePaths(path)) return
  return withReadOnlyDatabase(path, db => {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'studio_self_update'").get()) return
    const json = db.prepare('SELECT record FROM studio_self_update WHERE update_id = ?').get(id)?.record
    if (typeof json !== 'string') return
    const value = JSON.parse(json) as StudioSelfUpdateRecord & { baselineReleaseId?: unknown; previousReleaseId?: unknown }
    if (value?.updateId !== id) throw new Error('Invalid Studio update ledger entry')
    return { dir: join(stateDir, 'updates', id), record: value, baselineReleaseId: value.baselineReleaseId ?? value.previousReleaseId }
  })
}

function sealedRollbackDatabase(installRoot: string, stateDir: string, id: string, identity: Receipt) {
  const dir = canonicalDirectory(join(stateDir, 'updates', id), true)
  const path = join(canonicalDirectory(join(dir, 'baseline'), true), `${STUDIO_DB}.bak`)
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
  return { path, runId: seal.runId }
}

function rollbackTarget(installRoot: string, stateDir: string, options: DeployRollbackOptions) {
  const choices = [options.to, options.release, options.update].filter(id => id !== undefined)
  if (choices.length !== 1) throw new Error('Select exactly one rollback target with --to, --release, or --update')
  const id = choices[0]!
  if (!profileNamePattern.test(id)) throw new Error('Invalid rollback release or update ID')
  if (options.release !== undefined && options.restoreDb) throw new Error('Database restoration requires an update ID, not --release')
  const direct = join(installRoot, 'releases', id), sibling = `${direct}-baseline`
  const siblingExists = !!lstatSync(sibling, noEntry)
  // --release 不查询 SQLite，以便数据库不可读时仍能应急选择指定发布。--to 必须先判定是否为更新，不能优先选择同名候选。
  const update = options.release === undefined ? ledgerUpdate(stateDir, id) : undefined
  if (!options.restoreDb && (options.release !== undefined || (options.update === undefined && !update && !siblingExists))) {
    const source = directReleaseDirectory(installRoot, direct)
    const possibleId = id.endsWith('-baseline') ? id.slice(0, -9) : id
    let expected: Receipt | undefined
    if (updateIdPattern.test(possibleId) && lstatSync(join(stateDir, 'updates', possibleId, 'state.json'), noEntry)) {
      const { record } = readUpdate(stateDir, possibleId), baseline = possibleId !== id
      const buildId = baseline ? record.baselineBuildId : record.candidateBuildId
      const artifactFingerprint = baseline ? record.baselineFingerprint : record.candidateFingerprint
      if (typeof buildId === 'string' && BUILD_ID_PATTERN.test(buildId) && typeof artifactFingerprint === 'string' && fingerprintPattern.test(artifactFingerprint)) {
        expected = { buildId, artifactFingerprint }
      }
    }
    return { source, ...release(source, expected), materialize: false, database: undefined }
  }
  if (options.restoreDb && !update) throw new Error('Database restoration requires a verified Studio update ID')
  const expected = update ? { buildId: update.record.baselineBuildId, artifactFingerprint: update.record.baselineFingerprint } : undefined
  if (expected && (!BUILD_ID_PATTERN.test(expected.buildId) || !fingerprintPattern.test(expected.artifactFingerprint))) {
    throw new Error('Update has no verified baseline identity')
  }
  const baselineId = update?.baselineReleaseId
  if (baselineId !== undefined && (typeof baselineId !== 'string' || !profileNamePattern.test(baselineId) || baselineId === id)) {
    throw new Error('Invalid baseline release ID in the update ledger')
  }
  let source: string, materialize = false
  if (typeof baselineId === 'string' || siblingExists) {
    source = directReleaseDirectory(installRoot, typeof baselineId === 'string' ? join(installRoot, 'releases', baselineId) : sibling)
  } else if (update) {
    // 旧版只在更新目录保存基线时，核验归档并复制到 releases 的新直接子目录后再切换。
    canonicalDirectory(join(stateDir, 'updates'), true)
    source = canonicalDirectory(join(update.dir, 'baseline'), true)
    materialize = true
  } else throw new Error('Unknown Studio update ID or no verified baseline release')
  const identity = release(source, expected)
  const database = options.restoreDb ? sealedRollbackDatabase(installRoot, stateDir, id, identity) : undefined
  return { source, ...identity, materialize, database }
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

function inspectCurrentPointer(installRoot: string) {
  const pointer = join(installRoot, 'current'), info = lstatSync(pointer, { ...noEntry, bigint: true })
  if (!info) return { identity: 'missing', kind: 'missing' as const, target: undefined }
  const identity = `${info.dev}:${info.ino}:${info.ctimeNs}:${info.mode}`
  if (info.isSymbolicLink()) {
    const link = readlinkSync(pointer)
    let target: string | undefined
    try { target = releaseTarget(installRoot) } catch { /* 回滚可以用已验证发布修复不可用的旧指针。 */ }
    return { identity: `${identity}:${link}`, kind: 'link' as const, target }
  }
  if (info.isFile() && info.nlink === 1n && info.uid === BigInt(process.getuid!()) && !(info.mode & 0o022n)) {
    return { identity, kind: 'file' as const, target: undefined }
  }
  throw new Error('Studio current is neither a symbolic link nor an owner-controlled regular file')
}

function repairCurrentPointer(installRoot: string, destination: string, previous: ReturnType<typeof inspectCurrentPointer>) {
  if (inspectCurrentPointer(installRoot).identity !== previous.identity) throw new Error('Studio current changed after rollback verification')
  if (previous.target || previous.kind === 'missing') { selectRelease(installRoot, destination, previous.target); return }
  directReleaseDirectory(installRoot, destination)
  const pointer = join(installRoot, 'current'), temporary = join(installRoot, `.current-${randomUUID()}`)
  const quarantine = previous.kind === 'file' ? join(installRoot, `.current-quarantine-${randomUUID()}`) : undefined
  try {
    if (quarantine) {
      copyFileSync(pointer, quarantine, constants.COPYFILE_EXCL)
      chmodSync(quarantine, 0o600); syncPath(quarantine); syncPath(installRoot)
    }
    symlinkSync(relative(installRoot, destination), temporary, 'dir')
    if (inspectCurrentPointer(installRoot).identity !== previous.identity) throw new Error('Studio current changed during repair')
    renameSync(temporary, pointer)
    syncPath(installRoot)
    return quarantine
  } finally { unlinkIfPresent(temporary) }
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
  const preview = inspectCurrentPointer(installRoot)
  const resultFor = (target: ReturnType<typeof rollbackTarget>, previous: ReturnType<typeof inspectCurrentPointer>) => ({
    profile: options.profile, installRoot, previous: previous.target ? basename(previous.target) : null,
    releaseId: target.materialize ? `rollback-${unique()}` : basename(target.source), buildId: target.buildId,
    artifactFingerprint: target.artifactFingerprint, restoreDb: !!options.restoreDb, dryRun: !options.yes,
  })
  if (!options.yes) return resultFor(rollbackTarget(installRoot, stateDir, options), preview)
  if (options.restoreDb) await assertStopped(stateDir)
  const unlock = lockStudioInstallRoot(installRoot, stateDir)
  let guard: (() => void) | undefined, stateUnlock: (() => void) | undefined
  try {
    const previous = inspectCurrentPointer(installRoot)
    if (previous.identity !== preview.identity) throw new Error('Studio current changed after rollback verification')
    const target = rollbackTarget(installRoot, stateDir, options), result = resultFor(target, previous)
    if (target.database) {
      guard = tryStudioStateGuard(stateDir)
      if (!guard) throw new Error('Studio Host is still running or starting; SQLite was not restored')
      await assertStopped(stateDir)
      clearDeadStudioHostLock(stateDir)
      stateUnlock = lockSync(stateDir, { stale: Infinity, update: 10_000 })
    }
    const destination = target.materialize ? join(installRoot, 'releases', result.releaseId) : target.source
    if (target.materialize) {
      copyRelease(target.source, destination, target.buildId, target.artifactFingerprint)
      atomicJson(destination, releaseReceipt, { buildId: target.buildId, artifactFingerprint: target.artifactFingerprint })
    } else release(directReleaseDirectory(installRoot, target.source), target)
    let recoveryBackupDir: string | undefined
    if (target.database) recoveryBackupDir = restoreStudioDatabase(join(stateDir, STUDIO_DB), target.database.path, target.database.runId, true)
    const currentQuarantinePath = destination === previous.target ? undefined : repairCurrentPointer(installRoot, destination, previous)
    return { ...result, recoveryBackupDir, currentQuarantinePath }
  } finally { try { stateUnlock?.() } finally { try { guard?.() } finally { unlock() } } }
}

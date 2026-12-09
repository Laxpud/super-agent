import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'

export interface WorkspaceIdentity { dev: number; ino: number }
export interface WorkspaceBinding extends WorkspaceIdentity { root: string }
export type WorkspaceTargetMode = 'read' | 'search' | 'create' | 'write' | 'dir'
export interface WorkspaceTargetOptions {
  mode: WorkspaceTargetMode
  protectedRoots: readonly string[]
  allowMissingDefaultRoot?: boolean
}
export interface WorkspaceDirectoryEntry { name: string; kind: 'file' | 'dir' | 'symlink' | 'external-symlink' }
export const WORKSPACE_LIST_LIMIT = 200

/** 区分格式或类型错误与访问边界违规，供工具守卫返回准确的拒绝代码。 */
export class WorkspacePathError extends Error {
  constructor(readonly code: 'STUDIO_WORKSPACE_INVALID' | 'STUDIO_OUTSIDE_WORKSPACE', message: string) { super(message) }
}

const invalid = (message: string) => new WorkspacePathError('STUDIO_WORKSPACE_INVALID', message)
const outside = (message: string) => new WorkspacePathError('STUDIO_OUTSIDE_WORKSPACE', message)
const missing = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'

function within(root: string, target: string): boolean {
  const rel = relative(root, target)
  return !isAbsolute(rel) && rel.split(sep)[0] !== '..'
}

/** 只采纳完整的绝对路径词元；文件可以指明所属项目，但不能据此把系统顶层目录当作工作区。 */
export function namesWorkspace(request: string, workspace: string): boolean {
  if (!request.isWellFormed() || request.includes('\0') || !isAbsolute(workspace) || parts(workspace).includes('..')) return false
  const quotes = new Map([['`', '`'], ['"', '"'], ["'", "'"], ['“', '”'], ['‘', '’'], ['「', '」'], ['『', '』']])
  // 保留已有目录（包括带空格的目录）在原文中的精确匹配。
  for (let from = 0; from < request.length; ) {
    const at = request.indexOf(workspace, from)
    if (at < 0) break
    const before = request.charAt(at - 1), after = request.charAt(at + workspace.length)
    if (before && quotes.get(before) === after || (!before || /[\s(（:：=,，。；;]/u.test(before)) && (!after || /[\s)）:：,，。；;]/u.test(after))) return true
    from = at + 1
  }
  // 尚未创建的文件按最近的真实祖先解析；断链或访问错误都不能用作授权。
  const canonical = (path: string): string => {
    const suffix: string[] = []
    for (let cursor = resolve(path); ; cursor = dirname(cursor)) {
      try { return join(realpathSync.native(cursor), ...suffix) }
      catch (error) {
        if (!missing(error) || existing(cursor) || cursor === dirname(cursor)) throw error
        suffix.unshift(parse(cursor).base)
      }
    }
  }
  let root: string
  try { assertPath(workspace); root = canonical(workspace) } catch { return false }
  if ([root, resolve(workspace)].some(p => parts(p.slice(parse(p).root.length)).length < 2)) return false
  const tokens = /`([^`\n]+)`|"([^"\n]+)"|'([^'\n]+)'|“([^”\n]+)”|‘([^’\n]+)’|「([^」\n]+)」|『([^』\n]+)』|(?:^|[\s(（:：=,，。；;])((?:[a-z]:[\\/]|\/)[^\s)）:：,，。；;`"'“”‘’「」『』]*)/giu
  for (const token of request.matchAll(tokens)) {
    const raw = token.slice(1).find(Boolean)
    if (!raw || !isAbsolute(raw) || parts(raw).includes('..')) continue
    try {
      assertPath(raw)
      const target = canonical(raw)
      if (target !== root && within(root, dirname(target))) return true
    } catch { /* 不可核实的路径不代表其工作区。 */ }
  }
  return false
}

function assertPath(value: string): void {
  if (typeof value !== 'string' || !value.trim() || !value.isWellFormed() || value.includes('\0')) {
    throw invalid('A non-empty, valid workspace path is required.')
  }
  if (/^~|^[\\/]{2}|^\\/u.test(value) || (process.platform !== 'win32' && /[\\]|^[A-Za-z]:/u.test(value))
    || (process.platform === 'win32' && /:/u.test(value.replace(/^[A-Za-z]:[\\/]/u, '')))) {
    throw outside('Home expansion, device and UNC paths are not allowed in a Studio workspace.')
  }
}

/** 同时保护宿主配置路径的词法拼写与物理位置；不存在的尾段仍保留在最近可解析的祖先下。 */
export function protectedHostRoots(stateDir: string, extra: string[] = []): readonly string[] {
  const home = homedir()
  const roots = new Set<string>()
  const configuredHome = process.env.DSH_HOME
  // 与 DSH 的目录解析一致：空白覆盖视为未设置，常见的用户家目录前缀在宿主侧展开。
  const dshHome = configuredHome === '~' ? home : configuredHome && /^~[\\/]/u.test(configuredHome)
    ? join(home, configuredHome.slice(2)) : configuredHome
  for (const input of [...['.ssh', '.aws', '.dsh', '.agents'].map(name => join(home, name)), '/etc/shadow', stateDir,
    ...(dshHome?.trim() ? [dshHome] : []), ...extra]) {
    const absolute = resolve(input)
    roots.add(absolute)
    const suffix: string[] = []
    for (let cursor = absolute; ; cursor = dirname(cursor)) {
      try { roots.add(join(realpathSync.native(cursor), ...suffix)); break }
      catch (error) {
        if (!missing(error) || dirname(cursor) === cursor) break
        suffix.unshift(parse(cursor).base)
      }
    }
  }
  return [...roots]
}

/** 该能力只由宿主从活动租约签发，不来自工具参数。保留完整保护清单以校验越界操作和材料读取。 */
export interface WorktreeScope { worktreePath: string; effectiveWorkspacePath: string; commonGitDir: string }
const worktreeScopes = new WeakMap<readonly string[], WorktreeScope>()
export function worktreeProtectedRoots(roots: readonly string[], scope: WorktreeScope): readonly string[] {
  const scoped = [...roots]
  worktreeScopes.set(scoped, scope)
  return scoped
}
export const worktreeScope = (roots: readonly string[]) => worktreeScopes.get(roots)
export function protectedTarget(root: string, target: string, roots: readonly string[]): boolean {
  const scope = worktreeScope(roots)
  return roots.some(host => within(host, target) && !(scope && root === scope.effectiveWorkspacePath
    && within(host, scope.worktreePath) && within(root, target)))
}
function assertContained(root: string, target: string, protectedRoots: readonly string[]): void {
  if (!within(root, target) || protectedTarget(root, target, protectedRoots)) {
    throw outside('The path is outside the authorized workspace or in a protected host location.')
  }
}

/** 只绑定现存目录；别名会规范化，但系统根、用户家目录与受保护路径不能被选为工作区。 */
export function canonicalizeWorkspaceRoot(input: string, protectedRoots: readonly string[]): WorkspaceBinding {
  assertPath(input)
  if (!isAbsolute(input)) throw invalid('Select an existing absolute directory on the Studio host.')
  try {
    const root = realpathSync.native(input)
    const home = homedir()
    let physicalHome = home
    try { physicalHome = realpathSync.native(home) }
    catch (error) { if (!missing(error)) throw error }
    if (dirname(root) === root || relative(home, root) === '' || relative(physicalHome, root) === '') {
      throw outside('The filesystem root or the user home directory cannot be a Studio workspace.')
    }
    assertContained(root, root, protectedRoots)
    assertContained(resolve(input), resolve(input), protectedRoots)
    const stat = statSync(root)
    if (!stat.isDirectory()) throw invalid('The Studio workspace must be a directory.')
    return { root, dev: stat.dev, ino: stat.ino }
  } catch (error) {
    if (error instanceof WorkspacePathError) throw error
    throw invalid('The Studio workspace must be an existing, accessible directory.')
  }
}

/** 检查原 Session 的物理根目录及设备/索引节点；替换目录或将其改为链接时立即失效。 */
export function verifyWorkspaceIdentity(root: string, expected?: WorkspaceIdentity): boolean {
  try {
    if (realpathSync.native(root) !== root) return false
    const stat = statSync(root)
    return stat.isDirectory() && (expected === undefined || (stat.dev === expected.dev && stat.ino === expected.ino))
  } catch { return false }
}

function existing(path: string) {
  try { return lstatSync(path) }
  catch (error) {
    if (missing(error)) return undefined
    throw invalid('The workspace path could not be inspected.')
  }
}

function physicalTarget(scope: string, path: string, protectedRoots: readonly string[]): string {
  let physical: string
  try { physical = realpathSync.native(path) }
  catch { throw invalid('The workspace target does not resolve to an existing path.') }
  assertContained(scope, physical, protectedRoots)
  return physical
}

function parts(path: string): string[] {
  return path.split(process.platform === 'win32' ? /[\\/]/u : '/').filter(Boolean)
}

/** 原生文件工具与搜索进程可能对 `..` 采用不同语义；只允许折返已确认的非链接目录。 */
function checkParentSegments(root: string, raw: string, protectedRoots: readonly string[]): void {
  const base = isAbsolute(raw) ? parse(raw).root : ''
  const segments = parts(raw.slice(base.length))
  if (segments.lastIndexOf('..') === -1) return
  if (base) {
    const prefix = parts(root.slice(parse(root).root.length))
    if (resolve(base, ...segments.slice(0, prefix.length)) !== root) throw outside('The path traverses outside the workspace.')
    segments.splice(0, prefix.length)
  }
  const lastParent = segments.lastIndexOf('..')
  let cursor = root
  // 对每个会被归一化消去的路径段做检查，否则 shell 和路径后端可能读到不同文件。
  for (const [i, segment] of segments.entries()) {
    cursor = resolve(cursor, segment)
    assertContained(root, cursor, protectedRoots)
    if (i < lastParent && !existing(cursor)?.isDirectory()) {
      throw outside('A parent path segment may only traverse real workspace directories.')
    }
  }
}

/** 验证词法范围和真实文件类型；允许创建缺失尾段，但不接受写路径中的任何符号链接。 */
export function resolveWorkspaceTarget(root: string, rawTarget: string | undefined, options: WorkspaceTargetOptions): string {
  const { mode, protectedRoots, allowMissingDefaultRoot } = options
  const raw = rawTarget === undefined && allowMissingDefaultRoot ? root : rawTarget
  if (raw === undefined) throw invalid('A workspace target path is required.')
  assertPath(raw)
  const candidate = resolve(root, raw)
  assertContained(root, candidate, protectedRoots)
  if (!verifyWorkspaceIdentity(root)) throw outside('The workspace directory has changed or is unavailable.')
  checkParentSegments(root, raw, protectedRoots)
  if (worktreeScope(protectedRoots)?.effectiveWorkspacePath === root) {
    // Git 管理指针只能由宿主创建和删除；拒绝多链接文件，不能把控制面文件别名当作任务文件。
    const entry = existing(candidate)
    if (parts(relative(root, candidate)).includes('.git') || entry?.isFile() && entry.nlink !== 1) throw outside('Protected worktree metadata or aliased file.')
  }

  if (mode === 'create' || mode === 'write') {
    const segments = parts(relative(root, candidate))
    if (!segments.length) throw invalid('The workspace directory itself is not writable as a file.')
    let cursor = root
    for (const [i, segment] of segments.entries()) {
      const parent = cursor
      cursor = join(parent, segment)
      assertContained(root, cursor, protectedRoots)
      const stat = existing(cursor)
      if (!stat) {
        if (mode === 'write') throw invalid('The target file to edit must already exist.')
        physicalTarget(root, parent, protectedRoots)
        return candidate
      }
      if (stat.isSymbolicLink()) throw outside('Writing through a symbolic link is not allowed in a Studio workspace.')
      if (i + 1 < segments.length ? !stat.isDirectory() : !stat.isFile()) {
        throw invalid('A writable workspace target must be a regular file beneath real directories.')
      }
    }
    return physicalTarget(root, candidate, protectedRoots)
  }

  // 检查每个词法前缀，避免链接先借道受保护树或工作区外、再由下级链接返回工作区。
  let cursor = root
  for (const segment of parts(relative(root, candidate))) {
    cursor = join(cursor, segment)
    assertContained(root, cursor, protectedRoots)
    if (existing(cursor)?.isSymbolicLink()) physicalTarget(root, cursor, protectedRoots)
  }
  const entry = existing(candidate)
  if (!entry) throw invalid('The workspace target must already exist.')
  if (!entry.isFile() && !entry.isDirectory() && !entry.isSymbolicLink()) throw invalid('Special files are not allowed in a Studio workspace.')
  const physical = physicalTarget(root, candidate, protectedRoots)
  const stat = existing(physical)
  if (worktreeScope(protectedRoots)?.effectiveWorkspacePath === root && (parts(relative(root, physical)).includes('.git') || stat?.isFile() && stat.nlink !== 1)) {
    throw outside('Protected worktree metadata or aliased file.')
  }
  if (mode === 'read' && !stat?.isFile() || mode === 'dir' && !stat?.isDirectory()
    || mode === 'search' && !stat?.isFile() && !stat?.isDirectory()) {
    throw invalid(mode === 'read' ? 'The workspace target must be a regular file.' : mode === 'dir'
      ? 'The workspace target must be a directory.' : 'The search target must be a regular file or directory.')
  }
  // 原生搜索会递归访问目标子目录，不能仅核验搜索起点再让它扫过受保护的子树。
  if (mode === 'search' && stat?.isDirectory()) assertWorkspaceTraversal(physical, protectedRoots)
  return physical
}

const GIT_CONFIG_LIMIT = 256 * 1024
// include 可加载未检查的配置；命令型配置键按 Git 的大小写不敏感规则比对。
const gitCommandKeys = /^(?:fsmonitor|external|sshcommand|driver|worktree|worktreeconfig|alternaterefscommand|attributesfile|excludesfile|textconv|smudge|clean|process|pager|editor|hookspath|command|helper|gpgprogram|program)$/iu

/** 仅检查工作区内的真实 Git 目录和有界常规配置文件；不可确认时不允许启动 Git。 */
export function workspaceGitConfigSafe(root: string, gitDir: string, protectedRoots: readonly string[]): boolean {
  try {
    const scope = worktreeScope(protectedRoots)
    if (scope && root === scope.effectiveWorkspacePath && gitDir === join(scope.worktreePath, '.git')) {
      // gitfile、管理目录和回指必须共同匹配租约创建时核实的对象库；不接受另一个工作树的指针。
      const bounded = (path: string) => {
        const stat = lstatSync(path)
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > 16_384 || realpathSync.native(path) !== path) throw outside('Unsafe Git pointer.')
        return readFileSync(path, 'utf8').replace(/\n$/u, '')
      }
      const pointer = /^gitdir: (.+)$/u.exec(bounded(gitDir))?.[1]
      if (!pointer) return false
      const admin = resolve(scope.worktreePath, pointer), common = scope.commonGitDir
      if (realpathSync.native(admin) !== admin || dirname(admin) !== join(common, 'worktrees')
        || resolve(admin, bounded(join(admin, 'commondir'))) !== common || resolve(admin, bounded(join(admin, 'gitdir'))) !== gitDir
        || existing(join(admin, 'config.worktree'))) return false
      // 原生 git status/add 可以更新索引并运行索引变动钩子；不可沿链接写出管理目录，或借钩子启动未检查的代码。
      for (const base of [common, admin]) {
        for (const item of ['HEAD','index','index.lock','logs','objects','refs','packed-refs','hooks']) {
          const entry = existing(join(base, item))
          if (entry && (!entry.isDirectory() && (!entry.isFile() || entry.nlink !== 1) || entry.isSymbolicLink())) return false
        }
      }
      const hooks = join(common, 'hooks')
      if (existing(hooks) && readdirSync(hooks).some(name => !name.endsWith('.sample') && (lstatSync(join(hooks, name)).mode & 0o111))) return false
      if (['objects/info/alternates', 'objects/info/http-alternates', 'info/grafts'].some(path => existing(join(common, path)))) return false
      return workspaceGitConfigSafe(dirname(common), common, protectedRoots)
    }
    if (resolveWorkspaceTarget(root, gitDir, { mode: 'dir', protectedRoots }) !== gitDir
      || !existing(gitDir)?.isDirectory() || existing(join(gitDir, 'commondir')) || existing(join(gitDir, 'config.worktree'))) return false
    const path = join(gitDir, 'config')
    const entry = existing(path)
    if (!entry) return true
    // 禁止链接和特殊文件；打开后再次校验文件身份，再限长读取，避免跟随链接或无限等待特殊文件。
    if (!entry.isFile() || entry.nlink !== 1 || entry.size > GIT_CONFIG_LIMIT
      || resolveWorkspaceTarget(root, path, { mode: 'write', protectedRoots }) !== path) return false
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      const opened = fstatSync(fd)
      if (!opened.isFile() || opened.dev !== entry.dev || opened.ino !== entry.ino) return false
      const bytes = Buffer.alloc(GIT_CONFIG_LIMIT + 1)
      let size = 0
      while (size < bytes.length) {
        const n = readSync(fd, bytes, size, bytes.length - size, null)
        if (n === 0) break
        size += n
      }
      if (size > GIT_CONFIG_LIMIT) return false
      const config = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size))
      if (config.includes('\0')) return false
      return config.split(/\r?\n/u).every(line => {
        const text = line.trimStart()
        if (!text || /^[#;]/u.test(text)) return true
        // 保守拒绝续行和无法识别的语法；Git 的 include、pager 子节和命令型键不能进入派发。
        if (text.trimEnd().endsWith('\\')) return false
        if (text.startsWith('[')) {
          const section = /^\[\s*([a-z][\w-]*)(?:\.[\w.-]+|\s+"(?:[^"\\]|\\.)*")?\s*\](?:\s*[#;].*)?\s*$/iu.exec(text)?.[1]
          return section !== undefined && !/^(?:include|includeif|pager)$/iu.test(section)
        }
        const key = /^([a-z][\w-]*)(?=[\s=;#]|$)/iu.exec(text)?.[1]
        return key !== undefined && !gitCommandKeys.test(key)
      })
    } finally { closeSync(fd) }
  } catch { return false }
}

/** 递归操作不能从受保护树的祖先起步；仅检查直接项的目录列表不受此限。 */
export function assertWorkspaceTraversal(root: string, protectedRoots: readonly string[]): void {
  if (protectedRoots.some(path => within(root, path))) throw outside('Recursive operations cannot include protected host locations.')
}

/** 列出直接子项，不打开文件或遍历链接目标；越界链接只返回名字和分类。 */
export function listWorkspaceDirectory(root: string, rawPath: string | undefined, protectedRoots: readonly string[],
  limit = WORKSPACE_LIST_LIMIT): WorkspaceDirectoryEntry[] {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > WORKSPACE_LIST_LIMIT) throw invalid(`Directory limit must be 1–${WORKSPACE_LIST_LIMIT}.`)
  const path = resolveWorkspaceTarget(root, rawPath, { mode: 'dir', protectedRoots, allowMissingDefaultRoot: true })
  const entries: WorkspaceDirectoryEntry[] = []
  for (const entry of readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
    const target = join(path, entry.name)
    if (protectedTarget(root, target, protectedRoots)) continue
    const kind = entry.isSymbolicLink() ? linkKind(root, path, target, protectedRoots)
      : entry.isDirectory() ? 'dir' : entry.isFile() ? 'file' : undefined
    if (kind) entries.push({ name: entry.name, kind })
    if (entries.length >= limit) break
  }
  return entries
}

function linkKind(root: string, parent: string, target: string, protectedRoots: readonly string[]): 'symlink' | 'external-symlink' {
  try {
    const link = resolve(parent, readlinkSync(target))
    assertContained(root, link, protectedRoots)
    assertContained(root, realpathSync.native(target), protectedRoots)
    return 'symlink'
  } catch (error) {
    // 断链不是可读目标；保留类型，只有已知目标越界（或无法安全检查）才标为外部链接。
    return missing(error) ? 'symlink' : 'external-symlink'
  }
}

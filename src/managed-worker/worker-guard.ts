import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { GUARD_REVIEW, REGISTER_ARTIFACT, type StudioWorkerPermission } from '../studio/protocol.ts'
import { assertWorkspaceTraversal, resolveWorkspaceTarget, verifyWorkspaceIdentity, workspaceGitConfigSafe, worktreeScope, WORKSPACE_LIST_LIMIT, WorkspacePathError,
  type WorkspaceIdentity, type WorkspaceTargetMode } from './workspace.ts'

export type WorkerGuardDenyCode =
  | 'STUDIO_EXECUTION_INACTIVE'
  | 'STUDIO_TOOL_FORBIDDEN'
  | 'STUDIO_ESCALATION_FORBIDDEN'
  | 'STUDIO_INVALID_ARGUMENTS'
  | 'STUDIO_OUTSIDE_WORKSPACE'
  | 'STUDIO_HIGH_IMPACT_FORBIDDEN'
  | 'STUDIO_READ_ONLY_VIOLATION'
  | 'STUDIO_SANDBOX_MISMATCH'

export interface WorkerGuardDenial { code: WorkerGuardDenyCode; reason: string; needsOwnerDecision: boolean }
export interface WorkerGuardExecution {
  active: boolean
  signal: AbortSignal
  workspacePath: string | null
  workspaceIdentity?: WorkspaceIdentity
  /** 仅由宿主按本次执行的 taskId 核验；其中的文件不构成任何目录或写入授权。 */
  allowedReadPaths?: readonly string[]
  permission: StudioWorkerPermission
}
export interface WorkerSandboxPolicy { mode: string; workspaceRoot?: string; additionalWritableRoots?: readonly string[] }
export interface WorkerGuardInput {
  name: string
  arguments: unknown
  execution?: WorkerGuardExecution
  signal?: AbortSignal
  parent?: unknown
  protectedRoots: readonly string[]
  sandbox?: WorkerSandboxPolicy
  sessionDirectoryMatches?: boolean
}

export const STUDIO_LIST_DIRECTORY = 'studio_list_directory'
const READ_TOOLS = [STUDIO_LIST_DIRECTORY, 'read', 'read_image', 'glob', 'grep'] as const
const WRITE_TOOLS = ['write', 'edit'] as const
const ALWAYS_FORBIDDEN = new Set(['apply_patch', 'job_output', 'job_kill', 'job_list', 'pwsh'])

/** 工作区提供常规工具；只有持有任务授权的执行可登记产物。无工作区的材料任务只展示两个文件读取工具。 */
export function workerToolAllowlist(workspacePath: string | null, permission: StudioWorkerPermission,
  execution?: Pick<WorkerGuardExecution, 'active' | 'allowedReadPaths'>, semantic = false): string[] {
  if (execution && !execution.active) return []
  if (workspacePath === null) return execution?.allowedReadPaths?.length ? ['read', 'read_image'] : []
  if (semantic && execution) return [...READ_TOOLS, ...WRITE_TOOLS, 'bash', REGISTER_ARTIFACT, GUARD_REVIEW]
  return [...READ_TOOLS, ...(execution ? [REGISTER_ARTIFACT] : []), ...(permission === 'workspace-write' ? [...WRITE_TOOLS, 'bash'] : [])]
}

/** 清单只发放规范绝对路径，不接受别名或含折返的拼写；唯一能读的受保护文件是清单点名的 CAS blob。 */
function isAssignedInput(path: string, paths: readonly string[] | undefined, protectedRoots: readonly string[]): boolean {
  if (!paths?.includes(path) || !isAbsolute(path) || realpathSync.native(path) !== path) return false
  const sha = basename(path)
  const managed = /^[0-9a-f]{64}$/u.test(sha) && protectedRoots.some(root => join(root, 'assets', 'blobs', sha.slice(0, 2), sha) === path)
  if (managed) return lstatSync(path).isFile()
  return resolveWorkspaceTarget(dirname(path), path, { mode: 'read', protectedRoots }) === path
}

/** DSH 的 worktree 插件会为关联检出附加共享 Git 目录。只认可宿主租约记录且双向指针仍匹配的唯一目录。 */
export function workerSandboxMatches(policy: WorkerSandboxPolicy | undefined, execution: Pick<WorkerGuardExecution, 'permission' | 'workspacePath'>,
  protectedRoots: readonly string[]): boolean {
  const root = execution.workspacePath
  if (!policy || (policy.mode !== 'read-only' && policy.mode !== 'workspace-write') || policy.mode !== execution.permission) return false
  if (root !== null && policy.workspaceRoot !== undefined && policy.workspaceRoot !== root) return false
  const extra = policy.additionalWritableRoots
  if (!extra?.length) return true
  const scope = worktreeScope(protectedRoots)
  return !!scope && policy.mode === 'workspace-write' && root === scope.effectiveWorkspacePath && policy.workspaceRoot === root
    && extra.length === 1 && extra[0] === scope.commonGitDir && workspaceGitConfigSafe(root, join(scope.worktreePath, '.git'), protectedRoots)
}

const deny = (code: WorkerGuardDenyCode, detail: string, needsOwnerDecision = false): WorkerGuardDenial =>
  ({ code, reason: `Studio tool denied (${code}): ${detail}`, needsOwnerDecision })
const invalid = (detail: string) => deny('STUDIO_INVALID_ARGUMENTS', detail)
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const text = (value: unknown): value is string => typeof value === 'string' && value.isWellFormed() && !value.includes('\0')
const nonblank = (value: unknown): value is string => text(value) && !!value.trim()
const positive = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0
const optional = (value: unknown, test: (value: unknown) => boolean) => value === undefined || test(value)

/** 同步核验工具权限、实际沙箱和目标；返回拒绝只记录原因，不提升权限或启动执行。 */
export function evaluateWorkerToolCall(input: WorkerGuardInput): WorkerGuardDenial | undefined {
  const { arguments: args, execution, name, protectedRoots } = input
  if (!execution?.active || execution.signal.aborted || input.signal?.aborted) {
    return deny('STUDIO_EXECUTION_INACTIVE', 'No current Studio Worker execution authorizes this call.')
  }
  const { permission, workspacePath: root } = execution
  if (permission === 'read-only' && (name === 'bash' || name === 'pwsh')) {
    return deny('STUDIO_READ_ONLY_VIOLATION', 'Shell tools are not authorized for read-only tasks.', true)
  }
  if (args !== null && typeof args === 'object' && (Object.hasOwn(args, 'sandbox_permissions') || Object.hasOwn(args, 'justification'))) {
    return deny('STUDIO_ESCALATION_FORBIDDEN', 'Managed Workers cannot request sandbox escalation.')
  }
  const readFile = name === 'read' || name === 'read_image'
  if (input.parent !== undefined || ALWAYS_FORBIDDEN.has(name) || (root === null && !(readFile && execution.allowedReadPaths?.length))) {
    return deny('STUDIO_TOOL_FORBIDDEN', 'This tool is not available to the current Studio Worker execution.')
  }
  if (permission === 'read-only' && (name === 'write' || name === 'edit')) {
    return deny('STUDIO_READ_ONLY_VIOLATION', 'The task is authorized for read-only work.', true)
  }
  if (!workerToolAllowlist(root, permission, execution).includes(name)) return deny('STUDIO_TOOL_FORBIDDEN', 'The tool is not on the Worker allowlist.')
  if (!workerSandboxMatches(input.sandbox, execution, protectedRoots) || input.sessionDirectoryMatches === false) {
    return deny('STUDIO_SANDBOX_MISMATCH', 'The native sandbox or Session working directory does not match the task authority.')
  }
  if (!isRecord(args)) return invalid('Expected an object of named tool arguments.')
  if (root !== null && !verifyWorkspaceIdentity(root, execution.workspaceIdentity)) {
    return deny('STUDIO_OUTSIDE_WORKSPACE', 'The bound workspace directory changed or is unavailable.', true)
  }

  try {
    if (readFile) {
      if (!nonblank(args.file_path) || (name === 'read' && (!optional(args.offset, positive) || !optional(args.limit, positive)))) {
        return invalid(`Invalid arguments for ${name}.`)
      }
      if (isAssignedInput(args.file_path, execution.allowedReadPaths, protectedRoots)) return
    }
    if (root === null) return deny('STUDIO_OUTSIDE_WORKSPACE', 'Only assigned input files can be read without a workspace.', true)
    if (name === REGISTER_ARTIFACT) {
      if (!nonblank(args.path) || !optional(args.label, text) || !optional(args.snapshot, value => typeof value === 'boolean')
        || Object.keys(args).some(key => !['path', 'label', 'snapshot'].includes(key))) return invalid('Invalid artifact registration arguments.')
      resolveWorkspaceTarget(root, args.path, { mode: 'read', protectedRoots })
      return
    }
    if (name === 'bash') return checkShell(args, root, protectedRoots)
    if (name === STUDIO_LIST_DIRECTORY || name === 'glob' || name === 'grep') {
      if (!optional(args.path, nonblank)) return invalid('path must be a non-empty string when supplied.')
      if (name === STUDIO_LIST_DIRECTORY) {
        if (!optional(args.limit, value => positive(value) && value <= WORKSPACE_LIST_LIMIT)) return invalid('Invalid directory listing limit.')
      } else if (!nonblank(args.pattern) || (name === 'grep' && !optional(args.include, text))) {
        return invalid('Search requires a non-empty pattern and an optional string include filter.')
      }
      resolveWorkspaceTarget(root, args.path as string | undefined, { mode: name === STUDIO_LIST_DIRECTORY ? 'dir' : 'search', protectedRoots,
        allowMissingDefaultRoot: true })
    } else {
      if (!nonblank(args.file_path)) return invalid('file_path must be a non-empty string.')
      const mode = name === 'write' ? 'create' : name === 'edit' ? 'write' : 'read'
      const target = resolveWorkspaceTarget(root, args.file_path, { mode, protectedRoots })
      if (mode !== 'read' && execution.allowedReadPaths?.includes(target)) return deny('STUDIO_READ_ONLY_VIOLATION', 'Task inputs are read-only.', true)
      if ((name === 'write' && !text(args.content))
        || (name === 'edit' && (!text(args.old_string) || !args.old_string || !text(args.new_string) || args.old_string === args.new_string
          || !optional(args.replace_all, value => typeof value === 'boolean')))) return invalid(`Invalid arguments for ${name}.`)
    }
  } catch (error) {
    if (error instanceof WorkspacePathError) return error.code === 'STUDIO_OUTSIDE_WORKSPACE'
      ? deny('STUDIO_OUTSIDE_WORKSPACE', error.message, true) : invalid(error.message)
    return invalid('The workspace target could not be verified.')
  }
}

export interface SemanticProposal {
  toolName: string; canonicalArgs: Record<string, unknown>; denyCode: WorkerGuardDenyCode; targetPaths: string[]
  requestedSandboxMode: 'workspace-write' | 'danger-full-access' | null; isReadOnlyUpgrade: boolean; needsNativeApproval: boolean; manualReason?: string
}
export type GuardClassification = { kind: 'allow' } | { kind: 'deny'; refusal: WorkerGuardDenial } | { kind: 'review'; proposal: SemanticProposal }
const hard = (code: WorkerGuardDenyCode, detail: string): GuardClassification => ({ kind: 'deny', refusal: deny(code, detail) })
const bad = (detail: string) => hard('STUDIO_INVALID_ARGUMENTS', detail)
export const inGuardRoot = (root: string, path: string) => { const r = relative(root, path); return !isAbsolute(r) && r.split(sep)[0] !== '..' }

/** 跨工作区操作仍需逐段核验真实路径；不把含符号链接、硬链接、设备或保护目录的操作当作普通越界。 */
export function verifiedGuardTarget(root: string, raw: string, mode: WorkspaceTargetMode, protectedRoots: readonly string[]): string {
  const candidate = resolve(root, raw)
  // 将相对路径拼在已验证的 cwd 后再逐段核验；不能先 normalize 掉 link/..，否则与内核的路径解析不一致。
  const scope = worktreeScope(protectedRoots)
  if (scope && !inGuardRoot(scope.effectiveWorkspacePath, candidate)) throw new Error('Isolated Worker cannot leave the assigned worktree.')
  const path = resolveWorkspaceTarget(scope?.effectiveWorkspacePath ?? parse(candidate).root, isAbsolute(raw) ? raw : `${root}${sep}${raw}`, { mode, protectedRoots })
  const entry = lstatSync(path, { throwIfNoEntry: false })
  if (raw.startsWith('~') || path !== candidate || entry?.isFile() && entry.nlink !== 1) throw new Error('Aliased file target.')
  return path
}

const nativeKeys: Record<string, string[]> = { read: ['file_path', 'offset', 'limit'], read_image: ['file_path'],
  write: ['file_path', 'content'], edit: ['file_path', 'old_string', 'new_string', 'replace_all'],
  bash: ['command', 'description', 'workdir', 'timeoutMs', 'run_in_background'], glob: ['pattern', 'path'], grep: ['pattern', 'path', 'include'],
  [STUDIO_LIST_DIRECTORY]: ['path', 'limit'], [REGISTER_ARTIFACT]: ['path', 'label', 'snapshot'] }

/** 先隔离绝不能代批的形状，再对经路径/参数验证的拒绝分类；不向原生调用或会话写入任何沙箱参数。 */
export function classifySemanticCall(input: WorkerGuardInput): GuardClassification {
  const { name, arguments: args, execution: ex, protectedRoots } = input
  if (!ex?.active || ex.signal.aborted || input.signal?.aborted) return hard('STUDIO_EXECUTION_INACTIVE', 'The bound execution is inactive.')
  const root = ex.workspacePath
  if (!root || input.parent !== undefined || !workerToolAllowlist(root, ex.permission, ex, true).includes(name)) return hard('STUDIO_TOOL_FORBIDDEN', 'Not a supported bound Worker tool.')
  if (!workerSandboxMatches(input.sandbox, ex, protectedRoots) || input.sessionDirectoryMatches === false
    || !verifyWorkspaceIdentity(root, ex.workspaceIdentity)) return hard('STUDIO_SANDBOX_MISMATCH', 'The standing sandbox or workspace identity changed.')
  if (!isRecord(args)) return bad('Expected named arguments.')
  if (name === GUARD_REVIEW) {
    return isRecord(args.arguments) && nonblank(args.toolName) && nonblank(args.detail) && args.detail.length <= 4_000
      && ['narrowed_scope','new_evidence','rule_or_fact_contradiction'].includes(String(args.basis)) && optional(args.priorActionFingerprint, nonblank)
      && Object.keys(args).every(k => ['toolName','arguments','basis','detail','priorActionFingerprint'].includes(k)) ? { kind: 'allow' } : bad('Invalid correction review.')
  }
  const mutation = name === 'write' || name === 'edit' || name === 'bash'
  const { sandbox_permissions: requested, justification, ...plain } = args
  if (Object.keys(plain).some(k => !nativeKeys[name]?.includes(k))) return bad('Unexpected tool arguments.')
  if ((requested !== undefined || justification !== undefined) && (!mutation || !nonblank(justification)
    || requested !== 'workspace-write' && requested !== 'danger-full-access')) return bad('Provide a valid call-local sandbox mode and justification.')
  const mode = requested as SemanticProposal['requestedSandboxMode'] | undefined
  const scope = worktreeScope(protectedRoots)
  if (scope && mode && mode !== ex.permission) return hard('STUDIO_ESCALATION_FORBIDDEN', 'An isolated worktree cannot request a broader sandbox.')
  if (name === 'write' && !text(args.content) || name === 'edit' && (!text(args.old_string) || !args.old_string
    || !text(args.new_string) || args.old_string === args.new_string || !optional(args.replace_all, x => typeof x === 'boolean'))) return bad('Invalid file mutation arguments.')
  if (name === 'bash' && (!optional(args.description, nonblank) || !nonblank(args.command) || !optional(args.timeoutMs, n => positive(n) && n <= 120_000)
    || !optional(args.workdir, nonblank) || !optional(args.run_in_background, v => typeof v === 'boolean'))) return bad('Invalid shell arguments.')
  if (name === 'bash' && args.run_in_background) return hard('STUDIO_TOOL_FORBIDDEN', 'Background shell jobs cannot be authorized.')
  // 只用现行规则核验常规载荷。这里的分类副本不送执行器；实际策略仍是前面核实的只读/工作区可写策略。
  const base = evaluateWorkerToolCall({ ...input, arguments: plain, execution: { ...ex, permission: 'workspace-write' }, sandbox: { ...input.sandbox, mode: 'workspace-write' } })
  // 共享 Git 目录仅供受限 Git 命令访问；不能靠二次审批放行原白名单外的脚本。
  if (base && name === 'bash' && input.sandbox?.additionalWritableRoots?.length) return { kind: 'deny', refusal: base }
  if (base && !['STUDIO_OUTSIDE_WORKSPACE', 'STUDIO_HIGH_IMPACT_FORBIDDEN'].includes(base.code)) return { kind: 'deny', refusal: { ...base, needsOwnerDecision: false } }
  if (name === 'read' || name === 'read_image') {
    try { if (nonblank(args.file_path) && isAssignedInput(args.file_path, ex.allowedReadPaths, protectedRoots)) return { kind: 'allow' } }
    catch { return bad('Assigned input identity changed.') }
  }
  let targets: string[] = [], manualReason: string | undefined, shellReadOnly = false
  try {
    if (name === 'bash') {
      const cwd = verifiedGuardTarget(root, String(args.workdir ?? root), 'dir', protectedRoots), cmd = String(args.command)
      const argv = literalCommand(cmd), fileRead = !!argv && fileReadFlags.has(argv[0]!)
      if (fileRead && base?.code === 'STUDIO_OUTSIDE_WORKSPACE') return { kind: 'deny', refusal: { ...base, needsOwnerDecision: false } }
      // 已核验的文件实参可能带有宿主工作树的绝对前缀（含 .dsh）；只去掉该前缀，保留文件名的凭据检查。
      const boundedRead = fileRead && !base
      const pathText = boundedRead && scope?.effectiveWorkspacePath === root
        ? argv.map(arg => arg.startsWith(`${root}${sep}`) ? arg.slice(root.length) : arg).join(' ') : cmd
      if ((!boundedRead && protectedRoots.some(p => cmd.includes(p))) || /(?:^|[\s"'=/])\.(?:ssh|dsh|aws|gnupg|kube|git-credentials|netrc|npmrc)(?:[\/\s'";]|$)|(?:\$\{?DSH_|\/proc\/|\/dev\/fd\/)/u.test(pathText)) return hard('STUDIO_TOOL_FORBIDDEN', 'Protected host location in shell proposal.')
      if (/(?:^|[^&])&(?![&>])\s*(?:$|\n)|(?:^|\s)(?:nohup|disown|setsid)(?:\s|$)/u.test(cmd)) return hard('STUDIO_TOOL_FORBIDDEN', 'Detached shell jobs cannot be authorized.')
      targets = [cwd]
      if (base || mode || ex.permission === 'read-only') {
        if (!boundedRead) assertWorkspaceTraversal(cwd, protectedRoots)
        // 无单次只读掩码的宿主不能隔离任意脚本对凭据的读取。只把可界定的字面 shell 效果交给模型；不透明代码留给人工。
        shellReadOnly = !base && !!argv && (fileRead || ['pwd','ls','wc'].includes(argv[0]!))
        const literalPython = /^python3?\s+-c\s+(?:"print\((?:[\d .+*\/-]+|'[\w .-]*')\)"|'print\((?:[\d .+*\/-]+|"[\w .-]*")\)')$/u.test(cmd)
        if (argv && highImpactFileCommands.has(argv[0]!)) {
          const operands = onlyFlags(argv.slice(1), argv[0] === 'rm' ? /^(?:-[rRfiIv]+|--recursive|--force)$/u : /^(?:-[fi]+|--force)$/u)
          if (!operands?.length) manualReason = 'File flags or targets cannot be bounded before execution.'
          else {
            targets = operands.map(raw => {
              const directory = lstatSync(resolve(cwd, raw), { throwIfNoEntry: false })?.isDirectory()
              const target = verifiedGuardTarget(cwd, raw, directory ? 'dir' : 'create', protectedRoots)
              if (directory) {
                assertWorkspaceTraversal(target, protectedRoots)
                if (argv[0] !== 'rm') manualReason = 'A directory copy or move has implicit or recursive targets.'
              }
              if (ex.allowedReadPaths?.some(p => inGuardRoot(target, p))) throw new Error('Assigned input is read-only.')
              return target
            })
            if (argv[0] !== 'rm' && operands.length !== 2) manualReason = 'Copy or move requires exact source and destination files.'
          }
        } else if (argv?.[0] === 'git' && argv[1] === 'commit' && argv.length === 4 && argv[2] === '-m' && checkGitDirectory(cwd, root, protectedRoots)) {
          // Git hooks 可执行任意代码；非空的可执行自定义 hook 不能借用提交授权。
          const git = join(cwd, '.git')
          if (pathPresent(git) ? !workspaceGitConfigSafe(root, git, protectedRoots) || !plainGitMetadata(git) : cwd !== root || pathPresent(join(cwd,'HEAD'))) manualReason = 'Git metadata, executable hooks or an implicit repository need manual inspection.'
        } else if (argv?.[0] === 'curl' && argv.length === 3 && argv[1] === '-q' && /^https:\/\/[\w.-]+(?:\/[\w.\-/%?=:+]*)?$/u.test(argv[2]!)) {
          shellReadOnly = true
          // -q 必须是首个参数以禁用 .curlrc；这里只允许单一 HTTPS GET 到 stdout，无文件读写参数或重定向。
        } else if (literalPython || argv?.length === 2 && /^python3?$/u.test(argv[0]!) && argv[1] === '--version') {
          shellReadOnly = true
          if (['sitecustomize', 'usercustomize'].some(s => ['.py', '.pyc', ''].some(suffix => pathPresent(join(cwd, s + suffix))))) manualReason = 'Python startup code in the working directory requires manual inspection.'
        } else if (!shellReadOnly && (base || argv?.[0] !== 'mkdir')) {
          // 不透明脚本、管道和联网程序仍经过二层裁决；没有进程读取隔离的宿主不能将模型同意转换为任意代码许可。
          manualReason = 'This host cannot confine the indirect file effects of the proposed command. Manual confirmation is required.'
        }
      }
    } else {
      const file = ['write','edit','read','read_image'].includes(name), raw = file ? args.file_path : args.path ?? root
      if (!nonblank(raw)) return bad('Expected an explicit path.')
      const kind = name === 'write' ? 'create' : name === 'edit' ? 'write' : file || name === REGISTER_ARTIFACT ? 'read' : name === STUDIO_LIST_DIRECTORY ? 'dir' : 'search'
      targets = [verifiedGuardTarget(root, raw, kind, protectedRoots)]
      if (mutation && ex.allowedReadPaths?.includes(targets[0]!)) return hard('STUDIO_TOOL_FORBIDDEN', 'Assigned inputs are read-only.')
      if (base && name === REGISTER_ARTIFACT) return hard('STUDIO_TOOL_FORBIDDEN', 'Only bound workspace files can be registered as task outputs.')
      if (base && (name === STUDIO_LIST_DIRECTORY || name === 'grep' && lstatSync(targets[0]!).isDirectory())) manualReason = 'External directory enumeration or recursive content reads require manual inspection.'
    }
  } catch (error) {
    if (error instanceof WorkspacePathError && error.code === 'STUDIO_OUTSIDE_WORKSPACE') return hard(error.code, error.message)
    return hard('STUDIO_TOOL_FORBIDDEN', 'Protected, aliased, missing or unverifiable target.')
  }
  const readOnlyShell = name === 'bash' && ex.permission === 'read-only'
  const upgrade = mutation && !shellReadOnly && ex.permission === 'read-only', externalWrite = mutation && !shellReadOnly && targets.some(p => !inGuardRoot(root, p))
  if (externalWrite && mode !== 'danger-full-access') return bad("An external mutation requires sandbox_permissions: 'danger-full-access' and a nonblank justification.")
  // 不透明 shell 未请求提权也必须展示风险；manualReason 保证模型不能把它批准为可执行动作。
  if (upgrade && !mode && !(readOnlyShell && manualReason)) return bad("To write inside this read-only task, retry the exact call with sandbox_permissions: 'workspace-write' and a nonblank justification.")
  // 工作树内的文件写入已经通过两次路径核验；重申当前写沙箱并不扩大租约权限。
  const repeatsWorktreeGrant = scope?.effectiveWorkspacePath === root && ex.permission === 'workspace-write'
    && mode === ex.permission && (name === 'write' || name === 'edit')
  if (!base && (!mode || repeatsWorktreeGrant) && !upgrade && !externalWrite && !readOnlyShell) return { kind: 'allow' }
  return { kind: 'review', proposal: { toolName: name, canonicalArgs: args, targetPaths: targets, requestedSandboxMode: mode ?? null,
    denyCode: externalWrite ? 'STUDIO_OUTSIDE_WORKSPACE' : upgrade || readOnlyShell ? 'STUDIO_READ_ONLY_VIOLATION' : base?.code ?? 'STUDIO_ESCALATION_FORBIDDEN',
    isReadOnlyUpgrade: upgrade, needsNativeApproval: !!mode && mode !== ex.permission, ...(manualReason && { manualReason }) } }
}

/** Git 提交会隐式打开 index、对象库、引用及钩子；不接受指向别处的库、可执行 hook 与重定向工作树的配置。 */
function plainGitMetadata(root: string): boolean {
  if (['commondir','config.worktree','modules','objects/info/alternates','objects/info/http-alternates','info/grafts'].some(p => pathPresent(join(root, p)))) return false
  const config = join(root, 'config')
  if (pathPresent(config)) {
    const fd = openSync(config, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = fstatSync(fd)
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 64 * 1024) return false
      const bytes = Buffer.alloc(stat.size + 1), n = readSync(fd, bytes, 0, bytes.length, 0)
      if (n !== stat.size) return false
      const lines = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, n)).split(/\r?\n/u)
      if (lines.some(line => !/^\s*(?:$|[#;]|\[(?:core|user|remote "[\w.-]+"|branch "[\w./-]+")\]\s*$|(?:repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|name|email|url|fetch|remote|merge)\s*=\s*[^\\\0]*$)/iu.test(line))) return false
    } finally { closeSync(fd) }
  }
  const dirs = [root]; let budget = 2048
  while (dirs.length) {
    const path = dirs.pop()!, dir = opendirSync(path)
    try {
      for (let entry; (entry = dir.readSync());) {
        if (--budget < 0) return false
        const target = join(path, entry.name), stat = lstatSync(target)
        if (stat.isDirectory()) dirs.push(target)
        else if (!stat.isFile() || stat.nlink !== 1 || path === join(root,'hooks') && !entry.name.endsWith('.sample')) return false
      }
    } finally { dir.closeSync() }
  }
  return true
}

/** 递归排序 JSON 对象键，保证同一工具、参数与拒绝码不因键的传输顺序而重复登记。 */
export function guardActionFingerprint(toolName: string, args: unknown, code: WorkerGuardDenyCode): string {
  const json = JSON.stringify([toolName, args, code], (_key, value: unknown) => isRecord(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value)
  return createHash('sha256').update(json).digest('hex')
}

/** 不解释 shell 语言，而是识别一个更小的字面 argv 子集；不能无歧义解析的输入一律拒绝。 */
function literalCommand(input: string): string[] | undefined {
  if (/[\r\n\v\f|><;&$`()\\]/u.test(input)) return
  const result: string[] = []
  let word: string | undefined
  let quote: string | undefined
  for (const char of input) {
    if (quote !== undefined) {
      if (char === quote) quote = undefined
      else word += char
    } else if (char === '"' || char === "'") {
      quote = char
      word ??= ''
    } else if (char === ' ' || char === '\t') {
      if (word !== undefined) result.push(word)
      word = undefined
    } else {
      if (/[*?\[\]{}#!]/u.test(char)) return
      word = (word ?? '') + char
    }
  }
  if (quote !== undefined) return
  if (word !== undefined) result.push(word)
  return result.length ? result : undefined
}

const checkScripts = new Set(['check', 'test', 'typecheck', 'build', 'lint'])
const checkBins = new Set(['vitest', 'tsc', 'eslint', 'prettier'])
const developmentBins = new Set(['pnpm', 'npm', 'yarn', 'npx', ...checkBins])
const external = new Set(['sudo', 'su', 'doas', 'pkexec', 'systemctl', 'service', 'dsh', 'tmux', 'curl', 'wget',
  'ssh', 'scp', 'rsync', 'nc', 'ncat', 'socat'])
const wrappers = new Set(['bash', 'sh', 'zsh', 'dash', 'eval', 'exec', 'env', 'python', 'python3', 'node'])
const highImpactFileCommands = new Set(['rm', 'mv', 'cp'])
const fileReadFlags = new Map([
  ['realpath', /^(?:-[emsPLq]|--(?:canonicalize-existing|canonicalize-missing|no-symlinks|physical|logical|quiet))$/u],
  ['stat', /^-L$/u], ['cat', /^-[nbsAvET]$/u],
])

type CheckPath = (value: string, mode: WorkspaceTargetMode) => string

function checkShell(args: Record<string, unknown>, root: string, protectedRoots: readonly string[]): WorkerGuardDenial | undefined {
  const { command, workdir, run_in_background, timeoutMs, description } = args
  if (!nonblank(command) || !optional(workdir, nonblank) || !optional(run_in_background, value => typeof value === 'boolean')
    || !optional(timeoutMs, value => positive(value) && value <= 120_000) || !optional(description, nonblank)) return invalid('Invalid bash arguments.')
  const restricted = (detail: string) => deny('STUDIO_HIGH_IMPACT_FORBIDDEN', detail, true)
  if (run_in_background === true) return restricted('Background shell jobs are not allowed.')
  const argv = literalCommand(command)
  if (!argv) return restricted('Use one literal command: shell operators, expansion, wrappers and unquoted patterns are not supported.')
  const [bin = '', ...rest] = argv
  if (rest.some(arg => /^~|^[\\/]{2}|^[A-Za-z]:[\\/]/u.test(arg))) return restricted('Home expansion and device or UNC paths are not allowed.')
  if (highImpactFileCommands.has(bin)) return restricted('Shell deletion, moving and copying are forbidden. Use write or edit for permitted file changes.')
  if (external.has(bin) || wrappers.has(bin) || /(?:^|\/)scripts\/agent-studio$/u.test(bin)) {
    return restricted('Privilege changes, service control, external commands and shell wrappers are forbidden.')
  }
  const cwd = resolveWorkspaceTarget(root, workdir as string | undefined, { mode: 'dir', protectedRoots, allowMissingDefaultRoot: true })
  const checkPath: CheckPath = (value, mode) => {
    if (!nonblank(value) || value === '-') throw new WorkspacePathError('STUDIO_WORKSPACE_INVALID', 'Expected a literal workspace path.')
    return resolveWorkspaceTarget(root, isAbsolute(value) ? value : `${cwd}${sep}${value}`, { mode, protectedRoots })
  }
  const checked = (paths: string[], mode: WorkspaceTargetMode) => { for (const path of paths) checkPath(path, mode) }
  const flags = fileReadFlags.get(bin)
  if (flags) {
    // 选项只能在文件名之前出现：不同 getopt 模式不能把未经路径校验的选项重新解释为文件名。
    const firstPath = rest.findIndex(arg => !flags.test(arg)), separated = rest[firstPath] === '--'
    if (firstPath < 0) return restricted('Specify at least one workspace file.')
    const options = rest.slice(0, firstPath), paths = rest.slice(firstPath + Number(separated))
    if (!paths.length || !separated && paths.some(arg => arg.startsWith('-'))) return restricted('Use safe read-only options before the workspace files.')
    const missing = bin === 'realpath' && options.some(flag => flag === '-m' || flag === '--canonicalize-missing')
    for (const path of paths) {
      const target = checkPath(path, missing ? 'create' : 'read'), entry = lstatSync(target, { throwIfNoEntry: false })
      if (entry?.isFile() && entry.nlink !== 1) throw new WorkspacePathError('STUDIO_OUTSIDE_WORKSPACE', 'Aliased workspace file.')
    }
    return
  }
  switch (bin) {
    case 'pwd':
      if (rest.every(arg => /^-[LP]$/u.test(arg))) return
      break
    case 'ls': {
      const paths = onlyFlags(rest, /^(?:-[aAlt1hFdpSciUu]+|--(?:all|almost-all|directory|human-readable|classify|color=(?:never|auto|always)))$/u)
      if (paths) { for (const path of paths) checkDirectEntry(checkPath, path, cwd, root, protectedRoots); return }
      break
    }
    case 'wc': {
      const paths = onlyFlags(rest, /^(?:-[cmlwL]+|--(?:bytes|chars|lines|words|max-line-length))$/u)
      if (paths?.length) { checked(paths, 'read'); return }
      break
    }
    case 'git': {
      assertWorkspaceTraversal(root, protectedRoots)
      if (!checkGitDirectory(cwd, root, protectedRoots)) return restricted('Git repository metadata or config is outside the workspace or unsafe.')
      if (checkGit(rest, checkPath, cwd)) return
      return restricted('Only git status, diff, log, show and add with safe local arguments are allowed.')
    }
    case 'find':
      if (checkFind(rest, checkPath)) return
      break
    case 'rg':
      if (checkRg(rest, checkPath)) return
      break
    case 'pnpm': case 'npm': case 'yarn': case 'npx': case 'vitest': case 'tsc': case 'eslint': case 'prettier':
      if (worktreeScope(protectedRoots)) return restricted('Project scripts cannot be confined to the isolated worktree.')
      if (checkDevelopmentCommand(bin, rest, checkPath, cwd)) { assertWorkspaceTraversal(root, protectedRoots); return }
      return restricted('Only local check, test, typecheck, build or lint commands are allowed; installs, publishes and arbitrary runners are forbidden.')
    case 'mkdir': {
      const paths = onlyFlags(rest, /^(?:-p|--parents)$/u)
      if (!paths?.length) break
      try {
        if (paths.some(path => path.split(/[\\/]/u).includes('..'))) return restricted('Directory creation may not contain parent path segments.')
        checked(paths, 'create')
      } catch (error) {
        if (error instanceof WorkspacePathError) return restricted(error.message)
        throw error
      }
      return
    }
  }
  return restricted('This command or option is not on the Studio shell allowlist.')
}

/** 选项必须是明确允许的完整 token；`--` 之后只能是位置参数，拒绝任何未知选项。 */
function onlyFlags(args: readonly string[], flags: RegExp): string[] | undefined {
  const paths: string[] = []
  let positions = false
  for (const arg of args) {
    if (!positions && arg === '--') { positions = true; continue }
    if (positions || !/^-./u.test(arg)) paths.push(arg)
    else if (!flags.test(arg)) return
  }
  return paths
}

function checkDirectEntry(checkPath: CheckPath, path: string, cwd: string, root: string, protectedRoots: readonly string[]): void {
  // ls 不递归；目录参数不用采用禁止受保护后代的 search 模式。
  const target = isAbsolute(path) ? path : `${cwd}${sep}${path}`
  try { resolveWorkspaceTarget(root, target, { mode: 'dir', protectedRoots }) }
  catch (error) {
    if (!(error instanceof WorkspacePathError) || error.code === 'STUDIO_OUTSIDE_WORKSPACE') throw error
    checkPath(path, 'read')
  }
}

function checkGit(args: string[], checkPath: CheckPath, cwd: string): boolean {
  const [verb, ...options] = args
  if (verb !== 'status' && verb !== 'diff' && verb !== 'log' && verb !== 'show' && verb !== 'add') return false
  const separator = options.indexOf('--')
  const flags = separator === -1 ? options : options.slice(0, separator)
  const paths = separator === -1 ? [] : options.slice(separator + 1)
  const common = /^(?:--(?:no-pager|no-ext-diff|no-textconv|no-color|stat|name-only|name-status|oneline|cached|staged|patch|shortstat|summary|check|decorate|no-decorate|abbrev-commit|no-patch|all|graph|reverse)|-[0-9]{1,5}|-n[0-9]{1,5}|-[pUs]|-U[0-9]{1,5}|--max-count=[0-9]{1,5})$/u
  for (const option of flags) {
    if (verb === 'status' && /^(?:-[sbu]|--(?:short|branch|porcelain(?:=v[12])?|untracked-files(?:=(?:no|normal|all))?))$/u.test(option)
      || verb === 'add' && /^(?:-[Anuv]|--(?:all|update|dry-run|verbose))$/u.test(option)
      || verb !== 'status' && verb !== 'add' && common.test(option)) continue
    if (/^-/u.test(option)) return false
    if (verb === 'status' || verb === 'add') paths.push(option)
    else if (!/^(?:[A-Za-z0-9_][\w./~^{}-]*)(?::[\w./-]+)?$/u.test(option)) return false
    else {
      const [rev, object] = option.split(':')
      if (object !== undefined) {
        if (object.split('/').includes('..') || isAbsolute(object)) return false
        checkPath(object, 'read')
      } else if (rev) {
        if (rev.split('/').includes('..')) return false
        if (pathPresent(join(cwd, rev)) || rev.includes('/') && !/^refs\//u.test(rev)) paths.push(rev)
      }
    }
  }
  // Git pathspec 魔法、排除规则与通配符会绕过实参的字面路径校验。
  for (const path of paths) {
    if (/[:*?\[\]]/u.test(path)) return false
    checkPath(path, 'search')
  }
  return true
}

function pathPresent(path: string): boolean {
  try { lstatSync(path); return true }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ENOENT' }
}

/** Git 可沿父路径寻找仓库；只接受工作区内的真实仓库或宿主租约登记的 gitfile。 */
function checkGitDirectory(cwd: string, root: string, protectedRoots: readonly string[]): boolean {
  const bare = (path: string) => ['HEAD', 'objects', 'refs'].every(entry => pathPresent(join(path, entry)))
  let inScope = true
  for (let dir = cwd; ; dir = dirname(dir)) {
    const dotGit = join(dir, '.git')
    if (pathPresent(dotGit) || bare(dir)) {
      if (!inScope && worktreeScope(protectedRoots)?.worktreePath !== dir) return false
      const gitDir = pathPresent(dotGit) ? dotGit : dir
      return workspaceGitConfigSafe(root, gitDir, protectedRoots)
    }
    if (dirname(dir) === dir) return true
    if (dir === root) inScope = false
  }
}

function checkFind(args: string[], checkPath: CheckPath): boolean {
  const paths: string[] = []
  let expressions = false
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!
    if (/^-/u.test(token)) expressions = true
    if (!expressions) { paths.push(token); continue }
    if (token === '-print') continue
    const value = args[++i]
    if (value === undefined || !(token === '-name' || token === '-iname' || token === '-path'
      || token === '-type' && /^[fdl]$/u.test(value) || (token === '-maxdepth' || token === '-mindepth') && /^[0-9]{1,3}$/u.test(value))) return false
  }
  for (const path of paths.length ? paths : ['.']) checkPath(path, 'search')
  return true
}

function checkRg(args: string[], checkPath: CheckPath): boolean {
  const positional: string[] = []
  let literal = false
  let explicitPattern = false
  let files = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (literal || !/^-./u.test(arg)) positional.push(arg)
    else if (arg === '--') literal = true
    else if (arg === '--files') files = true
    else if (arg === '-e' || arg === '--regexp' || arg === '-g' || arg === '--glob') {
      if (!args[++i]) return false
      if (arg === '-e' || arg === '--regexp') explicitPattern = true
    } else if (!/^(?:-[nSivFwlc]+|--(?:hidden|no-ignore|no-heading|line-number|files-with-matches|count|fixed-strings|ignore-case|smart-case|no-config|glob=.+|max-count=[0-9]+))$/u.test(arg)) return false
  }
  if (files && explicitPattern || !files && !explicitPattern && !positional.length) return false
  // 只要 argv 任一位置使用 -e，所有位置参数都变成路径；不先按位置猜测 pattern。
  const paths = files || explicitPattern ? positional : positional.slice(1)
  for (const path of paths.length ? paths : ['.']) checkPath(path, 'search')
  return true
}

function developmentInvocation(bin: string, args: string[]) {
  if (!developmentBins.has(bin)) return
  let command = bin
  if (bin === 'pnpm' || bin === 'npm' || bin === 'yarn') {
    const exec = bin === 'pnpm' && args[0] === 'exec'
    if (args[0] === 'run' || exec) args = args.slice(1)
    command = args[0] ?? ''
    args = args.slice(1)
    if (!exec && checkScripts.has(command)) return { command, args, script: true }
    if (bin !== 'pnpm') return
  } else if (bin === 'npx') {
    if (args[0] === '--no-install') args = args.slice(1)
    command = args[0] ?? ''
    args = args.slice(1)
  }
  if (checkBins.has(command)) return { command, args, script: false }
}

/** 只有允许的开发检查才进入结果统计；查看帮助、版本或仅格式化输出不算运行检查。 */
export function isWorkerCheckCommand(commandLine: string): boolean {
  const argv = literalCommand(commandLine)
  if (!argv) return false
  const [bin = '', ...args] = argv
  const invocation = developmentInvocation(bin, args)
  return !!invocation && (invocation.script || (!invocation.args.some(arg => /^(?:--(?:help|version)|-[vh])$/u.test(arg))
    && (invocation.command !== 'prettier' || invocation.args.includes('--check'))))
}

function checkDevelopmentCommand(bin: string, rest: string[], checkPath: CheckPath, cwd: string): boolean {
  const invocation = developmentInvocation(bin, rest)
  if (!invocation) return false
  const { command, script } = invocation
  let { args } = invocation
  if (script) return args.every(arg => /^(?:--run|--watch=false|--noEmit|--pretty=false)$/u.test(arg))
  // npx 默认可能在线下载安装；只允许调用工作区内已安装的对应二进制。
  if (bin === 'npx') checkPath(join(cwd, 'node_modules', '.bin', command), 'read')
  if (command === 'vitest' && args[0] === 'run') args = args.slice(1)
  const paths = onlyFlags(args, /^(?:--(?:run|watch=false|noEmit|pretty=false|check|version|help)|-[vh])$/u)
  if (!paths) return false
  for (const path of paths) checkPath(path, 'search')
  return true
}

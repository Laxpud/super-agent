/** 单所有者 Agent Studio 宿主；不加载 GitHub Ticket、旧文档或外部作业子系统。 */
import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { isLoopbackHost } from '@deepseek-ai/dsh-host-webserver'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import s from '@deepseek-ai/schemastery'
import { currentPresetId } from '../infra/preset-names.ts'
import { resolveLoadedBuildInfo } from '../studio/build-info.ts'
import { isStudioLoopbackOrigin, openStudioHealthSocket } from '../studio/health.ts'
import { StudioSelfUpdate } from '../studio/self-update.ts'
import { DEFAULT_ASSET_POLICY, DEFAULT_GIT_CONCURRENT_MERGE_MODE, type StudioGitConcurrentMergeMode, DEFAULT_GUARD_MAX_REVIEWS, DEFAULT_GUARD_MODE, type StudioGuardMode, type StudioAssetPolicy, type StudioSelfUpdateConfig } from '../studio/settings-protocol.ts'
import { StudioConfigurationControl } from '../studio/configuration.ts'
import { studioTaskText } from '../studio/domain.ts'
import { FeishuConversationConfig, feishuSourceScope, validateFeishuInbox, type FeishuBindingConfig } from '../studio/feishu-binding.ts'
import { StudioFeishuSdk } from '../studio/feishu-sdk.ts'
import { StudioFeishuConversation } from '../studio/feishu.ts'
import { StudioFeishuSetup } from '../studio/feishu-setup.ts'
import { registerStudioHttp } from '../studio/http.ts'
import { StudioError } from '../studio/pending.ts'
import { CONSULT_ADVISOR, GUARD_REVIEW, FORWARD_PROJECT, isStudioInternalSession, LIST_PROJECTS, PREPARE_SELF_UPDATE, PROPOSE_PROJECT, REGISTER_ARTIFACT, WORKER_DELEGATE, WORKER_READ, type FeishuState,
  type StudioModel, type StudioRole, type StudioWorkerPermission } from '../studio/protocol.ts'
import { StudioService } from '../studio/service.ts'
import { StudioCredentials } from '../studio/settings-credentials.ts'
import { confirmStudioDirectory, STUDIO_DB, verifyWorkspace, type StudioDirectorySwitch } from '../studio/settings-directory.ts'
import { ASSISTANT_PRESET, StudioAssistant, WORKER_PRESET } from './assistant.ts'
import { MEMORY_COMMAND, MEMORY_HINT, memoryCommand } from './memory.ts'
import { StudioProjectIntake } from './project-intake.ts'
import { LEADER_PRESET, PROJECT_COMMAND, PROJECT_HINT, StudioProjectControl } from './project.ts'
import { lockStudioHostDirectory } from './state-lock.ts'
import { ManagedWorkerStore } from './store.ts'
import { LegacyWorkerDefaultsConfig, LegacyWorkerRouteConfig, migrateWorkerModels, WorkerModelDefaultsConfig, WorkerModelPolicy,
  WorkerModelRouteConfig } from './text-worker-model-policy.ts'
import { summarizeGuardAction } from './worker-evidence.ts'
import { StudioGuardRuntime } from './guard-runtime.ts'
import { classifySemanticCall, type GuardClassification, type WorkerGuardDenial, evaluateWorkerToolCall, guardActionFingerprint, STUDIO_LIST_DIRECTORY, workerSandboxMatches, workerToolAllowlist, type WorkerSandboxPolicy } from './worker-guard.ts'
import { verifyWorkspaceIdentity } from './workspace.ts'

export const name = 'agent-studio-managed-worker'
export const inject = ['agents', 'agentPresets', 'commands', 'connection', 'permissionPresets', 'sandboxPolicy', 'sessionPersistence', 'systemPrompt', 'tools', 'webServer', 'llm']

export interface StudioHostConfig {
  assetPolicy?: StudioAssetPolicy
  stateDir: string
  studioCwd: string
  assistantModel?: StudioModel
  leaderModel?: StudioModel
  advisorModel?: StudioModel | null
  guardModel?: StudioModel | null
  gitConcurrentMergeMode?: StudioGitConcurrentMergeMode
  guardMode?: StudioGuardMode
  guardMaxReviews?: number
  workerModelRoutes: WorkerModelRouteConfig[]
  workerModelDefaults: WorkerModelDefaultsConfig
  defaultWorkerPermission: StudioWorkerPermission
  feishuConversation?: FeishuBindingConfig | null
  studioFeishuCredentialId?: string
  studioDirectoryToken?: string
  selfUpdate?: StudioSelfUpdateConfig
}

/** 没有代批模型时保留 V1 原有的权限与工具展示；不借用普通 Worker 路由或宿主默认模型。 */
export function semanticGuardModel(config: Pick<StudioHostConfig, 'guardMode' | 'guardModel' | 'workerModelRoutes'>): StudioModel | undefined {
  if ((config.guardMode ?? DEFAULT_GUARD_MODE) !== 'semantic' || config.guardModel === null) return
  const route = config.guardModel ?? config.workerModelRoutes.find(r => r.allowedRoles?.includes('guard'))
  return route && { provider: route.provider, model: route.model, ...(route.reasoningEffort && { reasoningEffort: route.reasoningEffort }) }
}

const roleModel: s<StudioModel> = s.object({ provider: s.string().required(), model: s.string().required(), reasoningEffort: s.string() })
const hostFields = s.object({
  assetPolicy: s.union([s.const(null), s.object({ quotaMb: s.natural().min(1).max(1_048_576).required(),
    maxFileMb: s.natural().min(1).max(1024).required(), retentionDays: s.natural().max(36_500).required() })]),
  stateDir: s.string().required().description('Absolute directory reserved for the Studio database.'),
  studioCwd: s.string().description('Absolute Studio working directory; defaults to the Host working directory.'),
  assistantModel: s.union([s.const(null), roleModel]),
  leaderModel: s.union([s.const(null), roleModel]),
  advisorModel: s.union([s.const(null), roleModel]),
  guardModel: s.union([s.const(null), roleModel]),
  gitConcurrentMergeMode: s.union(['auto-merge' as const, 'keep-branch' as const]),
  guardMode: s.union(['off' as const, 'semantic' as const]),
  guardMaxReviews: s.natural().max(3),
  workerModelRoutes: s.union([s.const(null), s.array(WorkerModelRouteConfig).max(64)]),
  workerModelDefaults: s.union([s.const(null), WorkerModelDefaultsConfig]),
  defaultWorkerPermission: s.union(['read-only' as const, 'workspace-write' as const]).default('read-only')
    .description('Retained for settings compatibility. Dispatch is read-only by default and cannot skip owner approval.'),
  feishuConversation: s.union([s.const(null), FeishuConversationConfig]),
  studioFeishuCredentialId: s.string(),
  studioDirectoryToken: s.string(),
  selfUpdate: s.union([s.const(null), s.object({ repoPath: s.string(), installRoot: s.string(), healthTimeoutMs: s.number().min(1).max(300_000),
    reloadCommand: s.union([s.const(null), s.object({ executable: s.string().required(), args: s.array(s.string()).required(),
      cwd: s.string(), dshHome: s.string(), profileName: s.string() })]),
  })]).description('Deployment-only registration for Studio self-update. Not writable through the Studio API.'),
  textWorkerRoutes: s.array(LegacyWorkerRouteConfig).max(64).description('Legacy input alias; new writes use workerModelRoutes.'),
  textWorkerDefaults: LegacyWorkerDefaultsConfig.description('Legacy input alias; new writes use workerModelDefaults.'),
})

/** 旧模型配置仅作只读兼容。忽略已退役的飞书收件箱，使旧配置档仍能启动并由设置页清理旧键，不会沿用旧绑定。 */
export const Config: s<Record<string, unknown>, StudioHostConfig> = s.transform(hostFields, (value): StudioHostConfig => {
  if (!value.stateDir) throw new Error('Agent Studio stateDir is required')
  // 旧设置允许留空；非空路径保留原值，由宿主按绝对路径和现存目录校验。
  const studioCwd = value.studioCwd?.trim() ? value.studioCwd : process.cwd()
  const update = value.selfUpdate, recipe = update?.reloadCommand
  if (recipe && (!recipe.executable || !recipe.args || recipe.args.some(argument => argument.includes('--from-default-profile')))) {
    throw new Error('Studio self-update needs an explicit reload command without --from-default-profile')
  }
  const selfUpdate: StudioSelfUpdateConfig | undefined = update ? {
    ...(update.repoPath != null && { repoPath: update.repoPath }), ...(update.installRoot != null && { installRoot: update.installRoot }),
    ...(update.healthTimeoutMs != null && { healthTimeoutMs: update.healthTimeoutMs }),
    ...(recipe && { reloadCommand: { executable: recipe.executable!, args: [...recipe.args!],
      ...(recipe.cwd != null && { cwd: recipe.cwd }), ...(recipe.dshHome != null && { dshHome: recipe.dshHome }),
      ...(recipe.profileName != null && { profileName: recipe.profileName }) } }),
  } : undefined
  return {
    stateDir: value.stateDir, studioCwd, defaultWorkerPermission: value.defaultWorkerPermission ?? 'read-only',
    advisorModel: value.advisorModel ?? null, guardModel: value.guardModel ?? null,
    ...(value.gitConcurrentMergeMode != null && { gitConcurrentMergeMode: value.gitConcurrentMergeMode }),
    ...(value.guardMode != null && { guardMode: value.guardMode }), ...(value.guardMaxReviews != null && { guardMaxReviews: value.guardMaxReviews }),
    ...(value.assetPolicy && { assetPolicy: { quotaMb: value.assetPolicy.quotaMb!, maxFileMb: value.assetPolicy.maxFileMb!, retentionDays: value.assetPolicy.retentionDays! } }),
    ...migrateWorkerModels(value.workerModelRoutes ?? undefined, value.workerModelDefaults ?? undefined, value.textWorkerRoutes ?? undefined, value.textWorkerDefaults ?? undefined),
    ...(value.assistantModel ? { assistantModel: value.assistantModel } : {}),
    ...(value.leaderModel ? { leaderModel: value.leaderModel } : {}),
    ...(value.feishuConversation !== undefined ? { feishuConversation: value.feishuConversation } : {}),
    ...(value.studioFeishuCredentialId != null ? { studioFeishuCredentialId: value.studioFeishuCredentialId } : {}),
    ...(value.studioDirectoryToken != null ? { studioDirectoryToken: value.studioDirectoryToken } : {}),
    ...(selfUpdate && { selfUpdate }),
  }
}, true)

interface CommandInput { agent: Agent; commandId: string; rawInput: string; signal: AbortSignal }
interface CommandResult { kind: 'success' | 'error'; text: string }
interface StudioScope { role: StudioRole; selfUpdate: boolean; consult: boolean; dispose(): void }
const presets: Record<StudioRole, string> = { assistant: ASSISTANT_PRESET, leader: LEADER_PRESET, worker: WORKER_PRESET }
const roleForPreset = (preset: string | null) => (Object.keys(presets) as StudioRole[]).find(role => presets[role] === preset)
const studioTools = new Set([CONSULT_ADVISOR, GUARD_REVIEW, WORKER_DELEGATE, WORKER_READ, LIST_PROJECTS, PREPARE_SELF_UPDATE, PROPOSE_PROJECT, FORWARD_PROJECT, STUDIO_LIST_DIRECTORY, REGISTER_ARTIFACT])
const denied = 'Studio tool denied: INVALID_EXECUTION'
const revokedWorker = { code: 'STUDIO_EXECUTION_INACTIVE', reason: 'Studio tool denied (STUDIO_EXECUTION_INACTIVE): Worker authorization was revoked.',
  needsOwnerDecision: false } as const
const workerGuardResult = (refusal: { code: string; reason: string }) => ({ reason: refusal.reason, info: { name: 'StudioToolDenied', code: refusal.code } })

/** 仅适配仓库较旧声明缺少的运行时入口；使用前统一校验，绝不把未接入的身份服务当成降级路径。 */
type ManagedHost = Context & {
  agentPresets: { mount(ctx: Context, preset: string): Promise<unknown>; presetForSession(session: Agent['session']): string | null }
  connection: Parameters<typeof registerStudioHttp>[1] & { allowsRemoteAuthorities: boolean }
  commands: { register(command: { name: string; description: string; input: { hint: string }; recordInput: boolean;
    handler(input: CommandInput): CommandResult | Promise<CommandResult> }): () => void }
  sandboxPolicy: { resolve(request: { session: Agent['session'] }): WorkerSandboxPolicy }
  webServer: { host: string; getOrigin(): string }
}

function localOwnerComposition(ctx: ManagedHost): boolean {
  return ctx.connection.allowsRemoteAuthorities === false && ctx.connection.browserPeer?.principal?.kind === 'owner'
    && (ctx as unknown as { get(name: string): unknown }).get('liveshareShares') === undefined
}

function localOwnerHost(ctx: Context): ManagedHost {
  const host = ctx as ManagedHost
  const required = [
    ['commands.register', host.commands?.register], ['agentPresets.mount', host.agentPresets?.mount],
    ['agentPresets.presetForSession', host.agentPresets?.presetForSession], ['agents.create', host.agents?.create],
    ['agents.resume', host.agents?.resume], ['agents.list', host.agents?.list], ['agents.withoutInitiator', host.agents?.withoutInitiator],
    ['tools.guard', host.tools?.guard], ['webServer.getOrigin', host.webServer?.getOrigin], ['webServer.register', host.webServer?.register],
    ['connection.admit', host.connection?.admit], ['sandboxPolicy.resolve', host.sandboxPolicy?.resolve],
    ['sessionPersistence.flush', host.sessionPersistence?.flush], ['sessionPersistence.open', host.sessionPersistence?.open],
    ['permissionPresets.resolve', host.permissionPresets?.resolve], ['llm.resolveModelInfo', host.llm?.resolveModelInfo],
    ['llm.listProviders', host.llm?.listProviders], ['llm.listModels', host.llm?.listModels],
  ] as const
  const missing = required.filter(([, value]) => typeof value !== 'function').map(([entry]) => entry)
  if (missing.length) throw new Error(`Agent Studio requires DSH Web Host contracts: ${missing.join(', ')}`)
  if (!localOwnerComposition(host)) throw new Error('Agent Studio requires a non-shared, owner Web Host')
  // 宿主在端口绑定前 getOrigin 可能抛错；配置地址必须已是回环，真正提供服务前还会核验监听来源。
  if (!isLoopbackHost(host.webServer.host)) throw new Error('Agent Studio requires a loopback Web listener')
  if (host.permissionPresets.resolve('read-only').sandbox !== 'read-only') throw new Error('Agent Studio requires the read-only sandbox preset')
  return host
}

/** 打开持久状态、注册宿主授权和跨渠道入口，关闭时先排空再封存。 */
export async function apply(context: Context, config: StudioHostConfig): Promise<void> {
  const ctx = localOwnerHost(context)
  const { stateDir, studioCwd: cwd } = config
  if (!isAbsolute(stateDir)) throw new Error('Agent Studio stateDir must be absolute')
  verifyWorkspace(cwd)
  if (config.defaultWorkerPermission !== 'read-only' && config.defaultWorkerPermission !== 'workspace-write') throw new Error('Invalid default Worker permission')
  const models = new WorkerModelPolicy(ctx, config.workerModelRoutes, config.workerModelDefaults)
  const binding = config.feishuConversation ?? undefined
  if (binding) validateFeishuInbox(binding)
  const credentials = new StudioCredentials(ctx)
  const credential = await credentials.load(binding, config.studioFeishuCredentialId ?? '')
  const setup = new StudioFeishuSetup()
  const feishuSdk = binding && credential.secret ? new StudioFeishuSdk(binding.appId, credential.secret) : undefined
  confirmStudioDirectory(stateDir, config.studioDirectoryToken ?? '')
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  let available = true
  let applyingSettings = false
  let draining = false
  let sealed = false
  let startupComplete = false
  let writes = 0
  let closeHealth: (() => void) | undefined
  let updates: StudioSelfUpdate | undefined
  let directorySwitch: StudioDirectorySwitch | undefined
  const stopping = new AbortController()
  const unlock = await lockStudioHostDirectory(stateDir, error => {
    available = false
    stopping.abort()
    ctx.logger.error('Agent Studio lost its state directory lock: %s', String(error))
  })
  const profile = credentials.profile
  const hostRoots = [profile?.home, profile?.dir, profile?.patchPath, config.selfUpdate?.installRoot].filter((path): path is string => typeof path === 'string' && isAbsolute(path))
  let store: ManagedWorkerStore
  try { store = new ManagedWorkerStore(join(stateDir, STUDIO_DB), stateDir, hostRoots, () => config.assetPolicy ?? DEFAULT_ASSET_POLICY) }
  catch (error) { unlock(); throw error }

  let channel: StudioFeishuConversation | undefined
  let channelRun: Promise<void> | undefined
  let studio: StudioService | undefined
  const scopes = new Map<Agent, StudioScope>()
  // 每个执行创建新的原生 Agent 对象。按对象同步吊销可覆盖同批派发，且不会让已销毁的执行长期留在内存。
  const revokedExecutions = new WeakSet<Agent>()
  ctx.effect(() => async () => {
    const held = available
    available = false
    closeHealth?.()
    try {
      try { if (held && !sealed) store.interruptActiveTasks() } finally {
        stopping.abort()
        try { await channelRun } finally { try { await setup.stop() } finally { await studio?.sessions.drain(); await updates?.drain() } }
      }
      for (const scope of scopes.values()) scope.dispose()
      scopes.clear()
      if (held && !sealed) { store.finishRun(); await directorySwitch?.prepare(store) }
    } finally { try { store.close() } finally { unlock() } }
  })

  const presetOf = (agent: Agent) => currentPresetId(ctx.agentPresets.presetForSession(agent.session))
  const current = (agent: Agent) => ctx.agents.get(agent.id) === agent
  const inferred = (agent: Agent) => roleForPreset(presetOf(agent))
  const webOrigin = () => {
    try { const origin = ctx.webServer.getOrigin(); return isStudioLoopbackOrigin(origin) ? origin : undefined } catch { return undefined }
  }
  const channelReady = () => available && !applyingSettings && localOwnerComposition(ctx) && !!webOrigin()
  const probation = () => updates?.probation === true
  const writesPaused = () => draining || probation()
  ctx.effect(() => {
    const timer = setInterval(() => {
      if (!startupComplete || !channelReady() || writesPaused() || sealed) return
      try {
        store.assertActive()
        const result = store.assets.runGc()
        if (result.expiredCount) store.onStudioChange?.()
      } catch { ctx.logger.warn('Studio could not finish scheduled asset garbage collection') }
    }, 60 * 60_000)
    timer.unref()
    return () => clearInterval(timer)
  })
  const roleReady = (agent: Agent, role: StudioRole): boolean => {
    if (probation() || !channelReady() || !current(agent) || scopes.get(agent)?.role !== role || presetOf(agent) !== presets[role]) return false
    const record = store.studioSession(agent.id)
    if (record?.readonlyLegacy || (record && record.role !== role)) return false
    return role === 'leader' ? !!store.projects.currentLeader(agent.id) : role === 'worker' ? record?.role === 'worker' : true
  }
  const sessionDirectoryMatches = (agent: Agent, workspacePath: string | null): boolean => {
    if (workspacePath === null) return true
    try {
      const directories = (ctx as unknown as { get(name: string): unknown }).get('workingDirectory') as
        { get?(session: Agent['session']): string } | undefined
      return typeof directories?.get !== 'function' || directories.get(agent.session) === workspacePath
    } catch { return false }
  }
  const ready = (agent: Agent, role: StudioRole): boolean => {
    if (revokedExecutions.has(agent) || !roleReady(agent, role)) return false
    const sandbox = assistant.workerSandbox(agent)
    if (role !== 'worker') return sandbox?.mode === 'read-only'
    const authority = assistant.workerAuthority(agent)
    return !!authority && workerSandboxMatches(sandbox, authority) && sessionDirectoryMatches(agent, authority.workspacePath)
      && (authority.workspacePath === null || verifyWorkspaceIdentity(authority.workspacePath, authority.workspaceIdentity))
  }

  const feishuState = (): FeishuState => channel?.state ?? (binding ? 'credential-missing' : 'disabled')
  let feishuDeferred = false
  const syncFeishuBinding = () => store.studio.deactivateFeishu(binding ? feishuSourceScope(binding) : undefined)
  const wake = () => {
    if (feishuDeferred && !probation()) { syncFeishuBinding(); feishuDeferred = false }
    channel?.wake()
  }
  const defaults = { assistant: config.assistantModel ?? null, leader: config.leaderModel ?? null }
  const settingsScope = createHash('sha256').update(JSON.stringify([stateDir, config.studioDirectoryToken, defaults])).digest('hex')
  const build = resolveLoadedBuildInfo()
  if (config.selfUpdate) updates = new StudioSelfUpdate(store, {
    canReload: () => process.platform === 'linux' && startupComplete && !!closeHealth && channelReady() && !probation()
      && (!binding || credential.state === 'stored'),
    origin: () => webOrigin() ?? '',
    enterMaintenance() {
      if (!channelReady() || writesPaused()) throw new StudioError('STUDIO_DRAINING', 'Studio cannot enter maintenance now.', 409)
      draining = true
      wake()
      return () => { draining = false; wake() }
    },
    busy: () => writes > 0 || studio?.busy === true || [...scopes.keys()].some(agent => agent.status !== 'idle')
      || store.updateWorkBusy() || store.studio.feishuOutboxBusy(),
    sealed: value => { sealed = value; if (!value) { draining = false; wake() } },
    wake, stopping: stopping.signal, warn: message => ctx.logger.warn('%s', message),
  }, { stateDir, hostHome: profile?.home, hostProfile: profile?.name, config: config.selfUpdate, build })
  const service = new StudioService(ctx, store, cwd, defaults, ready, stopping.signal, feishuState, wake, settingsScope, {
    updates, draining: () => draining || applyingSettings, probation, sealed: () => sealed,
    available: () => startupComplete && channelReady(), configOk: () => available && (credential.state !== 'missing'),
  })
  studio = service
  const sessions = service.sessions
  const assistant = new StudioAssistant(ctx, store, sessions, models, ready, cwd, config.selfUpdate?.repoPath, config.advisorModel,
    config.gitConcurrentMergeMode ?? DEFAULT_GIT_CONCURRENT_MERGE_MODE)
  const guardModel = semanticGuardModel(config)
  if (guardModel) assistant.semantic = new StudioGuardRuntime({
    store, model: guardModel, maxReviews: config.guardMaxReviews ?? DEFAULT_GUARD_MAX_REVIEWS,
    execution: agent => !revokedExecutions.has(agent) && ready(agent, 'worker') && assistant.executionCurrent(agent) ? assistant.workerAuthority(agent)?.execution : undefined,
    inspection: agent => {
      const active = assistant.workerAuthority(agent)
      return active?.workspacePath ? { workspacePath: active.workspacePath, protectedRoots: active.workspace.scope ? active.protectedRoots : store.guardProtectedRoots } : undefined
    },
    classify: (agent, call) => workerClassification(agent, call), observe: (exec, proposal) => { assistant.guardFileBaseline(exec, proposal); assistant.observeDispatch(exec, proposal) },
    invoke: async (request, projectId) => (await assistant.advisor.isolatedTurn({ ...request, projectId, current: () => channelReady() && !writesPaused() })).text,
    intercept: (agent, refusal, fp, summary, action) => intercept(agent, refusal, fp, action, summary),
    denied(agent, fingerprint) {
      const active = assistant.workerExecution(agent)
      if (active && store.recordSemanticDenial(active.execution, fingerprint, active.evidence.result())) { revoke(agent); sessions.notifyForwardTask(active.execution.taskId) }
    },
  })
  const intake = new StudioProjectIntake(store, sessions)
  const projects = new StudioProjectControl(store, sessions, ready)
  if (binding && feishuSdk) channel = new StudioFeishuConversation(feishuSdk, binding, service.feishu, channelReady,
    message => ctx.logger.warn('%s', message), value => setup.receive(value))
  if (channel) service.bindFeishuLookup(channel)
  // 试运行可验证原飞书连接，但须等控制器确认，才允许切换绑定或开始收发。
  feishuDeferred = probation()
  if (!feishuDeferred) syncFeishuBinding()

  const configuration = new StudioConfigurationControl(ctx, config, { credentials, credential, setup, feishuState,
    quiesce(_next, directory) {
      if (!channelReady() || writesPaused() || sessions.busy || [...scopes.keys()].some(agent => agent.status !== 'idle')) {
        throw new StudioError('STUDIO_CONFIG_WORK_ACTIVE', 'Wait until current Studio work ends before applying settings.', 409)
      }
      applyingSettings = true
      directorySwitch = directory
      return () => { applyingSettings = false; directorySwitch = undefined }
    },
  })
  ctx.effect(() => registerStudioHttp(ctx, ctx.connection, channelReady, { ...service.operations, ...configuration.operations }, {
    assets: store.assets, health: () => service.health(), subscribe: service.subscribe, stopping: stopping.signal,
    beginWrite() {
      if (writesPaused()) throw new StudioError('STUDIO_DRAINING', 'Studio is not accepting writes during managed reload.', 503)
      writes++
      return () => { writes-- }
    },
  }))

  function configure(agent: Agent): void {
    const record = store.studioSession(agent.id)
    const role = inferred(agent)
    const prior = scopes.get(agent)
    if (!role || record?.readonlyLegacy || (record && record.role !== role)) return
    const selfUpdate = assistant.canPresentSelfUpdate(agent, role)
    const consult = role === 'assistant' || role === 'leader' && !!store.projects.currentLeader(agent.id)
    if (prior?.role === role && prior.selfUpdate === selfUpdate && prior.consult === consult) return
    prior?.dispose()
    scopes.delete(agent)
    if (role !== 'worker') ctx.permissionPresets.set?.(agent.session, 'read-only')
    const authority = role === 'worker' ? assistant.workerAuthority(agent) : undefined
    const allow = authority ? workerToolAllowlist(authority.workspacePath, authority.permission,
      { active: !authority.signal.aborted && store.executionCurrent(authority.execution), allowedReadPaths: authority.allowedReadPaths }, !!assistant.semantic) : []
    // rc.5 限制的是继承工具，原生 API 会拒绝传入 Agent 自己注册的工具名。
    const inherited = allow.filter(name => name !== STUDIO_LIST_DIRECTORY && name !== REGISTER_ARTIFACT && name !== GUARD_REVIEW && (name !== 'bash' || process.platform !== 'win32'))
    const dispose: Array<() => void> = [agent.ctx.tools.restrict({ allow: inherited })]
    try {
      dispose.push(assistant.install(agent, role))
      if (role === 'assistant') dispose.push(intake.install(agent))
      scopes.set(agent, { role, selfUpdate, consult, dispose() { for (const cleanup of dispose.reverse()) cleanup() } })
    } catch (error) { for (const cleanup of dispose.reverse()) cleanup(); throw error }
  }

  // 项目换任并不一定销毁旧 Session；绑定提交后同步移除旧 Leader 的咨询入口。
  sessions.onLeaderChanged = (oldId, newId) => {
    for (const id of new Set([oldId, newId])) {
      const agent = id && ctx.agents.get(SessionId(id))
      if (agent && available) configure(agent)
    }
  }

  function workerClassification(agent: Agent, exec: Pick<ToolExecution, 'name' | 'arguments' | 'signal' | 'parent'>): GuardClassification {
    if (revokedExecutions.has(agent)) return { kind: 'deny', refusal: revokedWorker }
    const execution = roleReady(agent, 'worker') ? assistant.workerExecution(agent) : undefined
    // 启动时的清单决定展示哪些工具；真正读取材料前重新核验任务归属、源文件指纹与 CAS 状态。
    if (execution?.active && execution.allowedReadPaths?.length && (exec.name === 'read' || exec.name === 'read_image')) {
      execution.allowedReadPaths = store.assets.readablePathsForTask(execution.execution.taskId)
    }
    const input = { name: exec.name, arguments: exec.arguments, parent: exec.parent, signal: exec.signal,
      execution, sandbox: assistant.workerSandbox(agent), protectedRoots: execution?.protectedRoots ?? store.protectedRoots,
      sessionDirectoryMatches: !execution || sessionDirectoryMatches(agent, execution.workspacePath) }
    if (assistant.semantic && execution?.workspacePath) return classifySemanticCall({ ...input, protectedRoots: execution.workspace.scope ? execution.protectedRoots : store.guardProtectedRoots })
    const refusal = evaluateWorkerToolCall(input)
    return refusal ? { kind: 'deny', refusal } : { kind: 'allow' }
  }
  function revoke(agent: Agent) {
    revokedExecutions.add(agent)
    store.auditStore.tickets.revokeAgent(agent.id)
    queueMicrotask(() => {
      try { if (current(agent)) agent.cancel({ kind: 'hook', reason: 'Studio Worker authorization ended after a guard interception.' }) }
      catch { ctx.logger.warn('Studio could not cancel the intercepted Worker') }
      finally { wake() }
    })
  }
  function intercept(agent: Agent, refusal: WorkerGuardDenial, fingerprint: string, action: string, guardSummary?: string) {
    const execution = assistant.workerExecution(agent)
    if (!execution?.active || !refusal.needsOwnerDecision) return
    revoke(agent)
    try {
      const result = store.recordGuardInterception(execution.execution, refusal, fingerprint, action,
        sessions.taskOrigin(execution.execution.taskId), execution.evidence.result(), guardSummary)
      if (result.recorded) sessions.notifyForwardTask(execution.execution.taskId, !!result.pendingId)
    } catch { ctx.logger.warn('Studio could not persist the full Worker guard interception') }
  }
  function classifyOrIntercept(agent: Agent, exec: Readonly<ToolExecution>): GuardClassification {
    const taskId = assistant.workerAuthority(agent)?.execution.taskId
    if (taskId && store.auditStore.isReviewInFlight(taskId)) return { kind: 'deny', refusal: {
      code: 'STUDIO_TOOL_FORBIDDEN', reason: 'No action may execute during a correction review.', needsOwnerDecision: false } }
    const decision = workerClassification(agent, exec)
    assistant.semantic?.observeProposal(agent, decision, exec)
    if (!assistant.semantic && decision.kind === 'deny') {
      const active = assistant.workerExecution(agent)
      if (active?.active) store.recordHardRedline(active.execution, exec.name, exec.arguments, decision.refusal)
    }
    if (decision.kind === 'deny' && decision.refusal.needsOwnerDecision) intercept(agent, decision.refusal,
      guardActionFingerprint(exec.name, exec.arguments, decision.refusal.code), summarizeGuardAction(exec.name))
    return decision
  }

  // rc.5 支持结构化拒绝；仓库保留上游 Ticket 的旧版依赖声明，只在此适配 Studio 入口。
  const guards = ctx.tools as unknown as { guard(fn: (exec: Readonly<ToolExecution>) => string
    | { reason: string; info: { name: string; code: string } } | undefined): () => void }
  // Studio 工具只存在于确切角色。普通 Ticket Agent 的工具不受 Studio 策略影响。
  ctx.effect(() => guards.guard(exec => {
    const { agent } = exec
    if (!agent) return studioTools.has(exec.name) ? denied : undefined
    if (revokedExecutions.has(agent)) return workerGuardResult(revokedWorker)
    try {
      const record = store.studioSession(agent.id)
      const role = record?.role === 'worker' ? 'worker' : scopes.get(agent)?.role ?? inferred(agent)
      if (!role && !record && !isStudioInternalSession(agent.id)) return studioTools.has(exec.name) ? denied : undefined
      if (record?.role === 'advisor') return denied
      if (role === 'worker') {
        const decision = classifyOrIntercept(agent, exec)
        return decision.kind === 'deny' ? workerGuardResult(decision.refusal) : undefined
      }
      if (!role || exec.parent !== undefined || !ready(agent, role) || !sessions.canAsk(agent)) return denied
      if (exec.name === CONSULT_ADVISOR || exec.name === WORKER_READ || (role === 'assistant' && exec.name === LIST_PROJECTS)) return undefined
      if (exec.name === WORKER_DELEGATE && sessions.isRetryCall(agent, exec.arguments)) return undefined
      if (!sessions.isExistingTaskReply(agent) && (exec.name === WORKER_DELEGATE || (exec.name === PREPARE_SELF_UPDATE && assistant.canPresentSelfUpdate(agent, role)) || (role === 'assistant' && (exec.name === PROPOSE_PROJECT || exec.name === FORWARD_PROJECT)))) return undefined
      return denied
    } catch { return 'Studio tool denied: could not verify role or authorization' }
  }))
  // 只在 Studio 适配 rc.5 的原生派发和结果事件；上游 Ticket 的依赖声明不随此功能改变。
  const toolEvents = ctx as unknown as {
    on(event: 'tools/execute', listener: (exec: ToolExecution, next: () => Promise<ToolExecutionResult>) => Promise<ToolExecutionResult>): () => void
    on(event: 'tools/result', listener: (exec: Readonly<ToolExecution>, result: Readonly<ToolExecutionResult>) => undefined): () => void
  }
  toolEvents.on('tools/execute', async (exec, next) => {
    const { agent } = exec
    if (agent && store.studioSession(agent.id)?.role === 'advisor') throw new StudioError('STUDIO_ADVISOR_READONLY', 'Advisor cannot execute tools.')
    if (exec.name === FORWARD_PROJECT && (!agent || exec.parent !== undefined || !ready(agent, 'assistant') || !sessions.canAsk(agent)
      || sessions.isExistingTaskReply(agent))) throw new StudioError('EXPECTED_EXACT_OWNER_REQUEST', 'Studio forwarding requires the exact current Assistant owner request.')
    if (agent && revokedExecutions.has(agent)) throw new StudioError(revokedWorker.code, revokedWorker.reason)
    if (agent && (scopes.get(agent)?.role === 'worker' || inferred(agent) === 'worker' || assistant.workerAuthority(agent))) {
      const decision = classifyOrIntercept(agent, exec)
      if (decision.kind === 'deny') throw new StudioError(decision.refusal.code, decision.refusal.reason)
      if (assistant.semantic && assistant.workerAuthority(agent)?.workspacePath) return assistant.semantic.dispatch(agent, exec, decision, next)
      assistant.guardFileBaseline(exec)
      assistant.observeDispatch(exec)
    } else if (agent && (scopes.get(agent)?.role === 'leader' || inferred(agent) === 'leader') && !sessions.activeLeader(agent)) {
      throw new StudioError('STALE_LEADER', 'The current Leader binding changed.')
    }
    return next()
  })
  toolEvents.on('tools/result', (exec, result) => { if (available) assistant.observeToolResult(exec, result); return undefined })
  ctx.on('agent/created', ({ agent }) => { if (available && !applyingSettings) configure(agent); return undefined })
  ctx.on('agent/disposed', ({ agent }) => { store.auditStore.tickets.revokeAgent(agent.id); sessions.disposed(agent); scopes.get(agent)?.dispose(); scopes.delete(agent) })
  ctx.on('agent-preset/selected', (id, selected) => {
    if (!roleForPreset(currentPresetId(selected))) return
    const agent = ctx.agents.get(id as SessionId)
    if (!agent) return
    queueMicrotask(() => {
      if (!available || applyingSettings || !current(agent) || presetOf(agent) !== currentPresetId(selected)) return
      try {
        if (agent.status === 'running') agent.cancel({ kind: 'hook', reason: 'Studio preset changed while the turn was starting.' }, { keepInbox: true })
        configure(agent)
      } catch { ctx.logger.warn('Studio could not configure a native role') }
    })
  })
  ctx.on('agent/pre-step', async (step, next) => {
    const { agent } = step
    const role = scopes.get(agent)?.role
    // 项目可能保留原 Session 却重新绑定工作区；每步解析工具之前核对该 Leader 的自更新资格。
    if (store.studioSession(agent.id)?.role === 'advisor') {
      if (!channelReady() || !current(agent)) return { kind: 'reject' }
      const claimed = [...step.messages], decision = await next()
      if (decision.kind !== 'enter') return decision
      const messages = decision.messages.filter(message => (message.source.kind as string) !== 'runtime-context')
      return channelReady() && current(agent) && assistant.advisor.admit(agent, claimed, messages, step.turn) ? { ...decision, messages } : { kind: 'reject' }
    }
    if (role === 'leader') configure(agent)
    if (!role) {
      if (inferred(agent) || isStudioInternalSession(agent.id) || store.studioSession(agent.id)) return { kind: 'reject' }
      return next()
    }
    // 保存中间件收到的原始收件箱，防止下游过滤后把外部输入伪装成空续步。
    const claimed = role === 'worker' ? [...step.messages] : []
    if (!ready(agent, role) || (role === 'worker' ? !assistant.executionCurrent(agent) : !sessions.canAsk(agent))) return { kind: 'reject' }
    const decision = await next()
    if (decision.kind !== 'enter') return decision
    if (!ready(agent, role)) return { kind: 'reject' }
    if (role === 'worker') {
      // DSH 预检追加的必需运行时快照不算任务输入；收件箱里的同类输入仍须通过 Worker 的原文检查。
      const inputs = decision.messages.filter(message => {
        const source: { kind: string; form?: string } = message.source
        return source.kind !== 'runtime-context' || source.form !== 'snapshot' || claimed.some(input => input.id === message.id)
      })
      return assistant.admit(agent, inputs, step.turn, claimed) ? decision : { kind: 'reject' }
    }
    if (!sessions.canAsk(agent)) return { kind: 'reject' }
    const extra = sessions.contextFor(agent, decision.messages, step.step)
    return extra ? { ...decision, messages: [extra, ...decision.messages] } : decision
  })
  for (const agent of ctx.agents.list()) configure(agent)

  ctx.effect(() => ctx.commands.register({ name: PROJECT_COMMAND, description: 'Inspect or manage Studio projects and their task results.',
    input: { hint: PROJECT_HINT }, recordInput: false, handler: ({ agent, rawInput, signal }) => writesPaused() ? { kind: 'error', text: 'Studio is draining for a managed update.' }
      : projects.command(agent, rawInput, signal) }))
  ctx.effect(() => ctx.commands.register({ name: MEMORY_COMMAND, description: 'View, save, edit or forget explicit Studio preferences.',
    input: { hint: MEMORY_HINT }, recordInput: false, handler: ({ agent, rawInput, signal }) => {
      signal.throwIfAborted()
      if (!ready(agent, 'assistant') && !ready(agent, 'leader')) return { kind: 'error', text: 'Use a current Studio Assistant or Leader Session.' }
      if (writesPaused()) return { kind: 'error', text: 'Studio is draining for a managed update.' }
      return memoryCommand(store.memory, rawInput, id => ready(agent, 'assistant') || store.projects.currentLeader(agent.id)?.id === id)
    },
  }))
  ctx.effect(() => ctx.commands.register({ name: 'studio-result', description: 'Read a saved Studio task and its status without running a model.',
    input: { hint: '<task-id>' }, recordInput: false, handler: ({ agent, rawInput, signal }) => {
      signal.throwIfAborted()
      if (!ready(agent, 'assistant') && !ready(agent, 'leader')) return { kind: 'error', text: 'Use a current Studio Assistant or Leader Session.' }
      const task = store.task(rawInput.trim())
      if (!task || (!ready(agent, 'assistant') && store.projects.currentLeader(agent.id)?.id !== task.projectId)) return { kind: 'error', text: 'Studio task not found.' }
      return { kind: 'success', text: studioTaskText(task) }
    },
  }))
  if (channel) channelRun = ctx.agents.withoutInitiator(() => channel!.run(stopping.signal))
  try { closeHealth = await openStudioHealthSocket(stateDir, () => ({ ...service.health(true), origin: webOrigin() })) }
  catch { if (config.selfUpdate) ctx.logger.warn('Studio managed reload requires its private Unix health endpoint') }
  startupComplete = true
  if (store.recoveredTasks) ctx.logger.warn('Agent Studio interrupted %d unfinished tasks from a previous run', store.recoveredTasks)
  ctx.logger.info('Agent Studio ready (no GitHub source)')
}

/** Owner-only Studio settings: validate business rules before letting DSH reconcile its own profile row. */
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { Context } from '@deepseek-ai/cordis'
import type { StudioHostConfig } from '../managed-worker/index.ts'
import { WorkerModelPolicy } from '../managed-worker/text-worker-model-policy.ts'
import { validateFeishuInbox } from './feishu-binding.ts'
import { StudioFeishuSetup } from './feishu-setup.ts'
import type { StudioHttpOperations } from './http.ts'
import { confirmStudioModel } from './models.ts'
import { StudioError } from './pending.ts'
import type { FeishuState, StudioModel } from './protocol.ts'
import { reuseLaunchCredential, type StudioCredentials } from './settings-credentials.ts'
import { StudioDirectorySwitch, verifyWorkspace } from './settings-directory.ts'
import { feishuBinding, sameBinding, type ConfigurationChange, type CredentialState, type StudioConfiguration, type StudioConfigurationOp } from './settings-protocol.ts'

type Raw = Record<string, unknown>
interface Entry { options: { config?: unknown } }
interface ConfigEditor {
  entries(): Entry[]
  edit(entry: Entry, change: (current: Raw, inherited: Raw) => Raw): Promise<void>
}
const edits = new WeakSet<object>()
const error = (code: string, message: string, status = 409) => new StudioError(code, message, status)
const conflict = () => error('STUDIO_CONFIG_CONFLICT', 'The Studio configuration changed elsewhere. Read it before applying edits.')
const ownModel = ({ provider, model, reasoningEffort }: StudioModel): StudioModel => ({ provider, model,
  ...(reasoningEffort ? { reasoningEffort } : {}) })

/** Project every supported option explicitly; internal references and unknown profile properties never cross HTTP. */
export function studioConfiguration(config: StudioHostConfig & Pick<StudioConfiguration, 'assetPolicy' | 'guardMode' | 'guardMaxReviews' | 'gitConcurrentMergeMode'>): StudioConfiguration {
  const binding = config.feishuConversation
  const summary = binding && { appId: binding.appId, botOpenId: binding.botOpenId, ownerOpenId: binding.ownerOpenId, chatId: binding.chatId }
  return { stateDir: config.stateDir, studioCwd: config.studioCwd,
    ...(config.assetPolicy && { assetPolicy: { ...config.assetPolicy } }),
    ...(config.guardMode !== undefined && { guardMode: config.guardMode }),
    ...(config.guardMaxReviews !== undefined && { guardMaxReviews: config.guardMaxReviews }),
    ...(config.gitConcurrentMergeMode !== undefined && { gitConcurrentMergeMode: config.gitConcurrentMergeMode }),
    assistantModel: config.assistantModel ? ownModel(config.assistantModel) : null,
    leaderModel: config.leaderModel ? ownModel(config.leaderModel) : null,
    ...(config.advisorModel && { advisorModel: ownModel(config.advisorModel) }), ...(config.guardModel && { guardModel: ownModel(config.guardModel) }),
    workerModelRoutes: config.workerModelRoutes.map(route => ({ id: route.id, ...ownModel(route),
      ...(route.capabilityTier && { capabilityTier: route.capabilityTier }), ...(route.costTier && { costTier: route.costTier }),
      ...(route.speedTier && { speedTier: route.speedTier }), ...(route.allowedRoles && { allowedRoles: [...route.allowedRoles] }),
      ...(route.taskProfiles && { taskProfiles: [...route.taskProfiles] }) })),
    workerModelDefaults: { ...config.workerModelDefaults }, defaultWorkerPermission: config.defaultWorkerPermission,
    feishu: summary ? { mode: 'conversation', binding: summary } : { mode: 'disabled' } }
}

function fingerprint(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value, (_key, node: unknown) => node && typeof node === 'object' && !Array.isArray(node)
    ? Object.fromEntries(Object.entries(node).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : node)).digest('hex')
}

const retired = ['textWorkerRoutes', 'textWorkerDefaults', 'textWorkerBounds', 'feishuDocumentInbox', 'feishuTextInbox',
  'guiDocumentInbox', 'documentContinuations', 'advisor', 'memory', 'quotaPools', 'quotaFeishuAlerts', 'watchdog',
  'documentRecovery', 'documentFailureFeishuAlerts', 'systemdJobInbox', 'systemdJobPollSeconds', 'documents', 'oversight']

/** 普通字段保留未修改的配置表达式；主动清除退出 V1 的键和已经转换的兼容别名。 */
function candidate(raw: Raw, base: StudioConfiguration, next: StudioConfiguration, credentialId: string, directory?: StudioDirectorySwitch): Raw {
  const result = { ...raw }
  for (const key of retired) delete result[key]
  for (const field of ['stateDir', 'studioCwd', 'assistantModel', 'leaderModel', 'advisorModel', 'guardModel', 'guardMode', 'guardMaxReviews',
    'gitConcurrentMergeMode', 'workerModelRoutes', 'workerModelDefaults', 'defaultWorkerPermission', 'assetPolicy'] as const) {
    if (!isDeepStrictEqual(next[field], base[field]) || (!Object.hasOwn(raw, field) && field.startsWith('workerModel'))) result[field] = next[field]
  }
  if (!Object.hasOwn(raw, 'defaultWorkerPermission')) result.defaultWorkerPermission = next.defaultWorkerPermission
  if (!Object.hasOwn(raw, 'feishuConversation') || !isDeepStrictEqual(next.feishu, base.feishu)) result.feishuConversation = feishuBinding(next.feishu) ?? null
  if (credentialId !== (raw.studioFeishuCredentialId ?? '')) result.studioFeishuCredentialId = credentialId
  if (directory) result.studioDirectoryToken = directory.token
  return result
}

function routes(value: StudioConfiguration): StudioModel[] {
  return [value.assistantModel, value.leaderModel, value.advisorModel, value.guardModel, ...value.workerModelRoutes.map(ownModel)].filter((model): model is StudioModel => model != null)
}

/** 保存前验证新增的模型选择；清理其他设置仍可进行，即使原有提供方暂时不可用。 */
async function verifyChanges(ctx: Context, base: StudioConfiguration, next: StudioConfiguration, signal: AbortSignal) {
  if (next.studioCwd !== base.studioCwd) verifyWorkspace(next.studioCwd)
  const binding = feishuBinding(next.feishu)
  if (binding) {
    try { validateFeishuInbox(binding) }
    catch { throw error('STUDIO_FEISHU_IDS_INVALID', 'Use distinct bot and owner IDs and an exact private chat.') }
  }
  try { new WorkerModelPolicy(ctx, next.workerModelRoutes, next.workerModelDefaults) }
  catch { throw error('STUDIO_WORKER_POLICY_INVALID', 'Worker routes require distinct IDs and defaults must use these IDs.') }
  const previous = new Set(routes(base).map(fingerprint))
  const selected = new Map(routes(next).map(route => [fingerprint(route), route]))
  // 改变用途、档位或把现有三元组指定给一个新槽位也会引入新的实际调用，须重新实时确认。
  for (const key of ['assistantModel', 'leaderModel', 'advisorModel', 'guardModel'] as const) {
    if (next[key] && !isDeepStrictEqual(next[key], base[key])) previous.delete(fingerprint(next[key]))
  }
  // 从纯人工模式启用语义审查后，会实际使用已存模型；即使三元组未变，也要重新确认可用性。
  if (base.guardMode === 'off' && next.guardMode === 'semantic' && next.guardModel) previous.delete(fingerprint(next.guardModel))
  for (const route of next.workerModelRoutes) {
    const prior = base.workerModelRoutes.find(entry => entry.id === route.id)
    const newlyDefault = Object.entries(next.workerModelDefaults).some(([key, id]) => id === route.id && base.workerModelDefaults[key as keyof typeof base.workerModelDefaults] !== id)
    if (!isDeepStrictEqual(route, prior) || newlyDefault) previous.delete(fingerprint(ownModel(route)))
  }
  const newRoutes = [...selected].filter(([key]) => !previous.has(key)).map(([, value]) => value)
  const verification = AbortSignal.any([signal, AbortSignal.timeout(18_000)])
  try {
    for (let index = 0; index < newRoutes.length; index += 8) {
      verification.throwIfAborted()
      await Promise.all(newRoutes.slice(index, index + 8).map(route => confirmStudioModel(ctx, route, verification)))
    }
  } catch (cause) {
    signal.throwIfAborted()
    if (verification.aborted) throw error('STUDIO_MODELS_UNCONFIRMED', 'Model metadata checks timed out. No settings were applied.', 503)
    throw cause
  }
}

interface Runtime {
  credentials: StudioCredentials
  credential: { state: CredentialState; secret?: string }
  setup: StudioFeishuSetup
  feishuState(): FeishuState
  /** Do not let new owner commands or channel work cross the boundary from one configuration to another. */
  quiesce(next: StudioConfiguration, directory?: StudioDirectorySwitch): () => void
}

/** Settings are not an agent tool: these operations change credentials, retention, routing and execution limits. */
export class StudioConfigurationControl {
  readonly #editor?: ConfigEditor
  readonly #entry?: Entry
  readonly #base: StudioConfiguration
  readonly #revision: string

  constructor(private readonly ctx: Context, private readonly initial: StudioHostConfig, private readonly runtime: Runtime) {
    const editor = (ctx as unknown as { get(name: string): unknown }).get('configEditor') as ConfigEditor | undefined
    const entry = (ctx.fiber as unknown as { entry?: Entry }).entry
    this.#base = studioConfiguration(initial)
    if (editor && entry && typeof editor.entries === 'function' && typeof editor.edit === 'function') {
      this.#editor = editor
      this.#entry = entry
    }
    this.#revision = fingerprint(this.#entry?.options.config ?? this.#base)
  }

  #writable() {
    return !!this.#editor && !!this.#entry && this.#editor.entries().includes(this.#entry)
  }

  #assertEditable(revision: string) {
    if (revision !== this.#revision) throw conflict()
    if (!this.#writable()) throw error('STUDIO_CONFIG_READONLY', 'This Host cannot write the active Studio profile row.')
  }

  readonly operations: Pick<StudioHttpOperations, StudioConfigurationOp> = {
    configuration: () => ({ profile: this.runtime.credentials.profile?.name, writable: this.#writable(),
      credentialsWritable: this.runtime.credentials.writable, revision: this.#revision, config: this.#base,
      ...(this.initial.selfUpdate && { selfUpdate: { registered: true as const } }),
      feishu: { state: this.runtime.feishuState(), credential: this.runtime.credential.state } }),
    saveConfiguration: (input, signal) => this.#save(input, signal),
    feishuCheck: (input, signal) => {
      signal.throwIfAborted()
      if (input.action !== 'start') return this.runtime.setup.status(input.id, input.action === 'cancel')
      this.#assertEditable(input.revision)
      if (edits.has(this.ctx[Context.root])) throw error('STUDIO_CONFIG_BUSY', 'Studio is applying another settings change.')
      const binding = feishuBinding(this.#base.feishu)
      const sameApp = binding?.appId === input.appId
      const existing = sameApp ? this.runtime.credential.secret : undefined
      const secret = input.secret ?? existing
      if (!secret) throw error('STUDIO_FEISHU_SECRET_REQUIRED', 'Enter the App Secret for this Feishu application.')
      if (!this.runtime.credentials.writable) throw error('STUDIO_CREDENTIALS_UNAVAILABLE', 'This Host cannot save a Feishu credential.')
      return this.runtime.setup.start(input, secret, !!existing && this.runtime.feishuState() !== 'identity-mismatch')
    },
  }

  async #save(input: ConfigurationChange, signal: AbortSignal) {
    this.#assertEditable(input.revision)
    const root = this.ctx[Context.root]
    if (edits.has(root)) throw error('STUDIO_CONFIG_BUSY', 'Studio is applying another settings change.')
    edits.add(root)
    let nextCredential = this.initial.studioFeishuCredentialId ?? ''
    const oldBinding = feishuBinding(this.#base.feishu)
    // 旧客户端可能省略 Guard 策略、模型槽位等可选字段。省略时保留现值，模型只有显式传 null 才清除。
    const config = { ...this.#base, ...input.config }
    if (!input.routingVersion) {
      const base = this.#base
      // 旧客户端的模型编辑器重建路由行时只保留三元组和 ID，不能因此开放限定用途的模型。
      config.workerModelRoutes = config.workerModelRoutes.map(route => {
        const prior = base.workerModelRoutes.find(entry => entry.id === route.id)
        if (!prior) return route
        const { id: _id, provider: _provider, model: _model, reasoningEffort: _effort, ...metadata } = prior
        return { ...metadata, ...route }
      })
      for (const key of ['read', 'edit', 'reasoning'] as const) {
        const prior = base.workerModelDefaults[key]
        if (prior && !Object.hasOwn(config.workerModelDefaults, key) && config.workerModelRoutes.some(entry => entry.id === prior)) {
          config.workerModelDefaults = { ...config.workerModelDefaults, [key]: prior }
        }
      }
    }
    const { directory: change, verificationId } = input
    const newBinding = feishuBinding(config.feishu)
    let editorReached = false
    let committed = false
    let staged = false
    let resume: (() => void) | undefined
    let releaseStartupSecret: (() => void) | undefined
    try {
      let directory: StudioDirectorySwitch | undefined
      if (config.stateDir !== this.#base.stateDir || change) {
        if (this.initial.selfUpdate) throw error('STUDIO_CONFIG_UPDATE_REGISTERED', 'A deployment-managed Studio state directory cannot be moved here.')
        if (!change || change.confirmation !== config.stateDir || config.stateDir === this.#base.stateDir) {
          throw error('STUDIO_DIRECTORY_CONFIRMATION', 'Confirm the exact target directory and how to initialize it.')
        }
        if (verificationId || !isDeepStrictEqual(this.#base, { ...config, stateDir: this.#base.stateDir })) {
          throw error('STUDIO_DIRECTORY_SEPARATE', 'Apply a data directory switch separately from other settings.')
        }
        directory = new StudioDirectorySwitch(this.#base.stateDir, config.stateDir, change.mode)
      }
      if (!directory) await verifyChanges(this.ctx, this.#base, config, signal)
      if (newBinding && verificationId) {
        const secret = this.runtime.setup.checkedSecret(verificationId, input.revision, newBinding)
        nextCredential = randomUUID()
        signal.throwIfAborted()
        await this.runtime.credentials.stage(newBinding, nextCredential, secret)
        staged = true
      } else {
        if (newBinding && (!sameBinding(oldBinding, newBinding)
          || (this.runtime.credential.state === 'missing' && !isDeepStrictEqual(this.#base.feishu, config.feishu)))) {
          throw error('FEISHU_VERIFICATION_REQUIRED', 'Verify the exact Feishu binding before saving.')
        }
        if (!newBinding) nextCredential = ''
      }
      signal.throwIfAborted()
      if (oldBinding && this.runtime.credential.state === 'startup' && this.runtime.credential.secret) {
        // Also available to DSH if it rolls back and remounts the old entry after a failed apply.
        releaseStartupSecret = reuseLaunchCredential(this.ctx, oldBinding, this.runtime.credential.secret)
      }
      let revision = this.#revision
      try {
        await this.#editor!.edit(this.#entry!, raw => {
          signal.throwIfAborted()
          if (fingerprint(raw) !== input.revision) throw conflict()
          const next = candidate(raw, this.#base, config, nextCredential, directory)
          if (!isDeepStrictEqual(raw, next)) {
            resume = this.runtime.quiesce(config, directory)
            editorReached = true
            revision = fingerprint(next)
          }
          return next
        })
        committed = true
      } catch (cause) {
        if (cause instanceof StudioError || signal.aborted && !editorReached) throw cause
        if (cause instanceof Error && cause.message.includes('is overridden by a home patch or command-line overlay')) {
          editorReached = false // DSH rejects before saving the profile in this case.
          throw error('STUDIO_CONFIG_OVERRIDDEN', 'A higher-priority DSH layer overrides this Studio configuration.')
        }
        throw error(directory ? 'STUDIO_DIRECTORY_UNCONFIRMED' : 'STUDIO_CONFIG_UNCONFIRMED',
          'Studio could not confirm that settings were applied. Read the current settings before trying again.', 503)
      }
      const oldRef = this.initial.studioFeishuCredentialId
      const cleanup = !oldBinding || !oldRef || oldRef === nextCredential || await this.runtime.credentials.remove(oldBinding, oldRef)
      return { revision, ...(!cleanup ? { credentialCleanup: 'unconfirmed' as const } : {}) }
    } finally {
      resume?.()
      releaseStartupSecret?.()
      // Never remove a staged credential after an unconfirmed profile update could have selected it.
      try { if (staged && !committed && !editorReached && newBinding) await this.runtime.credentials.remove(newBinding, nextCredential) }
      finally { edits.delete(root) }
    }
  }
}

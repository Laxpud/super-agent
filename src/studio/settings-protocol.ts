/** 设置页的浏览器契约。路径、绑定和模型都是宿主配置；密钥不进入任何快照或保存回执。 */
import type { WorkerModelDefaultsConfig, WorkerModelRouteConfig } from '../managed-worker/text-worker-model-policy.ts'
import type { FeishuState, StudioGitMergeMode, StudioModel, StudioWorkerPermission } from './protocol.ts'

export const capabilities = ['basic', 'standard', 'strong'] as const
export const costs = ['low', 'medium', 'high'] as const
export const speeds = ['fast', 'medium', 'slow'] as const
export const routeRoles = ['worker', 'advisor', 'guard'] as const
export const taskProfiles = ['read', 'edit', 'reasoning'] as const
export type TaskProfile = typeof taskProfiles[number]
export type CapabilityTier = typeof capabilities[number]

export interface FeishuBinding { appId: string; botOpenId: string; ownerOpenId: string; chatId: string }
export type FeishuMode = 'disabled' | 'conversation'
export type FeishuConfiguration = { mode: 'disabled' } | { mode: 'conversation'; binding: FeishuBinding }
export type { WorkerModelDefaultsConfig, WorkerModelRouteConfig }
export interface StudioAssetPolicy { quotaMb: number; maxFileMb: number; retentionDays: number }
export const DEFAULT_ASSET_POLICY: Readonly<StudioAssetPolicy> = Object.freeze({ quotaMb: 2048, maxFileMb: 50, retentionDays: 30 })
export type StudioGuardMode = 'off' | 'semantic'
export const DEFAULT_GUARD_MODE: StudioGuardMode = 'semantic'
export const DEFAULT_GUARD_MAX_REVIEWS = 1
export type StudioGitConcurrentMergeMode = StudioGitMergeMode
export const DEFAULT_GIT_CONCURRENT_MERGE_MODE: StudioGitConcurrentMergeMode = 'auto-merge'
export const STUDIO_DB = 'managed-worker.sqlite'

/** 仅由部署层登记；不属于 StudioConfiguration，也不允许通过保存请求覆盖。 */
export interface StudioSelfUpdateConfig {
  repoPath?: string
  installRoot?: string
  reloadCommand?: { executable: string; args: string[]; cwd?: string; dshHome?: string; profileName?: string; followHostRuntime?: boolean }
  healthTimeoutMs?: number
}

export interface StudioConfiguration {
  assetPolicy?: StudioAssetPolicy
  stateDir: string
  studioCwd: string
  assistantModel: StudioModel | null
  leaderModel: StudioModel | null
  advisorModel?: StudioModel | null
  guardModel?: StudioModel | null
  guardMode?: StudioGuardMode
  guardMaxReviews?: number
  gitConcurrentMergeMode?: StudioGitConcurrentMergeMode
  workerModelRoutes: WorkerModelRouteConfig[]
  workerModelDefaults: WorkerModelDefaultsConfig
  defaultWorkerPermission: StudioWorkerPermission
  feishu: FeishuConfiguration
}

export type CredentialState = 'none' | 'startup' | 'stored' | 'missing'
export interface ConfigurationSnapshot {
  profile?: string
  writable: boolean
  credentialsWritable: boolean
  revision: string
  config: StudioConfiguration
  /** 仅提示已由部署层登记；不披露仓库、安装路径或重载配方。 */
  selfUpdate?: { registered: true }
  feishu: { state: FeishuState; credential: CredentialState }
}

export type DirectoryMode = 'copy' | 'empty'
export interface ConfigurationChange {
  /** 老设置页不能编辑路由用途；缺少能力声明时保留它不认识的受限字段。 */
  routingVersion?: 2
  revision: string
  config: StudioConfiguration
  allowReload: true
  verificationId?: string
  directory?: { mode: DirectoryMode; confirmation: string }
}
export interface ConfigurationReceipt {
  revision: string
  credentialCleanup?: 'unconfirmed'
}

export type FeishuCheck = { action: 'start'; revision: string; appId: string; botOpenId?: string; ownerOpenId?: string; chatId?: string; secret?: string }
  | { action: 'status' | 'cancel'; id: string }
export type FeishuCheckResult = { id: string; state: 'connecting' | 'waiting'; phrase: string; expiresAt: number }
  | { id: string; state: 'verified'; binding: FeishuBinding; expiresAt: number }
  | { id: string; state: 'failed'; reason: 'FEISHU_BOT_UNCONFIRMED' | 'FEISHU_BOT_MISMATCH' | 'FEISHU_CONNECTION_UNCONFIRMED' }
  | { id: string; state: 'expired' | 'cancelled' }

export type StudioConfigurationOp = 'configuration' | 'saveConfiguration' | 'feishuCheck'

/** 仅比较绑定四元组；验证和凭据保留都依赖同一个精确私聊身份。 */
export function sameBinding(a: FeishuBinding | undefined, b: FeishuBinding | undefined): boolean {
  return a?.appId === b?.appId && a?.botOpenId === b?.botOpenId && a?.ownerOpenId === b?.ownerOpenId && a?.chatId === b?.chatId
}

export function feishuBinding(value: FeishuConfiguration): FeishuBinding | undefined {
  return value.mode === 'disabled' ? undefined : value.binding
}

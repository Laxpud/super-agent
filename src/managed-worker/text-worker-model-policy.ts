/** 管理 Worker 的可选路由和宿主模型确认，不把模型配置绑定到 Bot 身份。 */
import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import s from '@deepseek-ai/schemastery'
import { confirmStudioModel } from '../studio/models.ts'
import type { StudioModel, StudioRole, StudioTaskSummary } from '../studio/protocol.ts'
import { capabilities, costs, speeds, routeRoles, taskProfiles, type TaskProfile, type CapabilityTier } from '../studio/settings-protocol.ts'

export type WorkerDispatchRole = Exclude<StudioRole, 'worker'>
export interface WorkerModelRouteConfig extends StudioModel {
  id: string; capabilityTier?: CapabilityTier; costTier?: typeof costs[number]; speedTier?: typeof speeds[number]
  allowedRoles?: Array<typeof routeRoles[number]>; taskProfiles?: TaskProfile[]
}
export type WorkerModelDefaultsConfig = Partial<Record<WorkerDispatchRole | TaskProfile, string>>
export type ProviderFailure = 'unknown' | 'cancelled' | 'transient' | 'quota'

const identifier = /^[^\s\p{Cc}\p{Cf}\p{Cs}]+$/u
const id = () => s.string().min(1).max(256).pattern(identifier).required()
const modelFields = { provider: id(), model: id(), reasoningEffort: s.string().min(1).max(256).pattern(identifier) }
export const WorkerModelRouteConfig: s<WorkerModelRouteConfig> = s.object({ id: id(), ...modelFields,
  capabilityTier: s.union([...capabilities]), costTier: s.union([...costs]), speedTier: s.union([...speeds]),
  allowedRoles: s.union([s.array(s.union([...routeRoles])).max(3)]), taskProfiles: s.union([s.array(s.union([...taskProfiles])).min(1).max(3)]),
})
export const WorkerModelDefaultsConfig: s<WorkerModelDefaultsConfig> = s.object({ assistant: s.string(), leader: s.string(), read: s.string(), edit: s.string(), reasoning: s.string() })
export const LegacyWorkerRouteConfig: s<StudioModel> = s.object({ ...modelFields, reasoningEffort: id() })
export const LegacyWorkerDefaultsConfig = s.object({
  assistant: s.union([s.const(null), LegacyWorkerRouteConfig]), leader: s.union([s.const(null), LegacyWorkerRouteConfig]),
})

const permitsWorker = (entry: WorkerModelRouteConfig) => entry.allowedRoles?.includes('worker') ?? true
const modelTuple = ({ provider, model, reasoningEffort }: StudioModel): StudioModel => ({ provider, model, ...(reasoningEffort && { reasoningEffort }) })
const sameModel = (a: StudioModel, b: StudioModel) => a.provider === b.provider && a.model === b.model && a.reasoningEffort === b.reasoningEffort
const valid = (value: unknown): value is string => typeof value === 'string' && value.length <= 256 && identifier.test(value)

/** 旧配置没有路由 ID，按确定性的模型三元组生成；只在新键缺失时读取旧值。 */
export function migrateWorkerModels(routes?: readonly WorkerModelRouteConfig[], defaults?: WorkerModelDefaultsConfig,
  legacyRoutes?: readonly StudioModel[], legacyDefaults?: Partial<Record<WorkerDispatchRole, StudioModel | null>>) {
  const workerModelRoutes = routes ?? (legacyRoutes ?? []).map(route => ({ ...route,
    id: `legacy-${createHash('sha256').update(JSON.stringify([route.provider, route.model, route.reasoningEffort])).digest('hex').slice(0, 24)}` }))
  const workerModelDefaults: WorkerModelDefaultsConfig = { ...defaults }
  if (defaults === undefined) for (const role of ['assistant', 'leader'] as const) {
    const prior = legacyDefaults?.[role]
    if (!prior) continue
    const route = workerModelRoutes.find(entry => sameModel(entry, prior))
    if (!route) throw new Error(`Legacy textWorkerDefaults.${role} does not match a configured Worker model route`)
    workerModelDefaults[role] = route.id
  }
  return { workerModelRoutes: [...workerModelRoutes], workerModelDefaults }
}

/** V1 只分类明确的提供方状态；没有可验证的额度耗尽信号时，不把一般限流当成额度故障。 */
export function classifyProviderFailure(error: unknown): ProviderFailure {
  if (!error || typeof error !== 'object') return 'unknown'
  const { name, code, status } = error as { name?: unknown; code?: unknown; status?: unknown }
  if (name === 'AbortError' || code === 'ABORT_ERR' || code === 'CANCELLED') return 'cancelled'
  if (code === 'insufficient_quota' || code === 'QUOTA_EXHAUSTED' || code === 'billing_hard_limit_reached') return 'quota'
  if (status === 408 || status === 429 || typeof status === 'number' && status >= 500 && status <= 599
    || name === 'TimeoutError' || code === 'TRANSPORT' || code === 'ECONNRESET' || code === 'ETIMEDOUT') return 'transient'
  return 'unknown'
}

export interface WorkerModelTask {
  task: Pick<StudioTaskSummary, 'permission' | 'workspacePath' | 'projectId'>
  fallback: StudioModel | (() => StudioModel)
  routeId?: string
  taskProfile?: TaskProfile
  minCapability?: CapabilityTier
}

/** 默认路由引用允许清单 ID；派工时只确认选中的精确模型，不预先停池或降级。 */
export class WorkerModelPolicy {
  readonly #entries = new Map<string, Readonly<WorkerModelRouteConfig>>()
  readonly #defaults: WorkerModelDefaultsConfig

  constructor(private readonly ctx: Context, entries: readonly WorkerModelRouteConfig[], defaults: WorkerModelDefaultsConfig) {
    if (entries.length > 64) throw new Error('Configure at most 64 Worker model routes')
    for (const entry of entries) {
      if (!valid(entry.id) || !valid(entry.provider) || !valid(entry.model)
        || (entry.reasoningEffort !== undefined && !valid(entry.reasoningEffort)) || this.#entries.has(entry.id)) {
        throw new Error('Worker model routes require distinct IDs and valid model selections')
      }
      this.#entries.set(entry.id, Object.freeze({ ...entry,
        ...(entry.allowedRoles && { allowedRoles: Object.freeze([...entry.allowedRoles]) as typeof entry.allowedRoles }),
        ...(entry.taskProfiles && { taskProfiles: Object.freeze([...entry.taskProfiles]) as typeof entry.taskProfiles }),
      }))
    }
    this.#defaults = { ...defaults }
    for (const role of ['assistant', 'leader', ...taskProfiles] as const) {
      const route = this.#defaults[role]
      if (route !== undefined) this.explicitRoute(route)
    }
  }

  defaultFor(role: WorkerDispatchRole | TaskProfile): Readonly<WorkerModelRouteConfig> | undefined {
    const id = this.#defaults[role]
    return id === undefined ? undefined : this.explicitRoute(id)
  }

  explicitRoute(id: string): Readonly<WorkerModelRouteConfig> {
    const route = this.#entries.get(id)
    if (!route) throw new Error('The Worker model route ID does not exist')
    if (!permitsWorker(route)) throw new Error(`Route ${id} does not allow the worker role`)
    return route
  }

  advisorRoute(): StudioModel | undefined {
    const route = [...this.#entries.values()].find(entry => entry.allowedRoles?.includes('advisor'))
    return route && modelTuple(route)
  }

  selectWorkerRoute(role: WorkerDispatchRole, input: WorkerModelTask) {
    if (input.routeId !== undefined) {
      const explicit = this.explicitRoute(input.routeId)
      return { routeId: explicit.id, model: modelTuple(explicit) }
    }
    const entries = [...this.#entries.values()]
    const profile = input.taskProfile ?? (input.minCapability === 'strong' ? 'reasoning' : input.task.permission === 'workspace-write' ? 'edit' : 'read')
    const minimum = input.minCapability ?? ({ read: 'basic', edit: 'standard', reasoning: 'strong' } as const)[profile]
    const workerRoutes = entries.filter(permitsWorker)
    const ranked = workerRoutes.filter(entry => entry.capabilityTier || entry.taskProfiles || entry.costTier || entry.speedTier)
    const qualifies = (entry: Readonly<WorkerModelRouteConfig>) => (!entry.taskProfiles || entry.taskProfiles.includes(profile))
      && capabilities.indexOf(entry.capabilityTier ?? 'basic') >= capabilities.indexOf(minimum)
    const matches = ranked.filter(qualifies)
    // 用途和能力是准入条件；费用、速度依次排序，仅两者均相等时优先明确声明用途的路由。
    const rank = <T>(values: readonly T[], value?: T) => value === undefined ? values.length : values.indexOf(value)
    matches.sort((a, b) => rank(costs, a.costTier) - rank(costs, b.costTier) || rank(speeds, a.speedTier) - rank(speeds, b.speedTier)
      || Number(!!b.taskProfiles) - Number(!!a.taskProfiles))
    const selected = matches[0] ?? this.defaultFor(profile) ?? this.defaultFor(role)
    if (selected) return { routeId: selected.id, model: modelTuple(selected) }
    const fallback = typeof input.fallback === 'function' ? input.fallback() : input.fallback
    const named = entries.filter(entry => sameModel(entry, fallback))
    const worker = named.find(permitsWorker)
    if (!worker && named.length) throw new Error('The fallback model route does not allow the worker role')
    return { routeId: worker?.id ?? null, model: modelTuple(fallback) }
  }

  /** 兼容 V1 模型选择接口：无元数据且对话模型不在清单时，沿用首条路由。新派工显式记录宿主回退。 */
  selectModel(role: WorkerDispatchRole, input: WorkerModelTask): StudioModel {
    const selection = this.selectWorkerRoute(role, input)
    if (selection.routeId === null && [...this.#entries.values()].every(route => !route.taskProfiles && !route.allowedRoles
      && !route.capabilityTier && !route.costTier && !route.speedTier)) {
      const first = this.#entries.values().next().value
      if (first) return modelTuple(first)
    }
    return selection.model
  }

  async pin(route: StudioModel, signal: AbortSignal): Promise<Readonly<StudioModel>> {
    // 查目录可能等待提供方响应；先固定输入，确保返回的组合与实际核验的是同一个快照。
    const pinned = Object.freeze({ ...route })
    await confirmStudioModel(this.ctx, pinned, signal)
    return pinned
  }

  classifyProviderFailure(error: unknown): ProviderFailure { return classifyProviderFailure(error) }
}

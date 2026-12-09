/** 分组呈现实际可配置项；所有依赖校验仍由宿主执行，前端只提前提示可修正的输入。 */
import { useMemo, useState } from 'react'
import type { StudioModel } from '../studio/protocol.ts'
import { capabilities, costs, DEFAULT_ASSET_POLICY, DEFAULT_GIT_CONCURRENT_MERGE_MODE, DEFAULT_GUARD_MAX_REVIEWS, DEFAULT_GUARD_MODE, speeds, routeRoles, taskProfiles } from '../studio/settings-protocol.ts'
import type { StudioConfiguration, WorkerModelRouteConfig } from '../studio/settings-protocol.ts'
import { blankModel, ModelEditor, SettingSelect, SettingText, type ModelCatalog } from './settings-fields.tsx'
import { fetchAssetStorage, isGitMergeMode, runAssetGc } from './api.ts'
import { formatBytes } from './assets.tsx'
import { createQuery, useQuery } from './query.ts'
import { Button, FailureNotice, QueryStatus, useAction, useStudio } from './ui.tsx'

const ROLES = ['assistant', 'leader'] as const
const assetFields = [['quotaMb', 1, 1_048_576], ['maxFileMb', 1, 1024], ['retentionDays', 0, 36_500]] as const
interface Fields { value: StudioConfiguration; change: (patch: Partial<StudioConfiguration>) => void; models?: ModelCatalog }
const identifier = (id: string) => id.length <= 256 && /^[^\s\p{Cc}\p{Cf}\p{Cs}]+$/u.test(id)
const filledModel = (model: StudioModel) => identifier(model.provider) && identifier(model.model)
  && (model.reasoningEffort === undefined || identifier(model.reasoningEffort))
export const absolute = (path: string) => /^(?:\/|[a-zA-Z]:[\\/]|\\\\)/u.test(path)

/** 文本编辑保留空格，提交时才规范化路径、路由 ID 和飞书绑定。 */
export function normalizeConfiguration(value: StudioConfiguration): StudioConfiguration {
  return { ...value, studioCwd: value.studioCwd.trim(), workerModelRoutes: value.workerModelRoutes.map(row => ({ ...row, id: row.id.trim() })),
    feishu: value.feishu.mode === 'disabled' ? value.feishu : { ...value.feishu, binding: {
      appId: value.feishu.binding.appId.trim(), botOpenId: value.feishu.binding.botOpenId.trim(),
      ownerOpenId: value.feishu.binding.ownerOpenId.trim(), chatId: value.feishu.binding.chatId.trim(),
    } } }
}

/** 只返回一条需要先修正的原因，区分类目以便从当前选项卡直达问题。 */
export function configurationProblem(value: StudioConfiguration) {
  const policy = value.assetPolicy
  if (policy && assetFields.some(([key, min, max]) => !Number.isInteger(policy[key]) || policy[key] < min || policy[key] > max)) {
    return { section: 'storage', key: 'assetPolicyInvalid' } as const
  }
  const rows = value.workerModelRoutes
  const ids = new Set(rows.map(row => row.id))
  if (rows.length > 64 || ids.size !== rows.length || rows.some(row => !identifier(row.id) || !filledModel(row))
    || Object.values(value.workerModelDefaults).some(id => !rows.some(row => row.id === id && (row.allowedRoles?.includes('worker') ?? true)))) return { section: 'workers', key: 'workerPolicyInvalid' } as const
  if (!absolute(value.studioCwd)) return { section: 'advanced', key: 'configError.STUDIO_WORKSPACE_INVALID' } as const
  if (value.advisorModel && !filledModel(value.advisorModel)) return { section: 'workers', key: 'modelChoice' } as const
  if (value.guardModel && !filledModel(value.guardModel)) return { section: 'security', key: 'modelChoice' } as const
  const reviews = value.guardMaxReviews
  if (reviews !== undefined && (!Number.isInteger(reviews) || reviews < 0 || reviews > 3)) return { section: 'security', key: 'guardReviewsInvalid' } as const
  if ([value.assistantModel, value.leaderModel].some(model => model && !filledModel(model))) return { section: 'advanced', key: 'modelChoice' } as const
}

function WorkerSelection({ rows, value = '', change }: {
  rows: WorkerModelRouteConfig[]; value?: string; change: (value: string) => void
}) {
  const { t } = useStudio()
  const ids = rows.map(row => row.id.trim())
  const options = rows.filter((row, index) => identifier(ids[index]!) && ids.indexOf(ids[index]!) === ids.lastIndexOf(ids[index]!) && filledModel(row) && (row.allowedRoles?.includes('worker') ?? true))
  return <SettingSelect label={t('workerDefault')} value={value} change={change}>
    <option value="">{t('workerNoDefault')}</option>
    {value && !options.some(row => row.id.trim() === value) && <option value={value} disabled>{t('workerMissingRoute', { name: value })}</option>}
    {options.map(row => <option key={row.id.trim()} value={row.id.trim()}>{row.id.trim()} · {row.provider} / {row.model}
      {row.reasoningEffort && ` · ${row.reasoningEffort}`}</option>)}
  </SettingSelect>
}

export function WorkerSettings({ value, models, change }: Fields) {
  const { t } = useStudio()
  const rows = value.workerModelRoutes
  const patchRoute = (index: number, patch: Partial<WorkerModelRouteConfig>) => change({
    workerModelRoutes: rows.map((row, at) => at === index ? { ...row, ...patch } : row),
  })
  const move = (from: number, to: number) => {
    if (to < 0 || to >= rows.length) return
    const next = [...rows]
    const [selected] = next.splice(from, 1)
    if (selected) { next.splice(to, 0, selected); change({ workerModelRoutes: next }) }
  }
  return <section className="as-card as-fields">
    <h3>{t('workerRoutes')}</h3><p>{t('workersIntro')}</p><p className="as-muted">{t('workerRoutesHint')}</p>
    {rows.map((row, index) => <div className="as-setting-row as-fields" key={index}>
      <SettingText label={t('workerRouteId', { index: index + 1 })} value={row.id} maxLength={256} change={id => patchRoute(index, { id })} />
      <ModelEditor title={t('workerRoute', { index: index + 1 })} value={row} options={models} change={model => {
        if (model) change({ workerModelRoutes: rows.map((entry, at) => at === index ? { ...entry, reasoningEffort: undefined, ...model } : entry) })
      }} />
      <div className="as-actions">
        <Button disabled={index === 0} onClick={() => move(index, index - 1)} aria-label={t('moveRouteUp', { index: index + 1 })}>{t('moveUp')}</Button>
        <Button disabled={index === rows.length - 1} onClick={() => move(index, index + 1)} aria-label={t('moveRouteDown', { index: index + 1 })}>{t('moveDown')}</Button>
        <Button aria-label={t('removeRoute', { index: index + 1 })} onClick={() => change({ workerModelRoutes: rows.filter((_, at) => at !== index) })}>{t('remove')}</Button>
      </div>
    </div>)}
    <div className="as-actions"><Button disabled={rows.length >= 64} onClick={() => change({ workerModelRoutes: [...rows, { ...blankModel, id: '' }] })}>{t('addRoute')}</Button></div>
    {ROLES.map(role => <fieldset key={role} className="as-model-fields">
      <legend>{t('workerRole', { role: t(`role.${role}`) })}</legend>
      <WorkerSelection rows={rows} value={value.workerModelDefaults[role]} change={id => {
        const defaults = { ...value.workerModelDefaults }
        if (id) defaults[role] = id
        else delete defaults[role]
        change({ workerModelDefaults: defaults })
      }} />
    </fieldset>)}
    <SettingSelect label={t('workerPermission')} value={value.defaultWorkerPermission} change={permission => {
      if (permission === 'read-only' || permission === 'workspace-write') change({ defaultWorkerPermission: permission })
    }}>
      <option value="read-only">{t('permission.read-only')}</option>
      <option value="workspace-write">{t('permission.workspace-write')}</option>
    </SettingSelect>
    <p className="as-muted">{t('workerPermissionHint')}</p>
    {rows.map((row, index) => <fieldset key={index} className="as-model-fields"><legend>{row.id || t('workerRoute', { index: index + 1 })}</legend>
      <div className="as-model-grid">{([['capabilityTier', capabilities], ['costTier', costs], ['speedTier', speeds]] as const).map(([key, options]) =>
        <SettingSelect key={key} label={t(key)} value={row[key] ?? ''} change={choice => patchRoute(index, { [key]: choice || undefined })}>
          <option value="">{t('notSpecified')}</option>{options.map(option => <option key={option}>{option}</option>)}
        </SettingSelect>)}</div>
      {([['allowedRoles', routeRoles], ['taskProfiles', taskProfiles]] as const).map(([key, options]) => {
        const selected: readonly string[] = row[key] ?? (key === 'allowedRoles' ? ['worker'] : [])
        return <fieldset key={key}><legend>{t(key)}</legend>{options.map(option => <label key={option}>
          <input type="checkbox" checked={selected.includes(option)} onChange={event => {
            const next = event.currentTarget.checked ? [...selected, option] : selected.filter(item => item !== option)
            patchRoute(index, { [key]: key === 'allowedRoles' || next.length ? next : undefined })
          }} />{option}</label>)}</fieldset>
      })}
    </fieldset>)}
    {taskProfiles.map(role => <fieldset key={role} className="as-model-fields">
      <legend>{t('workerRole', { role })}</legend>
      <WorkerSelection rows={rows} value={value.workerModelDefaults[role]} change={id => {
        const defaults = { ...value.workerModelDefaults }
        if (id) defaults[role] = id
        else delete defaults[role]
        change({ workerModelDefaults: defaults })
      }} />
    </fieldset>)}
    <ModelEditor title={t('advisorModel')} value={value.advisorModel ?? null} options={models} disableLabel={t('notSpecified')}
      change={advisorModel => change({ advisorModel })} />
  </section>
}

export function GuardSettings({ value, models, change }: Fields) {
  const { t } = useStudio()
  // 缺省值仅用于显示，不能在打开设置或修改另一项时把它们写入旧配置草稿。
  const mode = value.guardMode ?? DEFAULT_GUARD_MODE, reviews = value.guardMaxReviews ?? DEFAULT_GUARD_MAX_REVIEWS
  return <section className="as-card as-fields"><h3>{t('section.security')}</h3>
    <SettingSelect label={t('guardMode')} value={mode} change={guardMode => {
      if (guardMode === 'semantic' || guardMode === 'off') change({ guardMode })
    }}>
      <option value="semantic">{t('guardMode.semantic')}</option><option value="off">{t('guardMode.off')}</option>
    </SettingSelect>
    <p className="as-muted">{t('guardModeHint')}</p>
    <ModelEditor title={t('guardModel')} value={value.guardModel ?? null} options={models} disableLabel={t('notSpecified')}
      change={guardModel => change({ guardModel })} />
    <p className="as-muted">{t('guardModelHint')}</p>
    <label className="as-setting-field">{t('guardMaxReviews')}
      <input type="number" min="0" max="3" step="1" required value={Number.isFinite(reviews) ? reviews : ''}
        onChange={event => change({ guardMaxReviews: event.currentTarget.valueAsNumber })} /></label>
    <p className="as-muted">{t('guardReviewsHint')}</p>
  </section>
}

/** 旧配置未记录合并策略时只在选择器上显示默认值，用户切换选项后才写入草稿。 */
export function WorkspaceProtectionSettings({ value, change }: Fields) {
  const { t } = useStudio()
  return <section className="as-card as-fields"><h3>{t('workspaceProtection')}</h3>
    <SettingSelect label={t('gitConcurrentMergeMode')} value={value.gitConcurrentMergeMode ?? DEFAULT_GIT_CONCURRENT_MERGE_MODE}
      change={mode => { if (isGitMergeMode(mode)) change({ gitConcurrentMergeMode: mode }) }}>
      <option value="auto-merge">{t('gitConcurrentMergeMode.auto-merge')}</option>
      <option value="keep-branch">{t('gitConcurrentMergeMode.keep-branch')}</option>
    </SettingSelect>
    <p className="as-muted">{t('gitConcurrentMergeHint')}</p>
  </section>
}

export function StorageSettings({ value, change, disabled, gcLocked }: Fields & { disabled: boolean; gcLocked: boolean }) {
  const { t } = useStudio(), policy = value.assetPolicy ?? DEFAULT_ASSET_POLICY
  const query = useMemo(() => createQuery(fetchAssetStorage, 10_000), []), result = useQuery(query), stats = result.data
  const gc = useAction(), [receipt, setReceipt] = useState<{ count: number; size: string }>()
  return <>
    <section className="as-card as-fields"><h3>{t('assetPolicy')}</h3><p className="as-muted">{t('assetPolicyHint')}</p>
      <fieldset className="as-setting-panel as-model-grid" disabled={disabled}>
        {assetFields.map(([key, min, max]) => <label key={key}>{t(`assetPolicy.${key}`)}
          <input type="number" min={min} max={max} step="1" required value={Number.isFinite(policy[key]) ? policy[key] : ''}
            onChange={event => change({ assetPolicy: { ...policy, [key]: event.currentTarget.valueAsNumber } })} /></label>)}
      </fieldset></section>
    <section className="as-card as-fields"><h3>{t('assetStorageUsage')}</h3>
      <QueryStatus query={result} reload={query.reload} />
      {stats && <><strong>{formatBytes(stats.managedBytes)} / {formatBytes(stats.quotaBytes)}</strong>
        <dl className="as-facts">{(['managedCount', 'referenceCount', 'pinnedCount', 'reclaimableCount'] as const).map(key => <div key={key}>
          <dt>{t(`assetStorage.${key}`)}</dt><dd>{stats[key]}{key === 'reclaimableCount' && ` · ${formatBytes(stats.reclaimableBytes)}`}</dd></div>)}</dl></>}
      <p className="as-muted">{t('assetGcHint')}</p>
      <div className="as-actions"><Button disabled={!stats || gc.busy || gcLocked} onClick={() => void gc.run(async () => {
        setReceipt(undefined)
        try {
          const result = await runAssetGc()
          setReceipt({ count: result.expiredCount, size: formatBytes(result.freedBytes) }); query.reconcile(() => result.stats)
        } catch (error) { query.reload(); throw error }
      })}>{t('assetGc')}</Button></div>
      {receipt && <p role="status" className="as-muted">{t(receipt.count ? 'assetGcResult' : 'assetGcNone', receipt)}</p>}
      {gc.failure !== undefined && <FailureNotice failure={gc.failure} />}
    </section></>
}

export function AdvancedSettings({ value, change, models }: Fields) {
  const { t } = useStudio()
  return <>
    <section className="as-card as-fields"><SettingText label={t('workDirectory')} hint={t('workDirectoryHint')} maxLength={4096}
      value={value.studioCwd} change={studioCwd => change({ studioCwd })} /></section>
    <section className="as-card as-fields"><h3>{t('initialModels')}</h3><p>{t('initialModelsHint')}</p>
      <ModelEditor title={t('role.assistant')} value={value.assistantModel} options={models} disableLabel={t('inheritance')}
        change={assistantModel => change({ assistantModel })} />
      <ModelEditor title={t('role.leader')} value={value.leaderModel} options={models} disableLabel={t('inheritance')}
        change={leaderModel => change({ leaderModel })} />
    </section>
  </>
}

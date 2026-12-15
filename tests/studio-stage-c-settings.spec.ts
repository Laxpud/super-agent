import { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { StudioConfigurationControl, studioConfiguration } from '../src/studio/configuration.ts'
import { StudioFeishuSetup } from '../src/studio/feishu-setup.ts'
import { StudioCredentials } from '../src/studio/settings-credentials.ts'
import { DEFAULT_GUARD_MAX_REVIEWS, DEFAULT_GUARD_MODE } from '../src/studio/settings-protocol.ts'
import { configurationChange } from '../src/studio/settings-schema.ts'

const signal = new AbortController().signal
const host = { stateDir: '/fixture-state', studioCwd: '/fixture-work', workerModelRoutes: [], workerModelDefaults: {}, defaultWorkerPermission: 'read-only' as const }
const guardModel = { provider: 'fixture', model: 'reviewer', reasoningEffort: 'low' }
type HostConfig = Parameters<typeof studioConfiguration>[0]

function fixture(initial: HostConfig = host) {
  const entry = { options: { config: initial } }
  const edit = vi.fn(async (target: typeof entry, change: (raw: HostConfig) => HostConfig) => { target.options.config = change(target.options.config) })
  const llm = { listProviders: () => [{ id: 'fixture' }], listModels: vi.fn(async () => [{ id: 'reviewer' }]),
    resolveModelInfo: vi.fn(async () => ({ provider: 'fixture', id: 'reviewer', reasoning: { efforts: [{ id: 'low' }] } })) }
  const ctx = { [Context.root]: {}, fiber: { entry }, get: (name: string) => name === 'configEditor' ? { entries: () => [entry], edit } : undefined, llm } as unknown as Context
  const mount = () => new StudioConfigurationControl(ctx, entry.options.config, { credentials: new StudioCredentials(ctx), credential: { state: 'none' },
    setup: new StudioFeishuSetup(), feishuState: () => 'disabled', quiesce: () => () => {} }).operations
  const read = () => mount().configuration({}, signal)
  const save = async (config: unknown) => {
    const api = mount(), { revision } = await api.configuration({}, signal)
    return api.saveConfiguration(configurationChange.parse({ config, revision, allowReload: true }), signal)
  }
  return { read, save, entry, edit, llm }
}

it('leaves Guard fields absent on legacy snapshots, parsed drafts and unrelated profile writes', async () => {
  const f = fixture(), { config } = await f.read()
  const parsed = configurationChange.parse({ config, revision: 'a'.repeat(64), allowReload: true })
  await f.save({ ...config, defaultWorkerPermission: 'workspace-write' })
  for (const value of [config, parsed.config, f.entry.options.config, (await f.read()).config]) {
    expect(value).not.toHaveProperty('guardMode')
    expect(value).not.toHaveProperty('guardMaxReviews')
  }
  expect(DEFAULT_GUARD_MODE).toBe('semantic')
  expect(DEFAULT_GUARD_MAX_REVIEWS).toBe(1)
})

it.each([
  { guardMode: 'semantic', guardMaxReviews: 1 }, { guardMode: 'off', guardMaxReviews: 0 },
  { guardMode: 'off', guardMaxReviews: 2 }, { guardMode: 'semantic', guardMaxReviews: 3 },
])('round-trips explicit $guardMode mode and $guardMaxReviews reviews, even after a legacy client saves', async policy => {
  const f = fixture(), legacy = (await f.read()).config
  const receipt = await f.save({ ...legacy, ...policy })
  expect(f.entry.options.config).toMatchObject(policy)
  expect(await f.read()).toMatchObject({ revision: receipt.revision, config: policy })
  await f.save({ ...legacy, defaultWorkerPermission: 'workspace-write' })
  expect((await f.read()).config).toMatchObject({ ...policy, defaultWorkerPermission: 'workspace-write' })
})

it('rejects unknown modes, out-of-range or fractional counts, and non-numeric counts without writing', async () => {
  const f = fixture(), { config } = await f.read()
  for (const patch of [{ guardMode: 'auto' }, { guardMode: null }, { guardMaxReviews: -1 }, { guardMaxReviews: 4 },
    { guardMaxReviews: 1.5 }, { guardMaxReviews: '1' }, { guardMaxReviews: null }]) {
    await expect(f.save({ ...config, ...patch })).rejects.toMatchObject({ name: 'ZodError' })
  }
  expect(f.edit).not.toHaveBeenCalled()
})

it('checks a selected Guard model against the live catalog and rechecks it when enabling semantic mode', async () => {
  const f = fixture(), { config } = await f.read()
  for (const patch of [{ provider: 'missing' }, { model: 'missing' }, { reasoningEffort: 'unsupported' }]) {
    await expect(f.save({ ...config, guardMode: 'off', guardModel: { ...guardModel, ...patch } })).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' })
  }
  expect(f.edit).not.toHaveBeenCalled()
  await f.save({ ...config, guardMode: 'off', guardModel })
  const stored = (await f.read()).config
  expect(stored).toMatchObject({ guardMode: 'off', guardModel })
  f.llm.listModels.mockResolvedValue([])
  await expect(f.save({ ...stored, guardMode: 'semantic' })).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' })
  expect(f.entry.options.config.guardMode).toBe('off')
  await f.save({ ...stored, guardMode: 'semantic', guardModel: null })
  expect(f.entry.options.config).toMatchObject({ guardMode: 'semantic', guardModel: null })
})

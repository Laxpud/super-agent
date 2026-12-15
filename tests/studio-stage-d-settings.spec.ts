import { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { StudioConfigurationControl, type studioConfiguration } from '../src/studio/configuration.ts'
import { StudioFeishuSetup } from '../src/studio/feishu-setup.ts'
import { StudioCredentials } from '../src/studio/settings-credentials.ts'
import { DEFAULT_GIT_CONCURRENT_MERGE_MODE } from '../src/studio/settings-protocol.ts'
import { configurationChange } from '../src/studio/settings-schema.ts'

const signal = new AbortController().signal
type HostConfig = Parameters<typeof studioConfiguration>[0]

function fixture() {
  const initial: HostConfig = { stateDir: '/fixture-state', studioCwd: '/fixture-work', workerModelRoutes: [], workerModelDefaults: {}, defaultWorkerPermission: 'read-only' }
  const entry = { options: { config: initial } }
  const edit = vi.fn(async (target: typeof entry, change: (raw: HostConfig) => HostConfig) => { target.options.config = change(target.options.config) })
  const ctx = { [Context.root]: {}, fiber: { entry }, get: (name: string) => name === 'configEditor' ? { entries: () => [entry], edit } : undefined } as unknown as Context
  const mount = () => new StudioConfigurationControl(ctx, entry.options.config, { credentials: new StudioCredentials(ctx), credential: { state: 'none' },
    setup: new StudioFeishuSetup(), feishuState: () => 'disabled', quiesce: () => () => {} }).operations
  const read = () => mount().configuration({}, signal)
  const save = async (config: unknown) => {
    const api = mount(), { revision } = await api.configuration({}, signal)
    return api.saveConfiguration(configurationChange.parse({ config, revision, allowReload: true }), signal)
  }
  return { entry, edit, read, save }
}

it('does not add the default merge mode to a legacy snapshot, draft, or unrelated profile write', async () => {
  const f = fixture(), { config, revision } = await f.read()
  expect(DEFAULT_GIT_CONCURRENT_MERGE_MODE).toBe('auto-merge')
  const draft = configurationChange.parse({ config, revision, allowReload: true })
  await f.save({ ...config, defaultWorkerPermission: 'workspace-write' })
  for (const value of [config, draft.config, f.entry.options.config, (await f.read()).config]) {
    expect(value).not.toHaveProperty('gitConcurrentMergeMode')
  }
})

it.each(['auto-merge', 'keep-branch'] as const)('persists explicit %s and retains it when a legacy client omits the field', async mode => {
  const f = fixture(), { config: legacy } = await f.read()
  const receipt = await f.save({ ...legacy, gitConcurrentMergeMode: mode })
  expect(f.entry.options.config.gitConcurrentMergeMode).toBe(mode)
  expect(await f.read()).toMatchObject({ revision: receipt.revision, config: { gitConcurrentMergeMode: mode } })
  await f.save({ ...legacy, defaultWorkerPermission: 'workspace-write' })
  expect((await f.read()).config).toMatchObject({ gitConcurrentMergeMode: mode, defaultWorkerPermission: 'workspace-write' })
})

it('rejects invalid merge modes before calling the profile editor', async () => {
  const f = fixture(), { config } = await f.read()
  for (const mode of ['merge', 'KEEP-BRANCH', 'auto-merge ', '', null, undefined]) {
    await expect(f.save({ ...config, gitConcurrentMergeMode: mode })).rejects.toMatchObject({ name: 'ZodError' })
  }
  expect(f.edit).not.toHaveBeenCalled()
})

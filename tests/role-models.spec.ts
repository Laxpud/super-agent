import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { ModelSelection } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { initializeRoleModel } from '../src/app/role-models.ts'
const contexts: Context[] = []
afterEach(async () => { await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose())); vi.restoreAllMocks() })
async function fixture() {
  const ctx = new Context(); contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx)
  const harness = await mountAgentLoopTestHarness(ctx)
  const agent = await harness.create(SessionId('role-model'), { provider: 'host', model: 'default', reasoningEffort: ReasoningEffortId('high') })
  const resolve = vi.spyOn(ctx.llm, 'resolveCallConfig').mockImplementation(async value => value)
  const flush = vi.fn(async () => {})
  ctx.reflect.provide('sessionPersistence', { flush })
  const assemble = () => ctx.systemPrompt.assemble({ agent, modelSelection: agent.model.current() })
  const record = (config: ModelSelection) => agent.session.append('request/header', { header: { config }, reason: 'initial' })
  return { agent, ctx, resolve, flush, assemble, record }
}
it('keeps prompt variables and initial routing on the role model without saving the host default', async () => {
  const { ctx, agent, assemble, record, flush } = await fixture()
  await initializeRoleModel(ctx, agent, { provider: 'worker-provider', model: 'worker-model' })
  expect((await assemble()).variables).toMatchObject({ provider: 'worker-provider', model: 'worker-model' })
  const selected = agent.model.current()!
  expect(selected).toEqual({ provider: 'worker-provider', model: 'worker-model' })
  expect(agent.session.snapshotEvents().some(event => event.type === 'model/selection')).toBe(true)
  expect(flush).toHaveBeenCalledOnce()
  record(selected)
  expect(agent.model.current()).toEqual(selected)
  expect((await assemble()).variables).toMatchObject({ provider: selected.provider, model: selected.model })
})
it('lets a later explicit selection win without changing the in-flight assembled step', async () => {
  const { ctx, agent, assemble } = await fixture()
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'one' })
  const inFlight = await assemble()
  const manual = { provider: 'manual', model: 'two', reasoningEffort: ReasoningEffortId('low') }
  agent.model.select(manual)
  expect(inFlight.variables).toMatchObject({ provider: 'worker', model: 'one' })
  expect(agent.model.current()).toEqual(manual)
  expect((await assemble()).variables).toMatchObject({ provider: manual.provider, model: manual.model })
})
it.each(['header', 'selection'])('preserves a resumed Session with existing %s', async kind => {
  const { ctx, agent, resolve } = await fixture()
  const existing = { provider: 'existing', model: 'keep' }
  if (kind === 'header') agent.session.append('request/header', { header: { config: existing }, reason: 'initial' })
  else agent.session.append('model/selection', existing)
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'new' })
  expect(resolve).not.toHaveBeenCalled()
})
it('inherits the host when unset and fails unavailable routes before recording a selection', async () => {
  const { ctx, agent, resolve, assemble } = await fixture()
  await initializeRoleModel(ctx, agent, null)
  expect((await assemble()).variables).toMatchObject({ provider: 'host', model: 'default' })
  resolve.mockRejectedValueOnce(new Error('unknown provider'))
  await expect(initializeRoleModel(ctx, agent, { provider: 'unknown', model: 'x' })).rejects.toThrow('unknown provider')
  expect(agent.session.snapshotEvents().some(event => event.type === 'model/selection')).toBe(false)
})

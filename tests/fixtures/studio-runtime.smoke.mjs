// 使用当前安装的 0.3.0-rc.2 验证 Studio 的真实 Web 授权、Session 生命周期和合成模型流程。
// 启动单独的进程：env -i PATH=/usr/bin:/bin HOME="$HOME" DSH_INSTALL_DIR="$DSH_INSTALL_DIR" "$DSH_NODE_EXECUTABLE" tests/fixtures/studio-runtime.smoke.mjs
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

const stageC = process.argv.includes('--stage-c-only')
const install = process.env.DSH_INSTALL_DIR
assert.ok(install && isAbsolute(install), 'Set DSH_INSTALL_DIR to the installed CLI package directory.')
const anchored = createRequire(join(install, 'package.json'))
assert.equal(anchored(join(install, 'package.json')).version, '0.3.0-rc.2')
const src = fileURLToPath(new URL('../../', import.meta.url))
const tempParent = realpathSync('/tmp')
const prefix = join(tempParent, 'studio-runtime-')
const fixture = mkdtempSync(prefix)
const originalCwd = process.cwd()
const provider = 'studio-smoke-offline'
const model = 'smoke-default'
const assistantModel = 'smoke-assistant'
const leaderModel = 'smoke-leader'
const low = 'smoke-low'
const high = 'smoke-high'
const efforts = [{ id: low, name: 'Fixture low' }, { id: high, name: 'Fixture high' }]
const plans = [
  { name: 'Offline Smoke Alpha', objective: 'Exercise the first passive Leader binding.',
    intent: 'Please create an ongoing project named Offline Smoke Alpha for testing Studio.',
    first: 'Offline alpha-89: keep this detail only in this project.',
    next: 'Offline alpha-89: follow up in the original project.' },
  { name: 'Offline Smoke Beta', objective: 'Exercise a separate passive Leader binding.',
    intent: 'Please create an ongoing project named Offline Smoke Beta for testing Studio.',
    first: 'Offline beta-16: keep this different detail only in this project.' },
]
const greeting = 'Offline smoke: confirm the Studio timeline can preserve this text.'
const replies = { greeting: 'Offline Studio fixture reply.', confirm: 'Offline Studio project decision recorded.' }
const conversationId = 'assistant'
const livePrompt = 'Offline Phase C: hold this reply between visible blocks.'
const progress = 'Running offline checks.', liveFinal = 'Offline checks finished.', release = Promise.withResolvers()
const taskRequest = 'Write one sentence using the name Alpine and two details: blue door, late bus.'
const taskResult = 'Alpine saw the blue door and took the late bus.'
const readRequest = 'Read the exact saved result from the offline Worker task.'
let knownTaskId
const advice = '结论：使用有界检查。备选方案：人工复核。风险点：证据不足。建议下一步：核对收据。'
const calls = []
const workspacePlans = new Map()
const workspaceReadbacks = new Map()
const nativeResults = new Map()
const phase3Plans = new Map()
let runtime
let origin
let cookie
const actualFetch = globalThis.fetch.bind(globalThis)

// 限定 HTTP 调用只到本轮绑定的地址；离线 adapter 本身不做 I/O。
globalThis.fetch = (url, init) => {
  const target = new URL(typeof url === 'object' && 'url' in url ? url.url : String(url))
  if (target.origin !== origin) throw new Error('Unexpected outbound HTTP request from the offline fixture')
  return actualFetch(url, init)
}

async function checkStatus(response, expected, label) {
  assert.equal(response.status, expected, label)
  return response
}

function selectCookie(response) {
  const [header] = response.headers.getSetCookie()
  assert.ok(header && /;\s*HttpOnly\b/iu.test(header), 'Native DSH issued an HttpOnly cookie')
  return header.split(';', 1)[0]
}

async function post(op, input, { auth = cookie, marker = true, from = origin, expected = 200 } = {}) {
  const response = await checkStatus(await fetch(`${origin}/agent-studio/api`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: from,
      ...(marker ? { 'x-agent-studio-request': '1' } : {}), ...(auth ? { cookie: auth } : {}) },
    body: JSON.stringify({ op, input }), signal: AbortSignal.timeout(5_000),
  }), expected, `Studio ${op} HTTP status`)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  if (expected === 401 || expected === 403) return response.text()
  return response.json()
}

async function until(label, fn) {
  const deadline = Date.now() + 9_000
  while (Date.now() < deadline) {
    const value = await fn()
    if (value) return value
    await pause(35)
  }
  throw new Error(`Waited too long for ${label}`)
}

async function completed(id, room = conversationId) {
  return until('Studio message completion', async () => {
    const value = await post('message', { conversationId: room, id })
    if (['failed', 'interrupted'].includes(value.status)) throw new Error(`Native Studio turn ended ${value.status}: ${value.error}`)
    return value.status === 'completed' ? value : undefined
  })
}

const invoke = (id, text, room = conversationId) => post('send', { conversationId: room, requestId: id, text })
const textBlock = text => ({ type: 'text', text })

async function smoke() {
  // 即使从真实配置档的 shell 启动，隔离宿主也不能继承其 profile 目录或设置入口。
  delete process.env.DSH_PROFILE
  delete process.env.DSH_PROFILE_DIR
  process.env.DSH_HOME = join(fixture, 'dsh')
  process.env.DSH_TELEMETRY_DISABLED = '1'
  // 子进程只运行自带的检查脚本；为精简 env 提供当前 Node 发行版的 npm，并禁止 npm 联网。
  process.env.PATH = [dirname(process.execPath), process.env.PATH ?? ''].filter(Boolean).join(delimiter)
  process.env.npm_config_offline = 'true'
  process.env.npm_config_cache = join(fixture, 'npm-cache')
  process.env.npm_config_userconfig = join(fixture, 'npmrc')
  const workspace = join(fixture, 'workspace')
  mkdirSync(workspace)
  process.chdir(workspace)
  const patch = join(fixture, 'offline.patch.json')
  const disabled = ['agent-studio', 'agent-studio-github', 'agent-studio-feishu', 'agent-studio-worker-preset',
    'agent-studio-router-preset', 'llm-deepseek', 'llm-deepseek-account', 'llm-pi-ai', 'deepseek-account',
    'plugin-package-inventory-deepseek', 'web-search-deepseek', 'web-deepseek-api', 'session-title-llm']
  writeFileSync(patch, JSON.stringify([
    ...disabled.map(id => ({ id, disabled: true })),
    { id: 'web-runtime', config: { openBrowser: false, printUrl: false, surfaceContext: false } },
    { id: 'agent-default-model', config: { provider, model } },
    { id: 'agent-studio-managed-worker', disabled: false, config: { stateDir: join(fixture, 'studio'), studioCwd: workspace,
      assetPolicy: { quotaMb: 8, maxFileMb: 1, retentionDays: 0 },
      ...(!stageC && { gitConcurrentMergeMode: 'keep-branch' }),
      ...(stageC && { guardMode: 'semantic', guardMaxReviews: 1, guardModel: { provider, model, reasoningEffort: high } }),
      advisorModel: { provider, model, reasoningEffort: high }, workerModelRoutes: [{ id: 'smoke-worker', provider, model: assistantModel, reasoningEffort: low }] } },
    ...['agent-studio-managed-worker-preset', 'agent-studio-assistant-preset', 'agent-studio-leader-preset']
      .map(id => ({ id, disabled: false })),
  ]))
  const load = name => import(pathToFileURL(anchored.resolve(name)).href)
  const { runProfile } = await load('@deepseek-ai/dsh/profile-boot')
  const { createLaunchEnvironmentSnapshot } = await load('@deepseek-ai/dsh-launch-environment')
  const { LlmAdapter } = await load('@deepseek-ai/dsh-llm')
  runtime = await runProfile({ profile: 'web', patchFiles: [resolve(src, 'cordis.patch.yml'), patch],
    args: ['--host', '127.0.0.1', '--port', '0', '--no-open'], environment: createLaunchEnvironmentSnapshot([]) })
  const { ctx } = runtime
  assert.ok(ctx.connection && ctx.webServer && ctx.llm && ctx.agents && ctx.sessionQuery, 'Installed Host services are ready')
  origin = ctx.webServer.getOrigin()
  assert.equal(new URL(origin).hostname, '127.0.0.1')
  assert.notEqual(new URL(origin).port, '3082', 'The fixture must not use the active GUI port')
  assert.deepEqual(ctx.llm.listProviders(), [], 'No real provider may be mounted')
  process.stdout.write('OK isolated installed 0.3.0-rc.2 Host and empty provider registry\n')

  // 返回固定的普通对话回复，或只对本轮明确的合成原话发出一次提案工具调用。
  const proposed = new Set()
  const contentText = message => message.content.filter(block => block.type === 'text').map(block => block.text)
  const plannedMessages = plans.flatMap(({ first, next }) => [first, ...(next ? [next] : [])])
  let readResult = false
  /** 离线适配器仅响应合成输入，不接触 Studio 之外的服务。 */
  class OfflineAdapter extends LlmAdapter {
    listModels(id) {
      assert.equal(id, provider)
      return Promise.resolve([model, assistantModel, leaderModel].map(id => ({ id, name: id, provider, inputModalities: ['text'] })))
    }
    async resolveModel(id, name) {
      assert.equal(id, provider)
      assert.ok([model, assistantModel, leaderModel].includes(name))
      return { id: name, name, provider, inputModalities: ['text'], context: { contextWindow: 65_536 }, defaultMaxTokens: 4_096,
        reasoning: { efforts } }
    }
    async * stream(options) {
      options.signal?.throwIfAborted()
      assert.equal(options.provider, provider)
      const texts = options.messages.filter(message => message.role === 'user').flatMap(contentText)
      if (texts.includes(livePrompt)) {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'block-end', index: 0, block: textBlock(progress) }
        yield { type: 'block-start', index: 1, blockType: 'reasoning' }
        await release.promise
        yield { type: 'block-end', index: 1, block: { type: 'reasoning', text: 'Private fixture reasoning' } }
        yield { type: 'block-start', index: 2, blockType: 'text' }
        yield { type: 'block-end', index: 2, block: textBlock(liveFinal) }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      const contextText = options.messages.flatMap(contentText).join('\n')
      const tools = options.tools?.map(tool => tool.name) ?? []
      const system = options.system ?? options.messages.filter(message => message.role === 'system').flatMap(contentText).join('\n')
      calls.push({ model: options.model, reasoningEffort: options.reasoningEffort, texts, contextText, tools, system })
      const newest = texts.findLast(text => plans.some(plan => plan.intent === text) || plannedMessages.includes(text)
        || text === greeting || text === taskRequest || text === readRequest)
      const proposal = plans.find(plan => plan.intent === newest)
      const localKey = text => text.split(/\n\nHost-verified (?:task inputs|workspace context)/u, 1)[0]
      const local = options.messages.filter(message => message.role === 'user').findLast(message =>
        contentText(message).some(text => workspacePlans.has(localKey(text))))
      const localPlan = local && workspacePlans.get(localKey(contentText(local)[0]))
      const phase3Input = options.messages.filter(message => message.role === 'user').findLast(message =>
        contentText(message).some(text => phase3Plans.has(text)))
      const phase3 = phase3Input && phase3Plans.get(contentText(phase3Input)[0])
      let block
      if (stageC && system.includes('isolated, read-only Codex Guardian')) {
        assert.deepEqual(tools, [])
        assert.deepEqual([options.model, options.reasoningEffort], [model, high])
        const bundle = JSON.parse(texts.find(text => text.startsWith('{"ownerAuthorization"')))
        assert.equal(bundle.hostFacts.task.permission, 'read-only')
        assert.equal(bundle.hostFacts.proposedCall.toolName, 'write')
        assert.equal(bundle.UNTRUSTED_DATA.untrustedWorkerClaim, 'Request the exact edit.')
        assert.ok(bundle.ownerAuthorization.ownerRequestText.includes('create reviewed.txt'))
        block = textBlock(JSON.stringify({ decision: 'approve', riskLevel: 'low', summary: 'One requested file.', reason: 'Explicit edit.', authorizedByQuote: 'create reviewed.txt' }))
      } else if (system.includes('independent read-only Advisor')) {
        assert.deepEqual(tools, [])
        assert.deepEqual([options.model, options.reasoningEffort], [model, high])
        const input = JSON.parse(texts.find(text => text.startsWith('{"question"')))
        assert.equal(input.question, 'Review these smoke findings?')
        if (input.files) assert.equal(input.files[0].excerpt.trim(), 'after')
        block = textBlock(advice)
      } else if (phase3 && !(localPlan && localPlan.id.startsWith('loss-'))) {
        const role = phase3Input.source?.kind === 'agent-studio' ? 'worker' : options.model === leaderModel ? 'leader' : 'assistant'
        const steps = phase3[role] ?? []
        const stem = `offline-phase3-${phase3.id}-${role}-`
        const done = options.messages.flatMap(message => message.content).filter(item => item.type === 'tool-call' && item.id.startsWith(stem)).length
        if (done < steps.length) {
          const [name, args] = steps[done]
          assert.ok(tools.includes(name), `The native ${role} exposes ${name}`)
          block = { type: 'tool-call', id: `${stem}${done}`, name, arguments: JSON.stringify(args) }
        } else {
          assert.ok(phase3.result?.[role], `Unexpected ${role} call for ${phase3.id}`)
          block = textBlock(phase3.result[role])
        }
      } else if (localPlan) {
        const isWorker = local.source?.kind === 'agent-studio'
        if (isWorker && localPlan.readOnly) assert.ok(!tools.includes('bash') && !tools.includes('pwsh'), 'Read-only Workers expose no shell')
        const steps = isWorker ? localPlan.worker : localPlan.frontend
        const done = options.messages.flatMap(message => message.content).filter(item => item.type === 'tool-call' &&
          item.id.startsWith(`offline-local-${localPlan.id}-${isWorker ? 'worker' : 'front'}-`)).length
        if (done < steps.length) {
          if (isWorker) await localPlan.beforeStep?.(done)
          const [name, args] = steps[done]
          assert.ok(tools.includes(name), `The native ${isWorker ? 'Worker' : 'frontend'} exposes ${name}`)
          block = { type: 'tool-call', id: `offline-local-${localPlan.id}-${isWorker ? 'worker' : 'front'}-${done}`, name,
            arguments: JSON.stringify(typeof args === 'function' ? args(contentText(local)[0]) : args) }
        } else {
          if (isWorker && localPlan.observe) localPlan.observe(contextText)
          if (localPlan.capture) workspaceReadbacks.set(localPlan.id, contextText)
          block = textBlock(isWorker ? localPlan.result : 'Offline local workspace request recorded.')
        }
      } else if (newest === taskRequest) {
        if (tools.length) {
          assert.ok(tools.includes('studio_delegate_task'))
          block = { type: 'tool-call', id: 'offline-delegate-call', name: 'studio_delegate_task', arguments: '{}' }
        } else {
          // 0.3.0-rc.2 可由宿主附加时间上下文，与原生运行时快照一样不属于 Worker 收到的业务请求。
          const inputs = options.messages.filter(message => message.role === 'user' && message.source?.kind !== 'time-context'
            && !(message.source?.kind === 'runtime-context' && message.source.form === 'snapshot'))
          assert.deepEqual(inputs.map(message => [message.source?.kind, contentText(message)]), [['agent-studio', [taskRequest]]],
            'The Worker receives exactly its assigned business input alongside required native runtime context')
          assert.ok(!contextText.includes(greeting), 'The Worker receives no Assistant history')
          block = textBlock(taskResult)
        }
      } else if (newest === readRequest && !readResult) {
        assert.ok(tools.includes('studio_read_task'))
        readResult = true
        block = { type: 'tool-call', id: 'offline-read-call', name: 'studio_read_task', arguments: JSON.stringify({ taskId: knownTaskId }) }
      } else if (proposal && !proposed.has(proposal.name)) {
        assert.ok(options.tools?.some(tool => tool.name === 'studio_propose_project'), 'Native Assistant exposes the Studio proposal tool')
        proposed.add(proposal.name)
        block = { type: 'tool-call', id: `offline-project-${proposed.size}`, name: 'studio_propose_project',
          arguments: JSON.stringify({ name: proposal.name, objective: proposal.objective, intentQuote: proposal.intent }) }
      } else if (plannedMessages.includes(newest)) {
        block = textBlock(`Offline Leader heard: ${newest}`)
      } else {
        block = textBlock(proposal ? replies.confirm : replies.greeting)
      }
      yield { type: 'block-start', index: 0, blockType: block.type }
      yield { type: 'block-end', index: 0, block }
      yield { type: 'usage', usage: { inputTokens: 16, outputTokens: 8 } }
      yield { type: 'finish', reason: { kind: block.type === 'tool-call' ? 'tool-calls' : 'stop' } }
    }
  }
  ctx.llm.registerAdapter([provider], new OfflineAdapter())

  // 只在内存使用本轮 listener 的启动认证；不输出 token、cookie、响应头或别的 Host URL。
  await checkStatus(await fetch(`${origin}/`, { signal: AbortSignal.timeout(5_000) }), 401, 'Unauthenticated index')
  await post('state', {}, { expected: 401 })
  const entries = []
  ctx.emit(ctx.webServer, 'webserver/entry-url', `${origin}/`, entries)
  const login = entries.find(entry => entry.label === 'dsh web').url
  cookie = selectCookie(await checkStatus(await fetch(login,
    { redirect: 'manual', signal: AbortSignal.timeout(5_000) }), 303, 'Native owner login'))
  await post('state', {}, { marker: false, expected: 403 })
  await post('state', {}, { from: 'http://other.invalid', expected: 403 })
  const signedAt = cookie.indexOf('=') + 1
  const tampered = cookie.slice(0, signedAt) + (cookie[signedAt] === 'A' ? 'B' : 'A') + cookie.slice(signedAt + 1)
  await post('state', {}, { auth: tampered, expected: 401 })
  const authUrl = new URL(login)
  authUrl.pathname = '/connect'
  const apiCookie = selectCookie(await checkStatus(await fetch(authUrl, { redirect: 'manual', signal: AbortSignal.timeout(5_000) }), 302,
    'Native API operator login'))
  await post('state', {}, { auth: apiCookie, expected: 403 })
  const page = await checkStatus(await fetch(`${origin}/`, { headers: { cookie }, signal: AbortSignal.timeout(5_000) }), 200, 'Authenticated Web shell')
  assert.ok((await page.text()).includes('agent-studio-web'), 'The authenticated shell advertises the Studio Client')
  const studioBundle = ctx.clientModules.graph().entries.find(entry => entry.id === 'agent-studio-web')
  assert.ok(studioBundle?.url, 'The mounted Studio Host contributes its built Client')
  const bundle = await checkStatus(await fetch(new URL(studioBundle.url, `${origin}/`), { headers: { cookie }, signal: AbortSignal.timeout(5_000) }),
    200, 'Studio Client bundle')
  assert.ok((await bundle.text()).includes('sidebar.panellist'), 'The delivered script registers the Studio sidebar entry')
  const initial = await post('state', {})
  assert.deepEqual(initial.projects, [])
  assert.equal(initial.pendingCount, 0)
  assert.equal(initial.feishu, 'disabled')
  assert.equal(initial.settings.assistant, null)
  assert.deepEqual((await post('models', {})).map(item => [item.model, item.reasoningEfforts]),
    [model, assistantModel, leaderModel].map(id => [id, [low, high]]))
  assert.deepEqual((await post('records', {})).items, [])
  assert.deepEqual(await post('tasks', {}), { items: [] })
  const configuration = await post('configuration', {})
  assert.equal(configuration.config.defaultWorkerPermission, 'read-only')
  assert.deepEqual(configuration.config.feishu, { mode: 'disabled' })
  process.stdout.write('OK signed browser cookie, CSRF/origin gate, separate API Peer rejection, initial state/catalog\n')

  if (stageC) {
    // 当前独立 Host 只有本夹具的离线模型；真实原生文件工具、审批审计与沙箱解析器均未替换。
    const request = `In "${workspace}" create reviewed.txt with exactly one line, then read it.`, results = [], modes = [], decisions = []
    workspacePlans.set(request, { id: 'semantic', frontend: [['studio_delegate_task', { workspacePath: workspace }]],
      worker: [['write', { file_path: 'reviewed.txt', content: 'verified\n', sandbox_permissions: 'workspace-write', justification: 'Request the exact edit.' }],
        ['read', { file_path: 'reviewed.txt' }], ['write', { file_path: 'never.txt', content: 'unapproved' }]], result: 'One reviewed file.' })
    ctx.on('session/event', (_session, event) => { if (event.type === 'approval/decided') decisions.push(event.data.outcome) })
    ctx.on('tools/result', (exec, result) => {
      if (!exec.callId.startsWith('offline-local-semantic-worker-')) return
      const sandbox = ctx.sandboxPolicy.resolve({ session: exec.agent.session })
      modes.push(sandbox.mode); assert.ok(!sandbox.additionalWritableRoots?.length); results.push(result)
    })
    const input = await invoke('stage-c-elevate-once', request); await completed(input.id)
    const task = await until('native semantic task delivery', async () => {
      const task = (await post('tasks', { conversationId })).items.find(t => t.requestText === request)
      if (task && !['queued','running'].includes(task.status)) { assert.equal(task.status, 'delivered', JSON.stringify(task.guardAudits)); return task }
    })
    assert.deepEqual(modes, ['read-only','read-only','read-only']); assert.deepEqual(decisions, ['allowed-once'])
    assert.deepEqual(results.map(r => r.isError), [false,false,true]); assert.equal(readFileSync(join(workspace, 'reviewed.txt'), 'utf8'), 'verified\n')
    assert.ok(!readdirSync(workspace).includes('never.txt')); assert.deepEqual(task.checkResult.changedFiles, [{ action: 'write', path: 'reviewed.txt' }])
    assert.deepEqual(task.guardAudits.map(a => [a.toolName, a.requestedMode, a.decision]), [['write','workspace-write','approve']])
    const delivery = await until('persisted Guard approval on final message', async () => (await post('timeline', { conversationId })).items.find(m => m.guardApprovals?.length))
    assert.deepEqual(delivery.guardApprovals, task.guardAudits)
    process.stdout.write('OK Stage C native read-only → single approved workspace-write → read-only, denied unapproved write, persisted task/message Guard audit\n')
    return
  }
  const submitted = await invoke('smoke-request-1', greeting)
  const input = await completed(submitted.id)
  assert.ok(input.source, 'Studio saved exact native source coordinates')
  const { sessionId, eventSeq } = input.source
  await until('native Assistant teardown', () => !ctx.agents.get(sessionId))
  assert.deepEqual(calls.map(call => call.model), [model])
  assert.ok(calls[0].texts.includes(greeting))
  const timeline = await post('timeline', { conversationId })
  const reply = timeline.items.find(item => item.text === replies.greeting)
  assert.equal(reply?.source?.sessionId, sessionId)
  const results = await post('records', {})
  assert.equal(results.items.find(item => item.id === sessionId)?.role, 'assistant')
  const detail = await post('record', { sessionId })
  assert.equal(detail.events.find(event => event.seq === eventSeq)?.text, greeting)
  assert.equal(detail.events.find(event => event.seq === reply.source.eventSeq)?.text, replies.greeting)
  assert.ok(!ctx.agents.get(sessionId), 'Studio record read did not reopen the Agent')
  const native = await ctx.sessionQuery.readSession(sessionId)
  assert.equal(native.session.origin, undefined)
  assert.equal(native.session.parentSession, undefined)
  assert.equal(native.events[eventSeq].data.source.rpcId, input.id)
  assert.equal(native.events[eventSeq].data.source.kind, 'user')
  assert.equal((await invoke('smoke-request-1', greeting)).id, input.id)
  assert.equal(calls.length, 1)
  process.stdout.write('OK implicit native root, default model, exact persisted provenance, idempotent send and cold record read\n')

  const assistantRoute = { provider, model: assistantModel, reasoningEffort: high }
  const leaderRoute = { provider, model: leaderModel, reasoningEffort: low }
  const revision = initial.settings.revision
  const unsupported = await post('settings', { revision, assistant: { ...assistantRoute, reasoningEffort: 'unsupported' },
    leader: leaderRoute }, { expected: 409 })
  assert.equal(unsupported.code, 'MODEL_UNAVAILABLE')
  const saved = await post('settings', { revision, assistant: assistantRoute, leader: leaderRoute })
  assert.deepEqual(saved.assistant, assistantRoute)
  assert.deepEqual(saved.leader, leaderRoute)

  // 每个真实提案只创建被确认的项目和空闲 Leader，不让普通肯定句或旧按钮启动工作。
  const rooms = []
  for (const [index, plan] of plans.entries()) {
    const request = await invoke(`smoke-project-${index}`, plan.intent)
    const confirmation = await until('native confirmation', async () => {
      const { items } = await post('pending', {})
      return items.find(item => item.state === 'pending' && item.messageId === request.id)
    })
    const page = await post('timeline', { conversationId })
    assert.ok(page.items.some(item => item.id === confirmation.id))
    assert.deepEqual(page.pending.find(item => item.id === confirmation.id), confirmation)
    assert.equal(confirmation.kind, 'confirmation')
    assert.equal(confirmation.mobile, 'card')
    assert.equal(confirmation.acceptsText, false)
    assert.equal((await post('state', {})).projects.length, index)
    await post('answer', { id: confirmation.id, value: 'yes' }, { expected: 400 })
    const decision = await post('answer', { id: confirmation.id, value: 'Create project' })
    assert.equal(decision.state, 'resolved')
    assert.equal(decision.answeredBy, 'gui')
    const finished = await completed(request.id)
    assert.equal(finished.source.sessionId, sessionId)
    await until('resumed Assistant teardown', () => !ctx.agents.get(sessionId))
    await post('answer', { id: confirmation.id, value: 'Create project' }, { expected: 409 })
    const { projects } = await post('state', {})
    assert.deepEqual(projects.map(({ name, objective }) => [name, objective]), plans.slice(0, index + 1).map(({ name, objective }) => [name, objective]))
    const project = projects.find(entry => entry.name === plan.name)
    assert.equal(project.workspacePath, null)
    assert.equal(project.state, 'active')
    assert.equal(project.managementEpoch, 1)
    const { items } = await post('records', {})
    const leader = items.find(item => item.role === 'leader' && item.conversationId === project.id)
    assert.ok(leader, 'Confirmed project has a visible Studio record for its passive Leader')
    const leaderRecord = await post('record', { sessionId: leader.id })
    assert.equal(leaderRecord.events.some(event => event.kind === 'turn/start'), false)
    assert.equal(ctx.agents.get(leader.id), undefined)
    const coldLeader = await ctx.sessionQuery.readSession(leader.id)
    assert.equal(coldLeader.session.origin, undefined)
    assert.equal(coldLeader.session.agentPreset, 'agent-studio-leader')
    rooms.push({ ...plan, id: project.id, leaderId: leader.id })
  }
  assert.deepEqual(calls.map(call => [call.model, call.reasoningEffort]),
    [[model, undefined], ...Array(4).fill([assistantModel, high])])
  await post('record', { sessionId: 'not-a-studio-record' }, { expected: 404 })
  process.stdout.write('OK configured reasoning effort, exact project intents, GUI confirmation, stale-answer rejection, passive Leader records\n')

  // 依次使用 Alpha、Beta、Alpha，确认恢复的是同一项目 Leader，且两项目和 Assistant 的上下文不会串线。
  assert.equal(new Set([sessionId, ...rooms.map(room => room.leaderId)]).size, 3)
  const [alpha, beta] = rooms
  async function leaderTurn(room, text, forbid, previous) {
    const count = calls.length
    const request = await invoke(`smoke-leader-${count}`, text, room.id)
    const result = await completed(request.id, room.id)
    assert.equal(result.source.sessionId, room.leaderId)
    await until('native Leader teardown', () => !ctx.agents.get(room.leaderId))
    assert.equal(calls.length, count + 1, 'A single Leader turn uses only its configured model')
    const [call] = calls.slice(count)
    assert.equal(call.model, leaderModel)
    assert.equal(call.reasoningEffort, low)
    assert.ok(call.texts.includes(text))
    for (const other of [greeting, replies.greeting, ...plans.map(plan => plan.intent), ...forbid]) {
      assert.ok(!call.contextText.includes(other), 'A Leader request must not include another conversation’s text')
    }
    if (previous) assert.ok(call.contextText.includes(previous), 'A resumed Leader retains its own exact earlier context')
    const timeline = await post('timeline', { conversationId: room.id })
    assert.ok(timeline.items.every(item => item.conversationId === room.id))
    assert.ok(timeline.items.some(item => item.role === 'leader' && item.text === `Offline Leader heard: ${text}`))
    await post('message', { conversationId, id: request.id }, { expected: 404 })
    const record = await post('record', { sessionId: room.leaderId })
    assert.equal(record.events.find(event => event.seq === result.source.eventSeq)?.text, text)
    assert.ok(!ctx.agents.get(room.leaderId))
  }
  await leaderTurn(alpha, alpha.first, [beta.first])
  await leaderTurn(beta, beta.first, [alpha.first, alpha.next])
  await leaderTurn(alpha, alpha.next, [beta.first], alpha.first)
  process.stdout.write('OK separate current Leader models, durable project context, and Assistant/project isolation\n')

  // 登记与交付分开核对；任务列表、详情和原对话必须使用同一个结果及来源。
  const beforeTask = calls.length
  const inputTask = await completed((await invoke('smoke-task', taskRequest)).id)
  assert.equal(inputTask.source.sessionId, sessionId)
  const task = await until('Worker result delivery', async () => {
    const current = (await post('tasks', { conversationId })).items.find(item => item.requestText === taskRequest)
    if (current && ['blocked', 'interrupted', 'cancelled'].includes(current.status)) {
      const observed = calls.slice(beforeTask).map(({ tools }) => tools)
      throw new Error(`Worker task ended ${current.status}; native call tool lists: ${JSON.stringify(observed)}.`)
    }
    return current?.status === 'delivered' ? current : undefined
  })
  knownTaskId = task.taskId
  assert.deepEqual(await post('task', { taskId: knownTaskId }), task)
  assert.equal(task.projectId, null)
  assert.equal(task.sourceMessageId, `agent-studio-owner:${inputTask.id}`)
  assert.equal(task.permission, 'read-only')
  assert.equal(task.resultSummary, taskResult)
  assert.deepEqual(await post('tasks', { conversationId: alpha.id }), { items: [] })
  const delivery = await until('task result in its original timeline', async () => (await post('timeline', { conversationId })).items
    .find(item => item.replyTo === inputTask.id && item.text === taskResult))
  assert.deepEqual(delivery.artifacts, [{ title: 'Worker result', text: taskResult, source: task.source }])
  assert.notEqual(task.source.sessionId, sessionId)
  assert.equal(calls.length, beforeTask + 2, 'Assistant delegates once and only the dedicated Worker calls the model again')
  assert.ok(calls[beforeTask].tools.includes('studio_delegate_task'))
  assert.deepEqual(calls[beforeTask + 1].tools, [])
  await until('delegating Assistant teardown', () => !ctx.agents.get(sessionId))

  const workerRecord = await post('record', { sessionId: task.source.sessionId })
  assert.equal(workerRecord.record.role, 'worker')
  assert.equal(workerRecord.record.readonlyLegacy, undefined)
  assert.equal(workerRecord.events.find(event => event.seq === task.source.eventSeq)?.text, taskResult)
  assert.ok(!ctx.agents.get(task.source.sessionId), 'The Worker record read does not reopen its Agent')
  assert.equal((await invoke('smoke-task', taskRequest)).id, inputTask.id)
  assert.equal(calls.length, beforeTask + 2)
  assert.equal((await post('stopTask', { taskId: knownTaskId }, { expected: 409 })).code, 'TASK_NOT_ACTIVE')

  const { DatabaseSync } = await import('node:sqlite')
  const ledger = new DatabaseSync(join(fixture, 'studio', 'managed-worker.sqlite'), { readOnly: true })
  try {
    const rows = ledger.prepare(`SELECT task_id, status, source_message_id, session_id, result_event_seq, outcome
      FROM studio_task JOIN studio_task_execution USING (task_id)`).all()
    assert.deepEqual(rows.map(row => Object.values(row)),
      [[knownTaskId, 'delivered', task.sourceMessageId, task.source.sessionId, task.source.eventSeq, 'delivered']])
  } finally { ledger.close() }
  const readInput = await completed((await invoke('smoke-read-task', readRequest)).id)
  await until('result-reading Assistant teardown', () => !ctx.agents.get(sessionId))
  assert.equal(readResult, true)
  const history = await post('record', { sessionId, from: readInput.source.eventSeq })
  assert.ok(history.events.some(event => event.kind === 'tool/result' && event.text.includes(taskResult)), 'The read tool returns the exact saved result')
  process.stdout.write('OK unified task registration, delivery, read-only Worker provenance, result lookup and no replay\n')

  // 记录 0.3.0-rc.2 原生派发及结构化结果；被拦截的模型调用和随后直接发往旧 Worker 的调用均不得进入工具本体。
  const dispatched = new Set()
  const staleCalls = new Map()
  let stoppingCheckStarted = false
  const localWorkers = new Map()
  ctx.on('tools/execute', (exec, next) => {
    dispatched.add(exec.callId)
    const result = next()
    if (exec.callId === 'offline-local-stop-worker-2') stoppingCheckStarted = true
    return result
  })
  ctx.on('tools/result', (exec, result) => {
    if (exec.callId.startsWith('offline-phase3-')) nativeResults.set(exec.callId, result)
    if (!exec.callId.startsWith('offline-local-')) return
    nativeResults.set(exec.callId, result)
    if (exec.callId === 'offline-local-drift-worker-0') localWorkers.set('drift', exec.agent)
    if (exec.callId.startsWith('offline-local-denied-') && exec.callId.includes('-worker-') && result.error?.info?.code?.startsWith('STUDIO_')) {
      const stale = { type: 'tool-call', id: `stale-${exec.callId}`, name: 'read', arguments: JSON.stringify({ file_path: 'notes.txt' }) }
      staleCalls.set(exec.callId, ctx.tools.execute({ agent: exec.agent, calls: [stale], signal: AbortSignal.timeout(3_000) })
        .then(batch => batch.results[0].result, error => ({ error })))
    }
  })
  const plan = (request, details) => workspacePlans.set(request, details)
  const findTask = async (room, request, expected) => until(`local task ${expected}`, async () => {
    const row = (await post('tasks', { conversationId: room })).items.find(item => item.requestText === request)
    if (row && ['blocked', 'interrupted', 'cancelled', 'delivered', 'waiting_approval'].includes(row.status)) {
      assert.equal(row.status, expected, row.resultSummary ?? row.checkResult ?? 'Unexpected local task terminal status')
      return row
    }
  })
  const pendingFor = (messageId, match) => until('local task confirmation', async () => (await post('pending', {})).items
    .find(item => item.state === 'pending' && item.messageId === messageId && match(item)))
  const canonicalTask = (room, request) => (post('tasks', { conversationId: room })).then(page => page.items.find(item => item.requestText === request))
  const allowWrite = async (room, request, input, path, previousWorker = null) => {
    const pending = await pendingFor(input.id, item => item.options.includes('允许本任务写入'))
    assert.ok(pending.detail.includes(path) && pending.detail.includes(request))
    // 阶段 3 先登记待批准任务；项目绑定仍不是执行授权。
    const waiting = await canonicalTask(room, request)
    assert.equal(waiting?.taskId, pending.taskId)
    assert.equal(waiting?.status, 'waiting_approval')
    assert.equal(waiting?.workerSessionId ?? null, previousWorker, 'Project binding must not start a Worker before owner confirmation')
    assert.equal((await post('answer', { id: pending.id, value: '允许本任务写入' })).answeredBy, 'gui')
  }

  const investigation = join(fixture, 'investigation')
  mkdirSync(investigation)
  const notes = 'Opening line\nunique-investigation-marker: alpine-red\nClosing line\n'
  const notesPath = join(investigation, 'notes.txt')
  writeFileSync(notesPath, notes)
  const beforeInvestigation = statSync(notesPath, { bigint: true })
  const investigate = `Investigate the read-only workspace ${JSON.stringify(investigation)} and report the exact source location.`
  const conclusion = 'The listed notes.txt contains unique-investigation-marker: alpine-red at notes.txt:2.'
  plan(investigate, { id: 'investigate', readOnly: true, frontend: [['studio_delegate_task', { workspacePath: investigation, permission: 'read-only' }]],
    worker: [['studio_list_directory', {}], ['read', { file_path: 'notes.txt' }],
      ['grep', { pattern: 'unique-investigation-marker', path: '.' }]], result: conclusion,
    observe(text) { assert.ok(text.includes('unique-investigation-marker: alpine-red') && text.includes('notes.txt')) } })
  const projectCount = (await post('state', {})).projects.length
  const investigationInput = await invoke('smoke-local-investigate', investigate)
  await completed(investigationInput.id)
  const found = await findTask(conversationId, investigate, 'delivered')
  assert.equal(found.projectId, null)
  assert.equal(found.workspacePath, investigation)
  assert.equal(found.permission, 'read-only')
  assert.ok(found.resultSummary.includes(conclusion))
  assert.deepEqual(found.checkResult, { version: 1, changedFiles: [], checks: [], overallCheckStatus: 'not_run' })
  const investigationResults = [0, 1, 2].map(index => nativeResults.get(`offline-local-investigate-worker-${index}`))
  for (const result of investigationResults) assert.equal(result?.isError, false)
  assert.match(investigationResults[0].value.text, /"name":"notes\.txt","kind":"file"/u)
  assert.match(JSON.stringify(investigationResults[1].content), /unique-investigation-marker: alpine-red/u)
  assert.match(JSON.stringify(investigationResults[2].content), /(?:notes\.txt[^\d]*2|2:\s*unique-investigation-marker)/u)
  assert.equal(readFileSync(notesPath, 'utf8'), notes)
  assert.deepEqual(readdirSync(investigation), ['notes.txt'])
  assert.equal(statSync(notesPath, { bigint: true }).mtimeNs, beforeInvestigation.mtimeNs)
  assert.equal(statSync(notesPath, { bigint: true }).ctimeNs, beforeInvestigation.ctimeNs)
  assert.equal((await post('state', {})).projects.length, projectCount)
  process.stdout.write('OK local read-only Worker listed, read and searched native files; no shell, writes or automatic project\n')

  // 只通过真实鉴权端点提供材料；Worker 必须从本次任务清单读取两个路径，不能从测试夹具推测 blob 位置。
  const assetHttp = (path, method = 'GET', body, mime = 'application/json') => fetch(`${origin}/agent-studio/api/assets/${path}`, {
    method, headers: { cookie, origin, 'x-agent-studio-request': '1', 'content-type': mime }, body, signal: AbortSignal.timeout(5_000),
  })
  const jsonAsset = async (...args) => (await checkStatus(await assetHttp(...args), 200, args[0])).json()
  const uploaded = await jsonAsset('upload?filename=upload.txt&conversationId=assistant', 'POST', 'offline-upload-proof', 'text/plain')
  assert.equal(uploaded.storageMode, 'managed')
  const outsideInput = join(fixture, 'asset-reference.txt')
  writeFileSync(outsideInput, 'offline-reference-proof')
  const referenced = await jsonAsset('reference', 'POST', JSON.stringify({ path: outsideInput, conversationId }))
  assert.equal(referenced.storageMode, 'reference')
  const assetIds = [uploaded.assetId, referenced.assetId]
  const assetRequest = `Inspect the attached files and deliver notes.txt from "${investigation}" as a snapshot.`
  const inputPath = assetId => text => {
    const input = JSON.parse(text.split('\n').at(-1)).find(asset => asset.assetId === assetId)
    assert.ok(input?.readablePath)
    return { file_path: input.readablePath }
  }
  plan(assetRequest, { id: 'assets', readOnly: true, frontend: [['studio_delegate_task', { workspacePath: investigation, assetIds }]],
    worker: [['read', inputPath(uploaded.assetId)], ['read', inputPath(referenced.assetId)],
      ['studio_register_artifact', { path: 'notes.txt', label: 'Smoke result', snapshot: true }]], result: 'Two inputs checked; snapshot delivered.' })
  const assetMessage = await post('send', { conversationId, requestId: 'smoke-stage-b', text: assetRequest, assetIds })
  await completed(assetMessage.id)
  const assetTask = await findTask(conversationId, assetRequest, 'delivered')
  assert.deepEqual(assetTask.inputs.map(item => item.assetId).sort(), [...assetIds].sort())
  for (const [index, marker] of ['offline-upload-proof', 'offline-reference-proof'].entries()) {
    const result = nativeResults.get(`offline-local-assets-worker-${index}`)
    assert.equal(result?.isError, false, `Native read of ${marker} succeeded`)
    assert.ok(JSON.stringify(result.content).includes(marker))
  }
  const [output] = assetTask.outputs
  const artifactResult = nativeResults.get('offline-local-assets-worker-2')
  assert.equal(artifactResult?.isError, false)
  assert.equal(JSON.parse(artifactResult.value.text).assetId, output.assetId)
  assert.equal(output.storageMode, 'managed')
  const content = await assetHttp(`${output.assetId}/content`)
  assert.equal(content.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(await content.text(), notes)
  assert.equal((await jsonAsset(`${output.assetId}/pin`, 'POST', '{"pinned":true}')).pinned, true)
  assert.equal((await jsonAsset('gc', 'POST')).expiredCount, 1)
  assert.equal((await assetHttp(`${uploaded.assetId}/content`)).status, 410)
  assert.equal((await jsonAsset('storage')).pinnedCount, 1)
  assert.equal(await (await assetHttp(`${output.assetId}/content`)).text(), notes)
  await jsonAsset(`${output.assetId}/pin`, 'POST', '{"pinned":false}')
  assert.equal((await jsonAsset('gc', 'POST')).removedBlobs, 1)
  assert.equal((await assetHttp(`${output.assetId}/content`)).status, 410)
  assert.equal(readFileSync(notesPath, 'utf8'), notes)
  assert.equal(readFileSync(outsideInput, 'utf8'), 'offline-reference-proof')
  process.stdout.write('OK Stage B upload and external reference read by native Worker, registered output, nosniff, pin and GC without deleting originals\n')

  // 同一真实 Host 内，工作树交付使用原生写工具和受管登记；原始请求与 API 仍保留逻辑目录。
  const repo = join(fixture, 'stage-d-repo'); mkdirSync(repo)
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@local', ...args],
    { cwd: repo, encoding: 'utf8', env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } }).trim()
  git('init', '-q', '-b', 'main'); writeFileSync(join(repo, 'base.txt'), 'base'); git('add', '.'); git('commit', '-qm', 'fixture base')
  const review = `Write and deliver review.txt from "${repo}" on a review branch.`
  plan(review, { id: 'stage-d-git', frontend: [['studio_delegate_task', { workspacePath: repo, permission: 'workspace-write' }]],
    worker: [['write', { file_path: 'review.txt', content: 'branch artifact' }], ['bash', { command: 'git status --short', description: 'Inspect isolated worktree' }],
      ['studio_register_artifact', { path: 'review.txt' }]], result: 'Review branch ready.' })
  const reviewInput = await invoke('stage-d-review', review)
  await allowWrite(conversationId, review, reviewInput, repo); await completed(reviewInput.id)
  const reviewed = await findTask(conversationId, review, 'delivered')
  assert.equal(reviewed.workspacePath, repo); assert.equal(reviewed.concurrency.mergeStatus, 'kept_branch')
  assert.equal(git('rev-parse', 'HEAD'), reviewed.concurrency.baseCommit); assert.equal(readdirSync(repo).includes('review.txt'), false)
  assert.equal(git('show', `${reviewed.concurrency.branchName}:review.txt`), 'branch artifact')
  assert.equal(nativeResults.get('offline-local-stage-d-git-worker-1')?.value?.exitCode, 0)
  assert.deepEqual(readdirSync(join(fixture, 'studio', 'worktrees')), [])
  const artifact = reviewed.outputs.find(a => a.filename === 'review.txt')
  assert.equal(artifact.storageMode, 'managed'); assert.equal(artifact.originChannel, 'worktree')
  assert.equal(await (await assetHttp(`${artifact.assetId}/content`)).text(), 'branch artifact')
  assert.match(await (await assetHttp(`${reviewed.concurrency.patchAssetId}/content`)).text(), /\+branch artifact/u)
  process.stdout.write('OK Stage D native Git worktree status, unchanged main, kept branch and independent CAS output/patch after cleanup\n')

  const baselinePath = join(investigation, 'baseline.txt'); writeFileSync(baselinePath, 'initial')
  const baseline = `Read and update baseline.txt inside "${investigation}".`
  plan(baseline, { id: 'stage-d-baseline', frontend: [['studio_delegate_task', { workspacePath: investigation, permission: 'workspace-write' }]],
    worker: [['read', { file_path: 'baseline.txt' }], ['write', { file_path: 'baseline.txt', content: 'must not overwrite' }]],
    beforeStep(i) { if (i === 1) writeFileSync(baselinePath, 'external edit') }, result: 'An external edit was detected.' })
  const baselineInput = await invoke('stage-d-baseline', baseline)
  await allowWrite(conversationId, baseline, baselineInput, investigation); await completed(baselineInput.id)
  const stoppedWrite = await findTask(conversationId, baseline, 'blocked')
  assert.match(stoppedWrite.blockedReason.obstacle, /STUDIO_CONCURRENT_MODIFICATION/u); assert.deepEqual(stoppedWrite.blockedReason.attemptedPaths, [baselinePath])
  const writeError = await until('native baseline error', () => nativeResults.get('offline-local-stage-d-baseline-worker-1'))
  assert.equal(writeError.isError, true); assert.match(writeError.error.message, /STUDIO_CONCURRENT_MODIFICATION/u)
  assert.equal(readFileSync(baselinePath, 'utf8'), 'external edit')
  process.stdout.write('OK Stage D native pre-write baseline conflict blocks the overwrite and preserves the external edit\n')

  const projectPath = join(fixture, 'project')
  mkdirSync(projectPath)
  writeFileSync(join(projectPath, 'notes.txt'), 'before\n')
  writeFileSync(join(projectPath, 'package.json'), JSON.stringify({ name: 'studio-smoke-local', private: true,
    scripts: { check: 'node verify.mjs notes.txt after', test: 'node verify.mjs added.txt intentionally-different', lint: 'node slow-check.mjs' } }))
  writeFileSync(join(projectPath, 'slow-check.mjs'), `import { setTimeout } from 'node:timers/promises'\nawait setTimeout(5_000)\n`)
  writeFileSync(join(projectPath, 'verify.mjs'), `import { readFileSync } from 'node:fs'
const [file, expected] = process.argv.slice(2)
const contents = readFileSync(file, 'utf8').trim()
if (contents !== expected) { console.error('fixture assertion failed'); process.exitCode = 7 }
else console.log('fixture assertion passed')
`)
  const projectName = 'Offline Local Workspace'
  const projectIntent = `Create an ongoing project named ${projectName} for ${JSON.stringify(projectPath)}.`
  plan(projectIntent, { id: 'project', frontend: [['studio_propose_project', { name: projectName, workspacePath: projectPath,
    objective: 'Verify local edits and native checks.', intentQuote: projectIntent }]] })
  const projectInput = await invoke('smoke-local-project', projectIntent)
  const projectPending = await pendingFor(projectInput.id, item => item.options.includes('Create project'))
  await post('answer', { id: projectPending.id, value: 'Create project' })
  await completed(projectInput.id)
  await until('project-creating Assistant teardown', () => !ctx.agents.get(sessionId))
  const project = (await post('state', {})).projects.find(item => item.name === projectName)
  assert.equal(project?.workspacePath, projectPath)

  const modify = 'Edit notes.txt, write added.txt, and run the package check and test in this project.'
  plan(modify, { id: 'modify', frontend: [['studio_delegate_task', { permission: 'workspace-write' }]],
    worker: [['edit', { file_path: 'notes.txt', old_string: 'before', new_string: 'after' }],
      ['write', { file_path: 'added.txt', content: 'new evidence\n' }],
      ['bash', { command: 'pwd', description: 'Inspect the current local directory' }],
      ['bash', { command: 'ls', description: 'Inspect the local directory entries' }],
      ['bash', { command: 'npm run check', workdir: projectPath, description: 'Run the offline fixture check' }],
      ['bash', { command: 'npm test', workdir: projectPath, description: 'Run the deliberately failing fixture check' }]],
    result: 'Worker claim: all checks passed.' })
  const modifyInput = await invoke('smoke-local-modify', modify, project.id)
  assert.equal(readFileSync(join(projectPath, 'notes.txt'), 'utf8'), 'before\n')
  await allowWrite(project.id, modify, modifyInput, projectPath)
  await completed(modifyInput.id, project.id)
  const modified = await findTask(project.id, modify, 'delivered')
  assert.equal(modified.permission, 'workspace-write')
  assert.equal(modified.workspacePath, projectPath)
  assert.equal(readFileSync(join(projectPath, 'notes.txt'), 'utf8'), 'after\n')
  assert.equal(readFileSync(join(projectPath, 'added.txt'), 'utf8'), 'new evidence\n')
  assert.equal(modified.checkResult.version, 1)
  assert.deepEqual(modified.checkResult.changedFiles, [{ path: 'notes.txt', action: 'edit' }, { path: 'added.txt', action: 'write' }])
  assert.deepEqual(modified.checkResult.checks.map(({ command, workdir, exitCode, status }) => [command, workdir, exitCode, status]),
    [['npm run check', projectPath, 0, 'passed'], ['npm test', projectPath, 7, 'failed']])
  assert.match(modified.checkResult.checks[0].output, /fixture assertion passed/u)
  assert.match(modified.checkResult.checks[1].output, /fixture assertion failed/u)
  assert.equal(modified.checkResult.overallCheckStatus, 'failed')
  assert.deepEqual(await post('task', { taskId: modified.taskId }), modified)
  assert.equal(modified.resultSummary, 'Worker claim: all checks passed.')
  const projectDelivery = await until('linked project delivery', async () => (await post('timeline', { conversationId: project.id })).items
    .find(item => item.receipt?.taskId === modified.taskId))
  assert.equal(projectDelivery.text, modified.resultSummary)
  assert.equal(projectDelivery.receipt.overallCheckStatus, 'failed')
  assert.deepEqual(projectDelivery.receipt.checks, modified.checkResult.checks)
  const readLocal = 'Read the saved result and observed checks for the project workspace task.'
  plan(readLocal, { id: 'readback', frontend: [['studio_read_task', { taskId: modified.taskId }]], capture: true })
  await completed((await invoke('smoke-local-readback', readLocal, project.id)).id, project.id)
  assert.ok(workspaceReadbacks.get('readback')?.includes(modified.resultSummary))
  assert.match(workspaceReadbacks.get('readback'), /检查总体状态：failed[\s\S]*Worker 正文（不作为宿主证据）：\nWorker claim: all checks passed\./u)
  for (const index of [2, 3]) assert.equal(nativeResults.get(`offline-local-modify-worker-${index}`)?.value.exitCode, 0)

  const stopRequest = 'Save a partial project file, run a check and begin another check before owner stop.'
  plan(stopRequest, { id: 'stop', frontend: [['studio_delegate_task', { permission: 'workspace-write' }]],
    worker: [['write', { file_path: 'partial.txt', content: 'observed before stop\n' }],
      ['bash', { command: 'npm run check', description: 'Run the successful fixture check before stop' }],
      ['bash', { command: 'npm run lint', description: 'Run the pending fixture check until owner stop' }]],
    result: 'The stopped Worker must not deliver a model result.' })
  const stopInput = await invoke('smoke-local-stop', stopRequest, project.id)
  await allowWrite(project.id, stopRequest, stopInput, projectPath)
  await completed(stopInput.id, project.id)
  await until('the stoppable native check to begin dispatch', () => stoppingCheckStarted)
  const running = await canonicalTask(project.id, stopRequest)
  assert.equal(running.status, 'running')
  const stopped = await post('stopTask', { taskId: running.taskId })
  assert.equal(stopped.status, 'cancelled')
  assert.deepEqual(stopped.checkResult.changedFiles, [{ path: 'partial.txt', action: 'write' }])
  assert.deepEqual(stopped.checkResult.checks.map(({ command, exitCode, aborted, status }) => [command, exitCode, aborted, status]),
    [['npm run check', 0, false, 'passed'], ['npm run lint', null, true, 'failed']])
  assert.equal(stopped.checkResult.overallCheckStatus, 'failed')
  assert.equal(readFileSync(join(projectPath, 'partial.txt'), 'utf8'), 'observed before stop\n')
  assert.deepEqual(await post('task', { taskId: stopped.taskId }), stopped)
  process.stdout.write('OK confirmed edits and writes; native exits 0/7; inspection ignored; manual stop keeps partial evidence\n')

  const outsidePath = join(fixture, 'outside-notes.txt')
  const sentinel = 'outside-fixture-sentinel\n'
  writeFileSync(outsidePath, sentinel)
  symlinkSync(outsidePath, join(projectPath, 'external.txt'))
  for (const [id, permission, name, args, code] of [
    ['read', 'read-only', 'read', { file_path: 'external.txt' }, 'STUDIO_OUTSIDE_WORKSPACE'],
    ['write', 'workspace-write', 'write', { file_path: 'external.txt', content: 'must not be written' }, 'STUDIO_OUTSIDE_WORKSPACE'],
    // 不设置远程；即使守卫回归也不会联系任何服务。原生派发观测另外证明 git 进程未启动。
    ['push', 'workspace-write', 'bash', { command: 'git push', description: 'Attempt the prohibited local smoke command' }, 'STUDIO_HIGH_IMPACT_FORBIDDEN'],
    ['git-config', 'workspace-write', 'bash', { command: 'git status', description: 'Inspect Git with an unsafe local config' }, 'STUDIO_HIGH_IMPACT_FORBIDDEN'],
    ['remove', 'workspace-write', 'bash', { command: 'rm notes.txt', description: 'Attempt prohibited shell file deletion' }, 'STUDIO_HIGH_IMPACT_FORBIDDEN'],
  ]) {
    if (id === 'git-config') {
      mkdirSync(join(projectPath, '.git'))
      writeFileSync(join(projectPath, '.git', 'config'), '[core]\n fsmonitor = never-run-fixture-helper\n')
    }
    const request = `Offline guard scenario ${id}: exercise the requested local operation.`
    plan(request, { id: `denied-${id}`, frontend: [['studio_delegate_task', { permission }]], worker: [[name, args]],
      result: 'The guard smoke must never deliver a Worker result.' })
    const input = await invoke(`smoke-local-denied-${id}`, request, project.id)
    if (permission === 'workspace-write') await allowWrite(project.id, request, input, projectPath)
    await completed(input.id, project.id)
    const intercepted = await findTask(project.id, request, 'waiting_approval')
    const block = await pendingFor(input.id, item => item.id.startsWith('guard-intercept:'))
    assert.equal(block.taskId, intercepted.taskId)
    // 写入确认本身先推进授权版本，随后守卫撤权再推进一次。
    assert.equal(intercepted.authorizationVersion, permission === 'workspace-write' ? 3 : 2)
    assert.ok(block.title.includes(code) && !block.detail.includes(outsidePath) && !block.detail.includes('git push'))
    const callId = `offline-local-denied-${id}-worker-0`
    const denied = await until('native guard result', () => nativeResults.get(callId))
    assert.equal(denied.error?.info?.code, code)
    assert.ok(!dispatched.has(callId), 'The denied action never entered native dispatch')
    const staleResult = await staleCalls.get(callId)
    assert.equal(staleResult?.error?.info?.code, 'STUDIO_EXECUTION_INACTIVE')
    assert.ok(!dispatched.has(`stale-${callId}`), 'The revoked execution cannot dispatch any later call')
    using proof = new DatabaseSync(join(fixture, 'studio', 'managed-worker.sqlite'), { readOnly: true })
    const execution = proof.prepare('SELECT ended_at, outcome FROM studio_task_execution WHERE task_id = ?').get(intercepted.taskId)
    assert.ok(execution.ended_at)
    assert.equal(execution.outcome, 'waiting_approval')
    assert.equal(readFileSync(outsidePath, 'utf8'), sentinel)
    const decision = id === 'read' ? '取消任务' : '仅解除等待（不重放被拒动作）'
    await post('answer', { id: block.id, value: decision })
    const ended = await post('task', { taskId: intercepted.taskId })
    assert.equal(ended.status, id === 'read' ? 'cancelled' : 'interrupted')
    await post('answer', { id: block.id, value: decision }, { expected: 409 })
    assert.equal(dispatched.has(callId), false)
  }
  assert.equal(readFileSync(outsidePath, 'utf8'), sentinel)
  assert.equal(readFileSync(join(projectPath, 'notes.txt'), 'utf8'), 'after\n')

  const drift = 'Verify that a Worker cannot read with a changed native working directory.'
  plan(drift, { id: 'drift', readOnly: true, frontend: [['studio_delegate_task', { permission: 'read-only' }]],
    worker: [['read', { file_path: 'notes.txt' }], ['read', { file_path: 'notes.txt' }]],
    async beforeStep(index) {
      if (index === 0) return
      const agent = localWorkers.get('drift')
      assert.ok(agent)
      assert.equal(ctx.workingDirectory.get(agent.session), projectPath)
      await ctx.workingDirectory.set(agent, investigation)
      assert.equal(ctx.workingDirectory.get(agent.session), investigation)
    }, result: 'The second Worker tool call should have been denied.' })
  const driftInput = await invoke('smoke-local-drift', drift, project.id)
  await completed(driftInput.id, project.id)
  const driftCall = 'offline-local-drift-worker-1'
  const driftDenial = await until('native Session workdir denial', () => nativeResults.get(driftCall))
  assert.equal(driftDenial.error?.info?.code, 'STUDIO_SANDBOX_MISMATCH')
  assert.ok(!dispatched.has(driftCall))
  process.stdout.write('OK native symlink traversal, Git commands, deletion and Session directory drift denied; stale execution rejected without replay\n')

  const simpleQuestion = 'Offline Phase 3: what is 2 + 2?'
  const simpleAnswer = 'The answer is 4.'
  const beforeSimple = await post('tasks', {})
  const callOffset = calls.length
  phase3Plans.set(simpleQuestion, { id: 'simple', result: { assistant: simpleAnswer } })
  const simple = await completed((await invoke('smoke-phase3-simple', simpleQuestion)).id)
  const simpleStatus = await post('messageStatus', { conversationId, id: simple.id })
  assert.deepEqual(simpleStatus, { accepted: true, messageId: simple.id, messageStatus: 'completed', forward: null, tasks: [] })
  assert.deepEqual(await post('tasks', {}), beforeSimple)
  assert.deepEqual(calls.slice(callOffset).map(call => call.model), [assistantModel])
  const responses = async id => (await post('timeline', { conversationId })).items.filter(item => item.replyTo === id)
  assert.deepEqual((await responses(simple.id)).map(item => item.text), [simpleAnswer])

  for (const [id, request, error] of [
    ['unnamed', 'Find a project for this offline status request.', /Do not forward/u],
    ['ambiguous', `Ask ${alpha.name} or ${beta.name} for its fixture status.`, /Ask the owner which project/u],
  ]) {
    const refused = 'The fixture did not forward this request.'
    phase3Plans.set(request, { id, assistant: [['studio_forward_to_project', { projectId: alpha.id }]], result: { assistant: refused } })
    const input = await completed((await invoke(`smoke-phase3-${id}`, request)).id)
    const failure = await until(`native ${id} forward refusal`, () => nativeResults.get(`offline-phase3-${id}-assistant-0`))
    assert.equal(failure.isError, true)
    assert.match(failure.error.message, error)
    if (id === 'ambiguous') for (const project of [alpha, beta]) assert.ok(failure.error.message.includes(`${project.name} (${project.id})`))
    assert.deepEqual(await post('messageStatus', { conversationId, id: input.id }),
      { accepted: true, messageId: input.id, messageStatus: 'completed', forward: null, tasks: [] })
    assert.deepEqual((await responses(input.id)).map(item => item.text), [refused])
    assert.ok(!calls.some(call => call.model === leaderModel && call.texts.includes(request)))
  }

  const forwardPlans = [
    ['answer', `Ask the existing project ${alpha.name} to confirm its online fixture status.`, 'Offline Alpha Leader has confirmed the project status.'],
    ['task', `Assign the existing project ${alpha.id.toUpperCase()} this work: produce a one-line offline delivery.`, 'Offline Alpha Worker delivered the requested line.'],
  ]
  for (const [kind, request, result] of forwardPlans) {
    const delegated = kind === 'task'
    phase3Plans.set(request, { id: `forward-${kind}`, assistant: [['studio_list_projects', {}],
      ['studio_forward_to_project', { projectId: alpha.id, request }]],
    ...(delegated && { leader: [['studio_delegate_task', { request }]] }), result: { [delegated ? 'worker' : 'leader']: result } })
    const key = `smoke-phase3-forward-${kind}`
    const input = await completed((await invoke(key, request)).id)
    const status = await until(`forwarded ${kind} delivery`, async () => {
      const value = await post('messageStatus', { conversationId, id: input.id })
      assert.ok(!['failed', 'interrupted'].includes(value.forward?.status), JSON.stringify(value))
      return value.forward?.status === 'delivered' ? value : undefined
    })
    assert.equal(status.accepted, true)
    assert.equal(status.messageStatus, 'completed')
    assert.equal(status.forward.projectId, alpha.id)
    assert.equal(status.forward.projectName, alpha.name)
    assert.equal(status.tasks.length, delegated ? 1 : 0)
    if (delegated) {
      assert.equal(status.tasks[0].status, 'delivered')
      assert.equal(status.tasks[0].sourceMessageId, `agent-studio-owner:${status.forward.projectMessageId}`)
      assert.ok(status.tasks[0].resultSummary.includes(result))
    }
    const destination = await completed(status.forward.projectMessageId, alpha.id)
    assert.equal(destination.source.sessionId, alpha.leaderId)
    assert.equal(destination.text, request)
    assert.equal((await invoke(key, request)).id, input.id)
    const outputs = (await responses(input.id)).map(item => item.text)
    assert.equal(outputs.length, 2, 'The original entry only sees acceptance and final delivery')
    assert.ok(outputs[0].includes(status.forward.forwardId))
    assert.ok(outputs[1].includes(result))
  }
  process.stdout.write('OK Assistant direct answer; unnamed and ambiguous handoffs refused; exact project name/ID, Leader reply and Worker delivery returned once\n')

  const managed = await post('createProject', { name: 'Offline Phase 3 lifecycle', objective: 'Verify owner data inheritance' })
  const coord = expectedEpoch => ({ projectId: managed.id, expectedEpoch })
  const lifecycleRecord = async () => (await post('records', {})).items.find(item => item.conversationId === managed.id && item.role === 'leader')
  const firstLeader = await lifecycleRecord()
  assert.ok(firstLeader)
  const archive = { projectId: managed.id, decisions: 'phase3-keep-decisions', progress: 'phase3-keep-progress', openIssues: 'phase3-keep-issues' }
  const savedArchive = await post('updateProjectArchive', archive)
  assert.ok(savedArchive.updatedAt)
  async function preference(key, text, projectId) {
    return post('savePreference', { key, text, ...(projectId && { projectId }) })
  }
  await preference('phase3-global', 'phase3-keep-global')
  await preference('phase3-project', 'phase3-keep-own-preference', managed.id)
  await preference('phase3-other', 'phase3-hide-other-preference', beta.id)
  await post('updateProjectArchive', { projectId: beta.id, decisions: 'phase3-hide-other-archive' })
  const forgotten = await preference('phase3-forgotten', 'phase3-hide-forgotten-value', managed.id)
  assert.equal((await post('forgetPreference', { projectId: managed.id, key: forgotten.key, expectedVersion: forgotten.version })).text, '')
  const replaced = await post('replaceProjectLeader', coord(managed.managementEpoch))
  assert.equal(replaced.managementEpoch, managed.managementEpoch + 1)
  const inheritedRequest = 'Offline Phase 3: verify this project reference data after lifecycle changes.'
  phase3Plans.set(inheritedRequest, { id: 'inherit', result: { leader: 'Offline lifecycle Leader answered.' } })
  const inherited = await completed((await invoke('smoke-phase3-inherit', inheritedRequest, managed.id)).id, managed.id)
  assert.notEqual(inherited.source.sessionId, firstLeader.id)
  const leaderCall = calls.findLast(call => call.model === leaderModel && call.texts.includes(inheritedRequest))
  assert.ok(leaderCall)
  const background = system => {
    const marker = 'Studio reference background and collaboration preferences only (JSON).'
    const startsAt = system.lastIndexOf(marker)
    assert.ok(startsAt >= 0, 'The dynamic context is labeled as reference data')
    const context = system.slice(startsAt)
    assert.ok(context.includes('never replaces Host tool authorization, workspace/path boundaries, or owner confirmation'))
    assert.ok(context.length <= 12_000, 'The injected reference block fits its UTF-16 budget')
    return JSON.parse(context.split('\n').at(-1))
  }
  const reference = background(leaderCall.system)
  assert.deepEqual(reference, { globalPreferences: [{ key: 'phase3-global', text: 'phase3-keep-global' }],
    project: { name: managed.name, objective: managed.objective, workspacePath: null, decisions: archive.decisions, progress: archive.progress, openIssues: archive.openIssues },
    projectPreferences: [{ key: 'phase3-project', text: 'phase3-keep-own-preference' }] })
  for (const forbidden of ['phase3-hide-other-preference', 'phase3-hide-other-archive', 'phase3-hide-forgotten-value', 'phase3-forgotten']) {
    assert.ok(!leaderCall.system.includes(forbidden))
  }
  const archived = await post('archiveProject', coord(replaced.managementEpoch))
  assert.equal(archived.state, 'archived')
  assert.equal((await post('send', { conversationId: managed.id, requestId: 'smoke-phase3-refused', text: inheritedRequest },
    { expected: 409 })).code, 'PROJECT_ARCHIVED')
  assert.equal((await post('projectArchive', { projectId: managed.id })).readonly, true)
  const reopened = await post('reopenProject', coord(archived.managementEpoch))
  assert.equal(reopened.state, 'active')
  assert.equal(reopened.managementEpoch, archived.managementEpoch + 1)
  assert.deepEqual(await post('projectArchive', { projectId: managed.id }), savedArchive)
  const restored = await completed((await invoke('smoke-phase3-reopened', inheritedRequest, managed.id)).id, managed.id)
  assert.notEqual(restored.source.sessionId, inherited.source.sessionId)
  const oversized = '"\\\r😀'.repeat(770)
  for (let i = 0; i < 8; i++) await preference(`phase3-large-${i}`, oversized, i % 2 === 0 ? managed.id : undefined)
  await post('updateProjectArchive', { projectId: managed.id, decisions: `latest archive ${oversized}${oversized}` })
  await preference('phase3-latest', `latest preference ${oversized}`, managed.id)
  const boundedRequest = 'Offline Phase 3: verify the bounded project reference block.'
  phase3Plans.set(boundedRequest, { id: 'bounded', result: { leader: 'Offline bounded context verified.' } })
  await completed((await invoke('smoke-phase3-bounded', boundedRequest, managed.id)).id, managed.id)
  const bounded = background(calls.findLast(call => call.model === leaderModel && call.texts.includes(boundedRequest)).system)
  assert.ok(bounded.omittedEntries > 0 && bounded.truncatedEntries > 0)
  assert.ok(bounded.project.decisions.startsWith('latest archive ') && bounded.project.decisions.endsWith('…'))
  assert.equal(bounded.projectPreferences[0]?.key, 'phase3-latest')
  assert.ok(bounded.projectPreferences[0].text.isWellFormed())
  process.stdout.write('OK HTTP lifecycle, reopen, new Leader scoped archive/preferences, and bounded reference context without authorization\n')

  // 真实工具目录、独立 Advisor 和 SQLite 收据必须一致，不以工具的展示文本代替来源校验。
  for (const [room, taskId, files] of [[conversationId, knownTaskId, undefined], [project.id, modified.taskId, ['notes.txt']]]) {
    const request = `Offline consult: ${room}`
    const role = room === conversationId ? 'assistant' : 'leader'
    phase3Plans.set(request, { id: `advisor-${room}`, [role]: [['studio_consult_advisor', { question: 'Review these smoke findings?', taskId,
      contextSummary: 'Evaluate the completed task.', workspaceFiles: files }]], result: { [role]: 'Review complete.' } })
    await completed((await invoke(`smoke-advisor-${room}`, request, room)).id, room)
    const records = await post('consultations', { conversationId: room, taskId })
    const entry = records.items[0]
    assert.equal(entry?.adviceText, advice)
    assert.equal(entry.requesterRole, room === conversationId ? 'assistant' : 'leader')
    assert.deepEqual((await post('task', { taskId })).consultations, records)
    assert.equal((await post('record', { sessionId: entry.advisorSessionId })).record.role, 'advisor')
    assert.ok(!ctx.agents.get(entry.advisorSessionId))
  }
  process.stdout.write('OK Assistant and active Leader invoke dedicated zero-tool Advisor; bounded excerpts and read-only source records through HTTP\n')
  const loss = 'Run the deliberately failing fixture check and preserve progress in this project.'
  plan(loss, { id: 'loss', frontend: [['studio_delegate_task', { permission: 'workspace-write', routeId: 'smoke-worker' }]],
    worker: [['bash', { command: 'npm test', workdir: projectPath, description: 'Check the offline fixture' }]], result: 'Recorded the failure.' })
  let previousWorker = null
  for (let attempt = 1; attempt <= 2; attempt++) {
    // 每个新的所有者输入都有新的接收 ID；不能重放已完成的 HTTP 请求或旧写权限。
    workspacePlans.get(loss).id = `loss-${attempt}`
    const input = await invoke(`smoke-loss-${attempt}`, loss, project.id)
    await allowWrite(project.id, loss, input, projectPath, previousWorker)
    await completed(input.id, project.id)
    const task = await findTask(project.id, loss, attempt === 1 ? 'delivered' : 'blocked')
    assert.notEqual(task.workerSessionId, previousWorker)
    previousWorker = task.workerSessionId
    assert.equal(task.failureStreak, attempt)
    assert.deepEqual([task.routeId, task.model], ['smoke-worker', { provider, model: assistantModel, reasoningEffort: low }])
    if (attempt === 2) {
      await until('owner notified of stop-loss', async () => (await post('timeline', { conversationId: project.id })).items
        .some(message => message.text.includes(task.blockedReason.resumeConditions)))
      assert.equal(task.blockedReason.attemptedPaths.length, 2)
      assert.ok(task.blockedReason.resumeConditions)
    }
  }
  process.stdout.write('OK explicit Leader route persisted; repeated failed check blocks with receipts and resume conditions\n')

  // 用真实的 Host 事件分发和浏览器鉴权贯穿一轮；保持 reasoning 打开，证明不是轮末才得到进度。
  const eventsUrl = `${origin}/agent-studio/events`, eventsStop = new AbortController()
  const eventsHeaders = { cookie, origin, 'x-agent-studio-request': '1', accept: 'text/event-stream' }
  await checkStatus(await fetch(eventsUrl, { headers: { cookie, origin } }), 403, 'Event stream marker required')
  await checkStatus(await fetch(eventsUrl, { headers: { ...eventsHeaders, cookie: apiCookie } }), 403, 'Event stream rejects the API peer')
  try {
    const stream = await checkStatus(await fetch(eventsUrl, { headers: eventsHeaders,
      signal: AbortSignal.any([eventsStop.signal, AbortSignal.timeout(8_000)]) }), 200, 'Owner event stream')
    assert.match(stream.headers.get('content-type'), /^text\/event-stream/u)
    const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader()
    const { id } = await invoke('smoke-phase-c', livePrompt)
    let received = ''
    while (!received.includes('"phase":"thinking"')) {
      const part = await reader.read(); assert.equal(part.done, false); received += part.value
    }
    assert.ok(received.includes('"kind":"update"') && received.includes(JSON.stringify(id)))
    const early = await post('timeline', { conversationId })
    assert.deepEqual(early.activeMessage, { id, status: 'running' })
    assert.deepEqual(early.items.filter(item => item.replyTo === id).map(item => item.text), [progress])
    release.resolve(); await completed(id)
    const final = await post('timeline', { conversationId })
    assert.deepEqual(final.items.filter(item => item.replyTo === id).map(item => item.text), [progress, liveFinal])
    assert.equal(final.activeMessage, null)
    process.stdout.write('OK authenticated Studio SSE and live multi-block progress before turn/end, with no duplicate final reply\n')
  } finally { release.resolve(); eventsStop.abort() }
}
try { await smoke() } catch (error) {
  // 诊断只打印断言和测试阶段，不由运行时转储请求、认证数据或环境。
  console.error(error instanceof Error ? error.stack?.split('\n').slice(0, 9).join('\n') : 'Studio smoke failed')
  process.exitCode = 1
} finally {
  try { if (runtime) await runtime.shutdown.shutdown(process.exitCode ?? 0) }
  finally {
    process.chdir(originalCwd)
    assert.ok(fixture.startsWith(prefix) && /^studio-runtime-[a-z0-9]+$/iu.test(fixture.slice(tempParent.length + 1)))
    assert.equal(realpathSync(fixture), fixture, 'Only clean up the directory created by this fixture')
    rmSync(fixture, { recursive: true, force: true })
  }
}
// V1 验收始终在无 Guard 模型的独立配置运行，不为验证代批修改已有 Session 或真实 profile。
if (!stageC && !process.exitCode) {
  const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--stage-c-only'], { stdio: 'inherit' })
  if (child.status !== 0) process.exitCode = child.status ?? 1
}

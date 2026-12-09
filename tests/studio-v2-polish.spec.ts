import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import { expect, it, onTestFinished, vi } from 'vitest'
import { StudioAdvisor } from '../src/managed-worker/advisor.ts'
import { StudioAssistant, WORKER_PRESET } from '../src/managed-worker/assistant.ts'
import { StudioGuardRuntime } from '../src/managed-worker/guard-runtime.ts'
import { semanticGuardModel } from '../src/managed-worker/index.ts'
import { GUARD_EVAL_TIMEOUT_MS, initStudioGuardAuditSchema, runReadOnlyInspection, type GuardModelRequest } from '../src/managed-worker/semantic-guard.ts'
import { ManagedWorkerStore, type StudioExecution } from '../src/managed-worker/store.ts'
import { WorkerModelPolicy } from '../src/managed-worker/text-worker-model-policy.ts'
import { classifySemanticCall, evaluateWorkerToolCall } from '../src/managed-worker/worker-guard.ts'
import { classifyWorkspaceResource } from '../src/managed-worker/workspace-concurrency.ts'
import { WorkspaceDispatch } from '../src/managed-worker/workspace-dispatch.ts'
import { namesWorkspace, worktreeProtectedRoots } from '../src/managed-worker/workspace.ts'
import { GIT_CONFLICT_CHOICES, WORKER_DELEGATE } from '../src/studio/protocol.ts'
import { StudioService } from '../src/studio/service.ts'
import { studioOwnerMessageId } from '../src/studio/source.ts'

const model = { provider: 'offline', model: 'test' }, room = 'assistant', scope = 'polish-test', signal = new AbortController().signal
const noop = () => {}, disposer = () => noop
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
const verdict = (decision: 'approve' | 'deny' | 'escalate') => JSON.stringify({ decision, riskLevel: 'medium', summary: 'Scope of the requested change', reason: 'Checked the authentic owner text.' })

function fixture(stateName = 'state') {
  const parent = realpathSync(tmpdir()), tmp = mkdtempSync(join(parent, 'studio-wave1a-')), root = join(tmp, 'workspace'), state = join(tmp, stateName)
  mkdirSync(root); const dbPath = join(state, 'managed-worker.sqlite'), store = new ManagedWorkerStore(dbPath, state)
  const stop = new AbortController(), bus = new EventEmitter(), modes = new Map<object, string>()
  const host = { on: (name: string, fn: (...args: unknown[]) => void) => { bus.on(name, fn); return () => bus.off(name, fn) },
    get: (name: string) => name === 'agentDefaultModel' ? { currentSelection: () => model } : undefined,
    agents: { get: () => undefined, withoutInitiator: <T>(run: () => T) => run(), create: vi.fn<(o: {sessionId: string; meta: {agentPreset: string; cwd: string}}) => Promise<{ agent: Agent; dispose(): Promise<void> }>>() },
    llm: { listProviders: () => [{id:model.provider}], listModels: async () => [{id:model.model}], resolveModelInfo: async () => ({provider:model.provider,id:model.model}) },
    permissionPresets: { set: (session: object, mode: string) => modes.set(session, mode) }, sandboxPolicy: { resolve: ({session}: {session:object}) => ({mode:modes.get(session) ?? 'read-only'}) },
    sessionPersistence: { flush: async () => {} }, logger: {warn: vi.fn()} }
  const ctx = host as unknown as Context, service = new StudioService(ctx, store, root, {assistant:null,leader:null}, () => true, stop.signal, () => 'online', noop)
  function register(text: string, permission: 'workspace-write' | 'read-only' = 'workspace-write') {
    const { message } = store.studio.addUser({text, requestId: randomUUID(), conversationId: room, channel: 'gui'})
    const { taskId } = store.registerTask({ requestId:message.id, sourceMessageId:studioOwnerMessageId(message.id), requesterBotId:store.assistantBotId,
      projectId:null, permission, workspacePath:root, requestText:text })
    return { taskId, message, execution: store.beginExecution(taskId, randomUUID(), null, model)! }
  }
  const initRepo = (note = 'note') => { git(root, 'init', '-q', '-b', 'main'); git(root, 'config','user.name','Fixture'); git(root,'config','user.email','fixture@example.invalid'); writeFileSync(join(root,note),'base\n'); git(root,'add',note); git(root,'commit','-qm','base') }
  onTestFinished(async () => {
    stop.abort(); await service.sessions.drain(); store.close()
    if (realpathSync(tmp) !== tmp || dirname(tmp) !== parent || !basename(tmp).startsWith('studio-wave1a-')) throw new Error('Unsafe fixture cleanup')
    rmSync(tmp,{recursive:true})
  })
  return {tmp,root,state,dbPath,store,service,ctx,host,stop,bus,register,initRepo}
}

it('binds an absolute file to meaningful canonical ancestors, not prefixes, traversals, URLs or top-level roots', () => {
  const f = fixture(), sub = join(f.root, 'nested dir'); mkdirSync(sub)
  for (const path of [f.root, sub]) expect(namesWorkspace(`分析「${sub}/report.md」`, path)).toBe(true)
  expect(namesWorkspace(`分析 ${f.root}/docs/customization/requirements/v2-plan.md`, f.root)).toBe(true)
  expect(namesWorkspace(`在「${sub}」操作`, sub)).toBe(true)
  for (const path of ['/', '/tmp', '/home']) expect(namesWorkspace(`分析 ${path.replace(/\/$/u,'')}/test/data/note.md`,path)).toBe(false)
  for (const text of [`${f.root}-old/note`, `file://${f.root}/note`, `relative${f.root}/note`, `${f.root}/nested/../note`, `${f.root}/x\0.txt`]) expect(namesWorkspace(text,f.root)).toBe(false)
  symlinkSync(f.state, join(f.root,'outside')); expect(namesWorkspace(`分析 ${f.root}/outside/db`,f.root)).toBe(false)
})

it.each(['stream','idle','caller','ceiling'] as const)('bounds Advisor by its own activity and caller: %s', async kind => {
  const f = fixture(), caller = new AbortController(), start = Promise.withResolvers<void>(), dispose = vi.fn(async () => {}), cancel = vi.fn()
  vi.useFakeTimers({ toFake: ['setTimeout','clearTimeout'] }); onTestFinished(() => { vi.useRealTimers() })
  const advisor = new StudioAdvisor(f.ctx,f.store,f.root,()=>model,{idleMs:30,ceilingMs:140})
  const owner = {projectId:null,role:'assistant' as const,sessionId:'asker',workspace:null,current:()=>true}; f.store.registerSession('asker','assistant',f.store.assistantBotId,null)
  let agent!: Agent
  f.host.agents.create.mockImplementation(async ({sessionId:id}) => {
    agent = {id, session:{id}, status:'running', cancel, whenIdle:()=>new Promise(noop),
      ctx:{tools:{restrict:noop},systemPrompt:{suppressRuntimeContext:noop,section:noop}},followup:(msg:UserMessage)=>{expect(advisor.admit(agent,[msg],[msg],1)).toBe(true); start.resolve()} } as unknown as Agent
    return {agent,dispose}
  })
  const result = advisor.consult(owner,{question:'What changed?'},caller.signal).catch((e:Error)=>e)
  await start.promise
  if (kind === 'stream' || kind === 'ceiling') {
    for (let i=0;i<(kind === 'stream' ? 4 : 7);i++) { await vi.advanceTimersByTimeAsync(20); f.bus.emit('agent/assistant-stream',{agent,frame:{ type:'reasoning-delta' }}) }
    if (kind === 'stream') {
      f.bus.emit('session/event',agent.session,{type:'assistant/message',data:{turn:1,message:{content:[{type:'text',text:'结论：可行。备选方案：人工。风险点：样本有限。建议下一步：测试。'}]}}})
      f.bus.emit('session/event',agent.session,{type:'turn/end',data:{turn:1,reason:{kind:'completed'}}})
    }
  } else if (kind === 'caller') caller.abort(new DOMException('Owner cancelled','AbortError'))
  else { await vi.advanceTimersByTimeAsync(20); f.bus.emit('agent/assistant-stream',{agent:{id:'other'}}); await vi.advanceTimersByTimeAsync(11) }
  if (kind === 'stream') expect(await result).toBe('结论：可行。备选方案：人工。风险点：样本有限。建议下一步：测试。')
  else expect(await result).toMatchObject({name:kind === 'caller' ? 'AbortError' : 'TimeoutError'})
  expect(dispose).toHaveBeenCalledOnce(); expect(f.bus.listenerCount('agent/assistant-stream')).toBe(1) // 仅剩 StudioSessions 的常驻监听。
})

type Fixture = ReturnType<typeof fixture>
function guard(f: Fixture, invoke: (request: GuardModelRequest) => Promise<string>, execution?: StudioExecution, actualRoot = f.root, roots = f.store.guardProtectedRoots) {
  const ex = execution && f.store.task(execution.taskId)!, agent = {id:execution?.sessionId} as Agent
  const classify = (_agent:Agent, call:Pick<ToolExecution,'name'|'arguments'>) => classifySemanticCall({ ...call,
    execution: ex && {active:f.store.executionCurrent(execution!), signal, workspacePath:actualRoot,permission:ex.permission},
    protectedRoots:roots,sandbox:{mode:ex?.permission ?? 'read-only',workspaceRoot:actualRoot} })
  const runtime = new StudioGuardRuntime({store:f.store,model,maxReviews:1,invoke,execution:()=>execution,classify,
    inspection:()=>({workspacePath:actualRoot,protectedRoots:roots}), observe:noop, denied:noop,
    intercept:(_a,d,fp,summary,action)=>{f.store.recordGuardInterception(execution!,d,fp,action,undefined,undefined,summary)} })
  const next = vi.fn(async ()=>'dispatched'), dispatch = (name:string,args:object) => {
    const exec = {agent,signal,callId:randomUUID(),name,arguments:args} as ToolExecution, classified = classify(agent,exec)
    runtime.observeProposal(agent,classified,exec)
    return runtime.dispatch(agent,exec,classified,next)
  }
  return { runtime, classify, dispatch, next, agent }
}

/** 仅替换原生 Agent 的事件与模型响应；Assistant 的派工来源校验、后台启动、确认和消息投影均为实际实现。 */
function delegateFixture(f: Fixture, request: string, route: 'off'|'unset'|'semantic', invoke: (r:GuardModelRequest)=>Promise<string>, workspacePath = f.root) {
  const {store,service,ctx,host,bus} = f, assistant = new StudioAssistant(ctx,store,service.sessions,new WorkerModelPolicy(ctx,[],{}),()=>true,f.root)
  if (semanticGuardModel({guardMode:route === 'off' ? 'off' : 'semantic',guardModel:route === 'unset' ? null : model,workerModelRoutes:[]})) assistant.semantic = guard(f,invoke).runtime
  const registered = Promise.withResolvers<void>(), worker = vi.fn<(message: UserMessage, prompt: string, cwd: string) => void>(), errors: unknown[] = []
  host.agents.create.mockImplementation(async ({sessionId:id,meta})=>{
    const isWorker = meta.agentPreset === WORKER_PRESET
    const log: object[] = [], session = {id,header:{},inheritedEventCount:0,firstLiveSeq:0,get seq(){return log.length},eventAt:(n:number)=>log[n]}
    const tools = new Map<string,(args:object,exec:ToolExecution)=>Promise<unknown>>()
    let idle = Promise.resolve(), running = false, rolePrompt!: () => string
    const emit = (type:string,data:object,surfaceOp?:string) => { const e = {seq:log.length,type,data,surfaceOp}; log.push(e); bus.emit('session/event',session,e) }
    const agent = {id,session,get status(){return running?'running':'idle'},inbox:{nextTurn:[],nextStep:[]},model:{select:noop},cancel:noop,whenIdle:()=>idle,
      ctx:{on:disposer,systemPrompt:{suppressRuntimeContext:disposer,section:(s:{text:()=>string})=>{rolePrompt=s.text;return noop}},tools:{register:(tool:{name:string;execute:(args:object,exec:ToolExecution)=>Promise<unknown>})=>{tools.set(tool.name,tool.execute);return noop}}},
      followup(msg:UserMessage){ running=true; emit('turn/start',{turn:1}); emit('user/message',msg,'append')
        idle=Promise.resolve().then(async()=>{
          if (isWorker) { worker(msg,rolePrompt(),meta.cwd); expect(assistant.admit(agent,[msg],1,[msg])).toBe(true); emit('assistant/message',{turn:1,message:{content:[{type:'text',text:'Finished'}]}}) }
          else { const callId=randomUUID(); emit('tool/call',{turn:1,name:WORKER_DELEGATE,callId}); await tools.get(WORKER_DELEGATE)!({workspacePath,permission:'workspace-write'}, {agent,name:WORKER_DELEGATE,callId,signal:new AbortController().signal} as ToolExecution); registered.resolve() }
        }).catch(e=>{ errors.push(e); registered.reject(e) }).finally(()=>{running=false;emit('turn/end',{turn:1,reason:{kind:'completed'}})})
      }} as unknown as Agent
    const remove=assistant.install(agent,isWorker?'worker':'assistant'); return {agent,dispose:async()=>{remove()}}
  })
  const start = async () => { const message = await service.operations.send({conversationId:room,requestId:randomUUID(),text:request},signal); await registered.promise; return message }
  return {start,worker,errors}
}

it.each(['approve','escalate','deny','error','timeout','off','unset'] as const)('applies the task-write decision without losing the owner or exposing a premature card: %s',async outcome=>{
  const f=fixture(), begin=Promise.withResolvers<void>(), release=Promise.withResolvers<void>(), text=outcome==='deny'?`Only inspect "${f.root}". Do not modify files.`:outcome==='escalate'?`看看 ${f.root} 的情况`:`帮我在 ${f.root} 新建 summary.txt 并删除 old.tmp`
  f.store.memory.save('private','Never publish files.')
  const invoke=vi.fn(async(req:GuardModelRequest)=>{
    const e=JSON.parse(req.userPrompt); expect(e.ownerAuthorization.ownerRequestText).toBe(text); expect(e.ownerAuthorization.activePreferences[0].text).toBe('Never publish files.')
    expect(e.hostFacts.proposedCall).toMatchObject({toolName:'workspace-write',targetPaths:[f.root]}); begin.resolve(); await release.promise
    if (outcome==='error') throw Error('secret provider details'); if(outcome==='timeout') return new Promise<string>(noop)
    return verdict(outcome==='deny'?'deny':outcome==='escalate'?'escalate':'approve')
  })
  const legacy=outcome==='off'||outcome==='unset', d=delegateFixture(f,text,legacy?outcome:'semantic',invoke)
  if(outcome==='timeout') {vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});onTestFinished(()=>{vi.useRealTimers()})}
  const input=await d.start(), task=()=>f.store.tasks().items[0]!, cards=()=>f.store.studio.openConfirmations()
  if (!legacy) { await begin.promise; expect(cards()).toEqual([]); expect(task().status).toBe('waiting_approval'); expect(d.worker).not.toHaveBeenCalled(); release.resolve() }
  if (outcome==='timeout') {await vi.advanceTimersByTimeAsync(GUARD_EVAL_TIMEOUT_MS+5);vi.useRealTimers()}
  if(outcome==='approve') {
    await vi.waitFor(()=>expect(task().status).toBe('delivered')); expect(d.worker).toHaveBeenCalledOnce(); expect(f.store.studio.pending().items).toEqual([])
    expect(task().guardAudits).toEqual([expect.objectContaining({decision:'approve',toolName:'workspace-write',targetSummary:f.root})]); expect(f.store.studio.messages(room).items.some(m=>m.replyTo===input.id&&m.guardApprovals?.length)).toBe(true)
  } else if(outcome==='deny') {
    await vi.waitFor(()=>expect(task().status).toBe('cancelled')); expect(d.worker).not.toHaveBeenCalled(); expect(cards()).toEqual([])
    expect(f.store.studio.messages(room).items.find(m=>m.guardInterceptions)?.guardInterceptions?.[0]).toMatchObject({source:'semantic',decision:'deny',toolName:'workspace-write'})
  } else {
    await vi.waitFor(()=>expect(cards()).toHaveLength(1)); const card=cards()[0]!; expect(card).toMatchObject({title:'允许 Worker 写入此任务的工作区？',options:['允许本任务写入','Not now'],acceptsText:false})
    expect(d.worker).not.toHaveBeenCalled()
    if(legacy){expect(invoke).not.toHaveBeenCalled();expect(card.guardSummary).toBeUndefined()} else {expect(card.guardSummary).toBeTruthy();expect(task().guardAudits?.[0]?.decision).toBe('escalate')}
    await f.service.operations.answer({id:card.id,value:card.options[0]!},signal); await vi.waitFor(()=>expect(task().status).toBe('delivered')); expect(d.worker).toHaveBeenCalledOnce()
  }
  expect(d.errors).toEqual([])
})

it.each(['assistant', 'leader'] as const)('tells the %s which permission to pass for mutation versus inspection', role => {
  const f = fixture(), assistant = new StudioAssistant(f.ctx, f.store, f.service.sessions, new WorkerModelPolicy(f.ctx, [], {}), () => true, f.root)
  const section = vi.fn((_s: { text(): string }) => noop)
  const agent = { id: randomUUID(), ctx: { systemPrompt: { suppressRuntimeContext: disposer, section }, tools: { register: disposer } } } as unknown as Agent
  const remove = assistant.install(agent, role)
  try {
    const prompt = section.mock.calls[0]![0].text()
    expect(prompt).toContain("permission: 'workspace-write'"); expect(prompt).toContain("'read-only' for inspection or analysis")
  } finally { remove() }
})

it.each(['off', 'semantic'] as const)('gives the assigned Worker only the sandbox instructions for Guard mode %s', async mode => {
  const f = fixture(), text = `请派 Worker 在 ${f.root} 新建 summary.txt`, d = delegateFixture(f, text, mode, async () => verdict('approve'))
  await d.start()
  if (mode === 'off') {
    await vi.waitFor(() => expect(f.store.studio.openConfirmations()).toHaveLength(1))
    const [card] = f.store.studio.openConfirmations(); await f.service.operations.answer({ id: card!.id, value: card!.options[0]! }, signal)
  }
  await vi.waitFor(() => expect(d.worker).toHaveBeenCalledOnce())
  const [message, prompt, cwd] = d.worker.mock.calls[0]!
  expect(cwd).toBe(f.root); expect(message.content).toEqual([{ type: 'text', text }])
  expect(prompt).toContain('ALREADY the assigned Worker'); expect(prompt).toContain('派 Worker')
  const prohibition = 'Never request wider sandbox permissions.', upgrade = "sandbox_permissions: 'workspace-write'"
  if (mode === 'off') { expect(prompt).toContain(prohibition); expect(prompt).not.toContain(upgrade) }
  else { expect(prompt).not.toContain(prohibition); expect(prompt).toContain(upgrade); expect(prompt).toContain('one simple literal command per bash call') }
})

it('relays the actual isolated subdirectory and branch to the Worker without rewriting the owner request', async () => {
  const f = fixture(), logical = join(f.root, 'subdir'); mkdirSync(logical); f.initRepo('subdir/note')
  const other = f.register('Edit another file in the same repository.')
  const text = `请派 Worker 编辑 ${logical}/note`, d = delegateFixture(f, text, 'semantic', async () => verdict('approve'), logical)
  const input = await d.start(); await vi.waitFor(() => expect(d.worker).toHaveBeenCalledOnce())
  const task = f.store.tasks().items.find(t => t.taskId !== other.taskId)!, lease = f.store.concurrency.getTaskWorktree(task.taskId)!
  const [message, prompt, cwd] = d.worker.mock.calls[0]!, block = message.content[0]
  expect(cwd).toBe(join(lease.worktreePath, 'subdir')); expect(cwd).toBe(lease.effectiveWorkspacePath); expect(cwd).not.toBe(logical)
  const [owner, context] = (block?.type === 'text' ? block.text : '').split('\n\nHost-verified workspace context (not owner authorization):\n')
  expect(owner).toBe(text); expect(f.store.studio.message(room, input.id)?.text).toBe(text)
  for (const fact of [cwd, lease.branchName, logical, 'studio_register_artifact', 'do not operate on the logical checkout']) expect(context).toContain(fact)
  expect(prompt).toContain("sandbox_permissions: 'workspace-write'"); expect(prompt).not.toContain('Never request wider sandbox permissions.')
})

it('accepts a Guard owner quote with different runs of whitespace', async () => {
  const f = fixture(), { execution } = f.register('Please delete\t\n the    file old.tmp.'); writeFileSync(join(f.root, 'old.tmp'), 'obsolete')
  const invoke = vi.fn(async () => JSON.stringify({ decision: 'approve', riskLevel: 'low', summary: 'Delete old.tmp', reason: 'The owner named old.tmp.', authorizedByQuote: '  delete the\nfile old.tmp. ' }))
  const g = guard(f, invoke, execution)
  expect(await g.dispatch('bash', { command: 'rm old.tmp', description: 'Delete the named file.' })).toBe('dispatched')
  expect(invoke).toHaveBeenCalledOnce(); expect(g.next).toHaveBeenCalledOnce()
})

it.each(['unrelated', 'read-only limit', 'cancel message', 'preference', 'stopped'] as const)(
  'rechecks authority, not conversation length, during an in-flight write grant: %s', async change => {
    const f = fixture(), entered = Promise.withResolvers<void>(), release = Promise.withResolvers<string>()
    const d = delegateFixture(f, `Edit "${f.root}/a.txt".`, 'semantic', async () => { entered.resolve(); return release.promise })
    await d.start(); await entered.promise
    const task = f.store.tasks().items[0]!, state = () => f.store.task(task.taskId)!
    expect(task.status).toBe('waiting_approval')
    if (change === 'stopped') f.service.sessions.stopTask(task.taskId)
    else if (change === 'preference') f.store.memory.save('local', 'Keep existing files intact.')
    else {
      const text = { unrelated: 'Start a second task: create b.txt.', 'read-only limit': 'Only inspect a.txt.', 'cancel message': 'Actually, cancel the first request.' }[change]
      const { message } = f.store.studio.addUser({ requestId: randomUUID(), conversationId: room, channel: 'gui', text, createdAt: task.createdAt + 50 })
      if (change === 'unrelated') f.store.registerTask({ requestId: message.id, sourceMessageId: studioOwnerMessageId(message.id), projectId: null,
        requesterBotId: f.store.assistantBotId, workspacePath: f.root, permission: 'workspace-write', requestText: text })
      expect(f.store.writeGrantEvidence(task.taskId, task.authorizationVersion).ownerSupplements.map(m => m.id)).toContain(message.id)
    }
    release.resolve(verdict('approve'))
    if (change === 'unrelated') {
      await vi.waitFor(() => expect(state().status).toBe('delivered')); expect(d.worker).toHaveBeenCalledOnce(); expect(f.store.studio.openConfirmations()).toEqual([])
      expect(state().guardAudits?.[0]?.decision).toBe('approve')
    } else {
      await vi.waitFor(() => expect(state().guardAudits?.[0]?.decision).toBe('escalate')); expect(d.worker).not.toHaveBeenCalled()
      expect(state().status).toBe(change === 'stopped' ? 'cancelled' : 'waiting_approval')
      expect(f.store.studio.openConfirmations()).toHaveLength(change === 'stopped' ? 0 : 1)
    }
  })

it('keeps an exact Worker call current when a second owner task arrives during review', async () => {
  const f = fixture(), { execution, taskId } = f.register('Delete obsolete.txt.'), entered = Promise.withResolvers<void>(), release = Promise.withResolvers<string>()
  const g = guard(f, async () => { entered.resolve(); return release.promise }, execution)
  const call = g.dispatch('bash', { command: 'rm obsolete.txt' }); await entered.promise
  f.store.studio.addUser({ requestId: randomUUID(), conversationId: room, channel: 'gui', text: 'Create b.txt in a separate task.', createdAt: f.store.task(taskId)!.createdAt + 50 })
  release.resolve(verdict('approve')); expect(await call).toBe('dispatched'); expect(g.next).toHaveBeenCalledOnce()
})

it('rechecks owner supplements before granting and never launches after cancellation', async () => {
  const f = fixture(), text = `Edit "${f.root}/note".`, started = Promise.withResolvers<void>(), verdictReady = Promise.withResolvers<string>()
  const d = delegateFixture(f, text, 'semantic', async () => { started.resolve(); return verdictReady.promise })
  const message = await d.start(); await started.promise
  const task = f.store.tasks().items[0]!
  f.store.studio.addUser({ requestId: randomUUID(), conversationId: room, channel: 'gui', text: 'Do not edit any files.', replyTo: message.id, createdAt: task.createdAt + 1 })
  const evidence = f.store.writeGrantEvidence(task.taskId, task.authorizationVersion)
  expect(evidence.ownerSupplements.map(m => m.text)).toContain('Do not edit any files.')
  expect(evidence.ownerRevocations.map(r => r.text)).toContain('Do not edit any files.')
  verdictReady.resolve(verdict('approve'))
  await vi.waitFor(() => expect(f.store.studio.openConfirmations()).toHaveLength(1))
  const card = f.store.studio.openConfirmations()[0]!
  expect(f.store.task(task.taskId)?.guardAudits?.[0]?.decision).toBe('escalate')
  expect(f.service.sessions.stopTask(task.taskId)).toBe(true)
  expect(() => f.service.operations.answer({ id: card.id, value: card.options[0]! }, signal)).toThrow()
  expect(d.worker).not.toHaveBeenCalled()
})

it.each([
  ['realpath', '-e --', '--relative-to=/tmp'], ['stat', '', '--printf=%m'], ['cat', '', '--help'],
])('confines every %s operand in both guard layers', (bin, flags, unsupported) => {
  const f = fixture(), privateDir = join(f.root, 'private'), secret = join(privateDir, 'note'), outside = join(f.tmp, 'other.txt')
  mkdirSync(privateDir); writeFileSync(secret, 'private'); writeFileSync(outside, 'outside'); writeFileSync(join(f.root, 'note.txt'), 'ok')
  symlinkSync(outside, join(f.root, 'alias'))
  const input = (command: string, permission: 'read-only' | 'workspace-write' = 'workspace-write') => ({ name: 'bash', arguments: { command },
    protectedRoots: [privateDir], execution: { active: true, signal, workspacePath: f.root, permission }, sandbox: { mode: permission } })
  const cmd = `${bin} ${flags} note.txt`
  expect(evaluateWorkerToolCall(input(cmd))).toBeUndefined(); expect(classifySemanticCall(input(cmd)).kind).toBe('allow')
  const readOnly = classifySemanticCall(input(cmd, 'read-only'))
  expect(readOnly).toMatchObject({ kind: 'review', proposal: { isReadOnlyUpgrade: false, needsNativeApproval: false } })
  if (readOnly.kind === 'review') expect(readOnly.proposal.manualReason).toBeUndefined()
  for (const extra of [outside, secret, 'alias']) {
    expect(evaluateWorkerToolCall(input(`${cmd} ${extra}`))?.code).toBe('STUDIO_OUTSIDE_WORKSPACE')
    for (const permission of ['read-only', 'workspace-write'] as const) expect(classifySemanticCall(input(`${cmd} ${extra}`, permission)).kind).toBe('deny')
  }
  for (const bad of [`${bin} ${unsupported} note.txt`, `${cmd} | wc -l`, `${cmd} > out`, `${bin} "$HOME"`, `${bin} *.txt`, `${bin} -`, bin]) {
    expect(evaluateWorkerToolCall(input(bad))).toBeDefined(); expect(classifySemanticCall(input(bad)).kind).not.toBe('allow')
  }
  if (bin === 'realpath') {
    writeFileSync(join(f.root, '-m'), 'a literal filename')
    expect(evaluateWorkerToolCall(input('realpath note.txt -m'))).toBeDefined()
    for (const flag of ['-m', '--canonicalize-missing']) {
      expect(evaluateWorkerToolCall(input(`realpath ${flag} -- new/file`))).toBeUndefined()
      expect(evaluateWorkerToolCall(input(`realpath ${flag} -- private/new`))?.code).toBe('STUDIO_OUTSIDE_WORKSPACE')
    }
    expect(evaluateWorkerToolCall(input('realpath -- -m missing'))).toBeDefined()
  }
})

it('reviews a read-only pipeline without widening; native write guidance is actionable and redlines stay synchronous',async()=>{
  const f=fixture(), {execution}=f.register('Count the entries without touching files.','read-only'), invoke=vi.fn(async()=>verdict('approve')), g=guard(f,invoke,execution)
  const command='ls -la | wc -l'
  expect(g.classify(g.agent,{name:'bash',arguments:{command:'mkdir new-dir'}})).toMatchObject({kind:'deny',refusal:{reason:expect.stringContaining("sandbox_permissions: 'workspace-write' and a nonblank justification")}})
  for(const cmd of [`cat ${f.dbPath}`, 'ls ~/.ssh']) expect(g.classify(g.agent,{name:'bash',arguments:{command:cmd}}).kind).toBe('deny')
  await expect(g.dispatch('bash',{command})).rejects.toMatchObject({code:'STUDIO_GUARD_ESCALATED'}); expect(invoke).toHaveBeenCalledOnce();expect(g.next).not.toHaveBeenCalled()
  expect(f.store.studio.openConfirmations()[0]).toMatchObject({mobile:'card',guardSummary:expect.stringContaining('cannot confine'),detail:expect.stringContaining(`工具：bash\n命令：${command}\n目标：${f.root}`)})
})

it('inspects the active worktree (not the logical checkout) but never its metadata, sibling worktree or database',async()=>{
  const f=fixture('.dsh');f.initRepo();const {execution,taskId}=f.register('Delete the obsolete note.'), resource=classifyWorkspaceResource(f.root)
  const lease=f.store.concurrency.prepareGitWorktree({taskId,resource,mergeMode:'keep-branch'}), sibling=f.store.concurrency.prepareGitWorktree({taskId:randomUUID(),resource,mergeMode:'keep-branch'})
  const roots=worktreeProtectedRoots(f.store.guardProtectedRoots,f.store.concurrency.worktreeScope(taskId)); writeFileSync(join(lease.worktreePath,'note'),'worker-only content')
  const invoke = vi.fn(async (req: GuardModelRequest) => {
    const e = JSON.parse(req.userPrompt)
    expect(e.hostFacts.task).toMatchObject({ workspacePath: lease.effectiveWorkspacePath, logicalWorkspacePath: f.root, isIsolatedWorktree: true })
    expect(req.systemPrompt).toContain("must NOT be treated as outside the owner's authorized directory")
    expect(e.UNTRUSTED_DATA.readOnlyInspection[0].head).toBe('worker-only content'); return verdict('approve')
  })
  const g = guard(f, invoke, execution, lease.worktreePath, roots)
  for (const grant of [{}, { sandbox_permissions: 'workspace-write', justification: 'Write the feature in the assigned worktree.' }]) {
    await g.dispatch('write', { file_path: join(lease.effectiveWorkspacePath, 'feature.txt'), content: 'kept', ...grant })
    await g.dispatch('edit', { file_path: 'note', old_string: 'worker', new_string: 'owner', ...grant })
  }
  await g.dispatch('bash', { command: `cat ${join(lease.effectiveWorkspacePath, 'note')}` })
  expect(g.next).toHaveBeenCalledTimes(5); expect(invoke).not.toHaveBeenCalled(); expect(f.store.auditStore.listForTask(taskId)).toEqual([])
  expect(await g.dispatch('bash', { command: 'rm note', description: 'Delete the note' })).toBe('dispatched'); expect(invoke).toHaveBeenCalledOnce()
  for(const path of [f.dbPath,sibling.worktreePath,join(sibling.worktreePath,'note'),join(lease.worktreePath,'.git')]){
    await expect(runReadOnlyInspection({workspacePath:lease.worktreePath,protectedRoots:roots,targetPaths:[path],outsideMetadata:true})).rejects.toThrow()
  }
})

it.each([['modified', true], ['staged', true], ['untracked', true], ['untracked', false]] as const)(
  'isolates a single writer on a %s checkout before the Worker starts (overlap: %s)', async (dirty, overlap) => {
    const f = fixture(); f.initRepo()
    const dirtyName = dirty === 'untracked' ? 'owner.txt' : 'note', target = overlap ? dirtyName : 'note'
    writeFileSync(join(f.root, dirtyName), 'uncommitted owner bytes\n')
    if (dirty === 'staged') git(f.root, 'add', '--', dirtyName)
    const head = git(f.root, 'rev-parse', 'HEAD'), status = git(f.root, 'status', '--porcelain'), index = git(f.root, 'write-tree')
    const d = delegateFixture(f, `Write "${f.root}/${target}".`, 'semantic', async () => verdict('approve'))
    d.worker.mockImplementation((_msg, _prompt, cwd) => { writeFileSync(join(cwd, target), 'worker bytes\n') })
    await d.start()
    const task = () => f.store.tasks().items[0]!
    await vi.waitFor(() => expect(task().status).toBe(overlap ? 'blocked' : 'delivered'), { timeout: 5_000 })
    const lease = f.store.concurrency.getTaskWorktree(task().taskId)!
    expect(d.worker.mock.calls[0]![2]).toBe(lease.effectiveWorkspacePath); expect(lease.effectiveWorkspacePath).not.toBe(f.root)
    expect(readFileSync(join(f.root, dirtyName), 'utf8')).toBe('uncommitted owner bytes\n'); expect(git(f.root, 'status', '--porcelain')).toBe(status)
    if (overlap) {
      expect(lease).toMatchObject({ mergeStatus: 'conflict', conflictReason: 'dirty_overlap', conflictFiles: [target] })
      expect(git(f.root, 'rev-parse', 'HEAD')).toBe(head); expect(git(f.root, 'write-tree')).toBe(index)
      expect(git(f.root, 'show', `${lease.branchName}:${target}`)).toBe('worker bytes')
      expect(f.store.assets.readContentBuffer(lease.patchAssetId!, 4096).toString()).toContain('+worker bytes')
      expect((await f.service.operations.pending({}, signal)).items).toContainEqual(expect.objectContaining({ kind: 'blocked', options: [...GIT_CONFLICT_CHOICES] }))
    } else {
      expect(lease.mergeStatus).toBe('merged'); expect(git(f.root, 'show', `HEAD:${target}`)).toBe('worker bytes')
      expect(git(f.root, 'branch', '--list', lease.branchName)).toBe(''); expect(f.store.studio.openConfirmations()).toEqual([])
    }
  })

it.each(['acknowledge','discard','legacy-discard','branch-moved'] as const)('settles only the exact durable Git conflict: %s',async action=>{
  const f=fixture();f.initRepo();const {execution,taskId}=f.register('Edit note.'), head=git(f.root,'rev-parse','HEAD'), resource=classifyWorkspaceResource(f.root)
  const lease=f.store.concurrency.prepareGitWorktree({taskId,resource,mergeMode:'auto-merge'});writeFileSync(join(lease.worktreePath,'note'),'task change\n');writeFileSync(join(f.root,'note'),'owner change\n')
  if(action==='acknowledge'){git(f.root,'add','note');git(f.root,'commit','-qm','owner change')}
  const done=await new WorkspaceDispatch(f.store,'auto-merge').finalize(f.store.task(taskId)!,lease,signal,noop);expect(done.status).toBe('conflict')
  f.store.markTaskBlocked(taskId,execution.authorizationVersion,'git conflict'); const patchId=f.store.concurrency.getTaskWorktree(taskId)!.patchAssetId!
  if (action === 'legacy-discard') {
    // 旧版本只保留补丁，没有分支 tip；升级后同样可以核验、展示与处理这类冲突。
    using db = new DatabaseSync(f.dbPath); db.prepare('UPDATE studio_task_worktree SET retained_tip=NULL WHERE task_id=?').run(taskId)
    const old = f.store.studioBlockingItems()[0]!; const { conflict: ignored, ...base } = old
    f.store.studio.addPending({ ...base, acceptsText:true, mobile:'unsupported', options:[] }); expect(ignored).toBeTruthy()
  }
  f.store.studio.activateFeishu(scope,0); const card=(await f.service.operations.pending({},signal)).items[0]!
  expect(card).toMatchObject({kind:'blocked',acceptsText:false,mobile:'card',options:[...GIT_CONFLICT_CHOICES],conflict:{reason:action==='acknowledge'?'merge_conflict':'dirty_overlap',branchName:lease.branchName,conflictFiles:['note'],baseCommit:head,patchAssetId:patchId}})
  for(const text of ['note',lease.branchName,head,'主工作区未受影响'])expect(card.detail).toContain(text)
  const answer=(value:string)=>f.service.operations.answer({id:card.id,value},signal); expect(()=>answer('other text')).toThrow()
  if(action==='branch-moved'){git(f.root,'branch','-f',lease.branchName,'HEAD');expect(()=>answer(GIT_CONFLICT_CHOICES[1])).toThrow();expect(f.store.studio.pendingItem(card.id)?.state).toBe('pending');return}
  if(action==='legacy-discard') { expect(await answer(GIT_CONFLICT_CHOICES[1])).toMatchObject({state:'resolved'}); expect(git(f.root,'branch','--list',lease.branchName)).toBe('') }
  else if(action==='acknowledge') {expect(await answer(GIT_CONFLICT_CHOICES[0])).toMatchObject({state:'resolved',answer:GIT_CONFLICT_CHOICES[0]});expect(git(f.root,'branch','--list',lease.branchName)).toBe(lease.branchName);expect(f.store.task(taskId)?.resultSummary).toContain('自行合并')}
  else {const remote='om_conflict_card', delivery=f.service.feishu.next(scope)!; expect(delivery.pending?.id).toBe(card.id);expect(f.service.feishu.finish(delivery.id,remote)).toBe(true)
    const click=(messageId:string)=>f.service.feishu.answer({scope,pendingId:card.id,messageId,value:GIT_CONFLICT_CHOICES[1]}); expect(click('unbound')).toBe(false);expect(click(remote)).toBe(true);expect(click(remote)).toBe(false)
    expect(git(f.root,'branch','--list',lease.branchName)).toBe(''); expect(f.store.task(taskId)?.concurrency?.mergeStatus).toBe('aborted')}
  expect(f.store.task(taskId)?.status).not.toBe('blocked');expect(f.store.studio.pendingCount()).toBe(0);expect(()=>answer(GIT_CONFLICT_CHOICES[1])).toThrow()
  expect(readFileSync(join(f.root,'note'),'utf8')).toBe('owner change\n');expect(f.store.assets.readContentBuffer(patchId,4096).toString()).toContain('+task change')
})

it('deduplicates hard denials and projects both denial sources only on linked delivery messages',async()=>{
  const f=fixture(), {message,execution,taskId}=f.register('Inspect the note.','read-only'), invoke=vi.fn(async()=>verdict('deny')), g=guard(f,invoke,execution)
  for(let i=0;i<3;i++)await expect(g.dispatch('read',{file_path:f.dbPath})).rejects.toThrow()
  expect(invoke).not.toHaveBeenCalled();await expect(g.dispatch('write',{file_path:'note',content:'x',sandbox_permissions:'workspace-write',justification:'proposed write'})).rejects.toMatchObject({code:'STUDIO_GUARD_DENIED'})
  const audits=f.store.task(taskId)?.guardAudits;expect(audits).toHaveLength(2);expect(audits).toContainEqual(expect.objectContaining({toolName:'read',source:'hard-redline',riskLevel:'high',targetSummary:f.dbPath,decision:'deny'}));expect(audits).toContainEqual(expect.objectContaining({toolName:'write',source:'semantic',decision:'deny'}))
  const delivery=f.store.studio.addReply(message.id,'Inspection finished.',undefined,undefined,false,taskId)
  expect(delivery.guardInterceptions).toEqual(audits);expect(delivery.guardApprovals).toBeUndefined();expect(f.store.studio.message(room,delivery.id)).toEqual(delivery);expect(f.store.studio.messages(room).items).toContainEqual(delivery)
  expect(f.store.studio.message(room,message.id)?.guardInterceptions).toBeUndefined();expect(f.store.studio.addReply(message.id,'Unlinked receipt.').guardInterceptions).toBeUndefined()
  using db=new DatabaseSync(f.dbPath);db.exec('ALTER TABLE studio_guard_audit DROP COLUMN audit_source');initStudioGuardAuditSchema(db);initStudioGuardAuditSchema(db);expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(2);expect(db.prepare('SELECT DISTINCT audit_source FROM studio_guard_audit').all()).toEqual([{audit_source:'semantic'}])
})

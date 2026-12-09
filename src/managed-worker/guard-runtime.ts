/** 三层分类后的派发桥：模型永远不持有票据，原生审批只在具体 Worker 调用栈内消费一次。 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import { StudioError } from '../studio/pending.ts'
import type { StudioModel } from '../studio/protocol.ts'
import { evaluateSemanticGuard, validateReviewRequest, type GuardAuditRecord, type GuardModelRequest, type GuardReviewRequest, type GuardTicket } from './semantic-guard.ts'
import type { ManagedWorkerStore, StudioExecution } from './store.ts'
import { evidenceExcerpt } from './worker-evidence.ts'
import { guardActionFingerprint, type GuardClassification, type SemanticProposal, type WorkerGuardDenial } from './worker-guard.ts'

export const correctionArgs = z.strictObject({ toolName: z.string().min(1), arguments: z.record(z.string(), z.unknown()),
  basis: z.enum(['new_evidence','narrowed_scope','rule_or_fact_contradiction']), detail: z.string().min(1).max(4_000), priorActionFingerprint: z.string().min(1).exactOptional() })
type Call = Pick<ToolExecution, 'name' | 'arguments' | 'signal' | 'parent'>
type NativeRequest = { agent: Agent; toolName: string; callId?: string; signal?: AbortSignal }
interface RuntimeDeps {
  store: ManagedWorkerStore; model: StudioModel; maxReviews: number
  execution(agent: Agent): StudioExecution | undefined
  inspection?(agent: Agent): { workspacePath: string; protectedRoots: readonly string[] } | undefined
  classify(agent: Agent, call: Call): GuardClassification
  invoke(request: GuardModelRequest, projectId: string | null): Promise<string>
  intercept(agent: Agent, refusal: WorkerGuardDenial, fingerprint: string, guardSummary: string, action: string): void
  denied(agent: Agent, fingerprint: string): void
  observe(exec: ToolExecution, proposal?: SemanticProposal): void
}
interface Reviewed { ticket: GuardTicket; context: string }
const stale = () => new StudioError('STUDIO_EXECUTION_INACTIVE', 'The exact Worker action or its authorization changed.')
// 消息/偏好变更使票据失效；对象键排序避免同一冻结参数仅因跨 JSON 传输换序而重新收费。
const evidenceKey = (bundle: unknown) => createHash('sha256').update(JSON.stringify(bundle, (_key, value) =>
  value && typeof value === 'object' && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : value)).digest('hex')
const locked = () => new StudioError('STUDIO_GUARD_REVIEW_IN_FLIGHT', 'No action may execute during a correction review.')
const proposedReadOnlyLimit = (text: string) => /(?:^|[.!?;。；！？]\s*)(?:please\s+)?(?:only\s+(?:inspect|read|review)\b|(?:inspect|read|review)\s+only\b|(?:do not|don't|never)\s+(?:edit|modify|write)\b|(?:请)?(?:仅|只)(?:查看|检查|读取)|(?:禁止|不要|不得)(?:修改|写入))/iu.test(text)
const auditSummary = (a: GuardAuditRecord) => `${a.riskLevel} · ${a.summary.slice(0, 180)} — ${a.reason.slice(0, 320)}`.toWellFormed()
const fingerprint = (p: SemanticProposal) => guardActionFingerprint(p.toolName, p.canonicalArgs, p.denyCode)

/** 按 Worker 实例隔离复核结果；同一 Agent 的并行调用也必须具有自己的异步派发现场，不能套用另一调用的审批。 */
export class StudioGuardRuntime {
  readonly #reviewed = new WeakMap<Agent, Reviewed>()
  readonly #native = new AsyncLocalStorage<{ agent: Agent; ticket: GuardTicket; executionId: string; callId: string; current(): boolean }>()
  constructor(private readonly deps: RuntimeDeps) {}

  /** 写任务的常设沙箱先由相同的隔离模型审查；这里只产生审计，不授予派发票据或直接改变任务状态。 */
  async evaluateWriteGrant(taskId: string, version: number, signal: AbortSignal) {
    const { store, model } = this.deps, evidence = () => store.writeGrantEvidence(taskId, version)
    const bundle = evidence(), context = evidenceKey(bundle)
    const current = () => {
      try { return !signal.aborted && evidenceKey(evidence()) === context } catch { return false }
    }
    const manualReason = [bundle.ownerRequestText, ...bundle.ownerSupplements.map(m => m.text)].some(proposedReadOnlyLimit)
      ? 'The owner explicitly limited the task to inspection.' : undefined
    const audit = await evaluateSemanticGuard({ model, auditStore: store.auditStore, isCurrent: current, manualReason,
      invokeModel: request => this.deps.invoke(request, bundle.task.projectId), inspection: { protectedRoots: store.guardProtectedRoots } }, bundle, signal)
    return { decision: audit.decision, summary: auditSummary(audit), current }
  }

  /** 即使不匹配的下一提案已在同步守卫返回，也不能保留早前的复核批准等到第三次调用。 */
  observeProposal(agent: Agent, decision: GuardClassification, call?: Pick<Call, 'name' | 'arguments'>): void {
    if (decision.kind === 'deny' && call) {
      const execution = this.deps.execution(agent)
      if (execution) this.deps.store.recordHardRedline(execution, call.name, call.arguments, decision.refusal)
    }
    const reviewed = this.#reviewed.get(agent)
    if (reviewed && (decision.kind !== 'review' || reviewed.ticket.actionFingerprint !== fingerprint(decision.proposal))) this.#reviewed.delete(agent)
  }

  installAnswerer(agent: Agent): () => void {
    const local = agent.ctx as unknown as { on(name: 'approval/request', fn: (req: NativeRequest) => Promise<string>, options: { prepend: true }): () => void }
    return local.on('approval/request', async req => {
      const frame = this.#native.getStore()
      if (!frame || frame.agent !== agent || req.agent !== agent || req.signal?.aborted || req.callId !== frame.callId || !frame.current()) return 'rejected'
      const execution = this.deps.execution(agent)
      return execution && this.deps.store.auditStore.tickets.consumeForNativeApproval({ agentId: agent.id, toolName: req.toolName,
        activeExecutionId: frame.executionId, liveDispatch: frame.ticket, currentAuthorizationVersion: execution.authorizationVersion }) ? 'allowed-once' : 'rejected'
    }, { prepend: true })
  }

  private prepare(agent: Agent, call: Call, proposal: SemanticProposal) {
    const { store } = this.deps, execution = this.deps.execution(agent)
    if (!execution) throw stale()
    const inspection = this.deps.inspection?.(agent)
    const bundle = store.guardEvidence(execution, proposal, inspection?.workspacePath), context = evidenceKey(bundle)
    const current = () => {
      if (call.signal.aborted || this.deps.execution(agent)?.sessionId !== execution.sessionId || !store.executionCurrent(execution)) return false
      const live = this.deps.classify(agent, call)
      return live.kind === 'review' && live.proposal.manualReason === proposal.manualReason && evidenceKey(store.guardEvidence(execution, live.proposal, inspection?.workspacePath)) === context
    }
    return { execution, bundle, context, current, protectedRoots: inspection?.protectedRoots ?? store.guardProtectedRoots, fields: { taskId: execution.taskId, executionEpoch: execution.executionEpoch,
      authorizationVersion: execution.authorizationVersion, agentId: agent.id, toolName: proposal.toolName, actionFingerprint: fingerprint(proposal),
      requestedMode: proposal.requestedSandboxMode, needsNativeApproval: proposal.needsNativeApproval } }
  }

  private async evaluate(agent: Agent, call: Call, proposal: SemanticProposal, prepared: ReturnType<StudioGuardRuntime['prepare']>, review?: GuardReviewRequest) {
    const { store, model, maxReviews } = this.deps, { bundle, current } = prepared
    // 明确的只读原话不能靠模型误批改成写任务。只识别明示收紧的句子；模糊意图仍交给 Guard，绝不用关键词授予权限。
    const inspectOnly = proposedReadOnlyLimit(bundle.ownerRequestText) && proposal.isReadOnlyUpgrade
    const manualReason = proposal.manualReason ?? (inspectOnly ? 'The original owner instruction explicitly limits this task to inspection.' : undefined)
    const audit = await evaluateSemanticGuard({ model, maxReviews, auditStore: store.auditStore, review, isCurrent: current, manualReason,
      invokeModel: request => this.deps.invoke(request, bundle.task.projectId), inspection: { protectedRoots: prepared.protectedRoots, outsideMetadata: true } }, bundle, call.signal)
    if (!current()) throw stale()
    if (audit.decision === 'escalate') {
      const action = [`工具：${proposal.toolName}`, ...(proposal.toolName === 'bash' ? [`命令：${evidenceExcerpt(String(proposal.canonicalArgs.command), 900)}`] : []),
        `目标：${evidenceExcerpt(proposal.targetPaths.join(', '), 900)}`].join('\n')
      this.deps.intercept(agent, { code: proposal.denyCode, reason: 'Semantic Guard requires owner confirmation.', needsOwnerDecision: true }, audit.actionFingerprint, auditSummary(audit), action)
    } else if (audit.decision === 'deny') this.deps.denied(agent, audit.actionFingerprint)
    return audit
  }

  async review(agent: Agent, input: unknown, signal: AbortSignal) {
    const args = correctionArgs.parse(input), call = { name: args.toolName, arguments: args.arguments, signal, parent: undefined }
    const classification = this.deps.classify(agent, call)
    if (classification.kind !== 'review') throw new StudioError('STUDIO_REVIEW_INVALID', 'Only an exact reviewable proposal can be reconsidered.')
    const { proposal } = classification, p = this.prepare(agent, call, proposal), { taskId, authorizationVersion } = p.execution
    const { auditStore } = this.deps.store
    const prior = args.priorActionFingerprint ?? auditStore.listForTask(taskId).findLast(a => a.decision === 'deny' && a.toolName === args.toolName && a.authorizationVersion === authorizationVersion)?.actionFingerprint
    const review = { taskId, actionFingerprint: prior ?? '', revisedActionFingerprint: p.fields.actionFingerprint, basis: args.basis, detail: args.detail }
    if (!validateReviewRequest(review) || auditStore.priorDenial(taskId, review.actionFingerprint, authorizationVersion)?.toolName !== args.toolName
      || !auditStore.canRequestReview(taskId, review.actionFingerprint, this.deps.maxReviews)) throw new StudioError('STUDIO_REVIEW_INVALID', 'No admissible correction remains for this denial.')
    const audit = await this.evaluate(agent, call, proposal, p, review)
    if (audit.decision === 'approve') { if (!p.current()) throw stale(); this.#reviewed.set(agent, { ticket: auditStore.tickets.issue(p.fields), context: p.context }) }
    return { decision: audit.decision, reason: audit.reason, actionFingerprint: audit.actionFingerprint }
  }

  async dispatch<T>(agent: Agent, exec: ToolExecution, classification: GuardClassification, next: () => Promise<T>): Promise<T> {
    const { auditStore } = this.deps.store, execution = this.deps.execution(agent)
    if (!execution) throw stale()
    if (auditStore.isReviewInFlight(execution.taskId)) throw locked()
    const reviewed = this.#reviewed.get(agent)
    this.#reviewed.delete(agent)
    if (classification.kind === 'deny') throw new StudioError(classification.refusal.code, classification.refusal.reason)
    if (classification.kind === 'allow') { this.deps.observe(exec); return next() }
    const { proposal } = classification, p = this.prepare(agent, exec, proposal)
    let ticket: GuardTicket
    if (reviewed && !proposal.manualReason && reviewed.context === p.context && reviewed.ticket.expiresAt > Date.now()
      && (Object.keys(p.fields) as Array<keyof typeof p.fields>).every(key => reviewed.ticket[key] === p.fields[key])) ticket = reviewed.ticket
    else {
      const audit: GuardAuditRecord = await this.evaluate(agent, exec, proposal, p)
      if (audit.decision !== 'approve') throw new StudioError(audit.decision === 'deny' ? 'STUDIO_GUARD_DENIED' : 'STUDIO_GUARD_ESCALATED',
        JSON.stringify({ decision: audit.decision, reason: audit.reason, actionFingerprint: audit.actionFingerprint }))
      if (!p.current()) throw stale()
      ticket = auditStore.tickets.issue(p.fields)
    }
    if (!p.current()) throw stale()
    const executionId = randomUUID()
    if (ticket.needsNativeApproval) {
      if (!auditStore.tickets.beginNativeDispatch(ticket, executionId)) throw stale()
      try { return await this.#native.run({ agent, ticket, executionId, callId: exec.callId, current: p.current }, () => { this.deps.observe(exec, proposal); return next() }) }
      finally { auditStore.tickets.endNativeDispatch(agent.id, executionId) }
    }
    if (!auditStore.tickets.consumeForDispatch(ticket)) throw stale()
    this.deps.observe(exec, proposal)
    return next()
  }
}

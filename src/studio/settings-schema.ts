/** Validate the complete settings draft before it can reach the DSH profile writer. */
import { z } from 'zod'
import { capabilities, costs, speeds, routeRoles, taskProfiles } from './settings-protocol.ts'
import type { ConfigurationChange, FeishuCheck } from './settings-protocol.ts'

const id = z.string().min(1).max(256).regex(/^[^\s\p{Cc}\p{Cf}\p{Cs}]+$/u)
const path = z.string().max(4096).refine(value => value.isWellFormed() && !/[\p{Cc}]/u.test(value))
const appId = z.string().regex(/^cli_[a-fA-F0-9]{16}$/u)
const openId = z.string().max(256).regex(/^ou_[a-zA-Z0-9]+$/u)
const chatId = z.string().max(256).regex(/^oc_[a-zA-Z0-9]+$/u)
const binding = z.strictObject({ appId, botOpenId: openId, ownerOpenId: openId, chatId })
const model = z.strictObject({ provider: id, model: id, reasoningEffort: id.exactOptional() })
const revision = z.string().regex(/^[a-f0-9]{64}$/u)
const feishu = z.discriminatedUnion('mode', [z.strictObject({ mode: z.literal('disabled') }),
  z.strictObject({ mode: z.literal('conversation'), binding })])
// 部署层的 selfUpdate 不属于可写配置草稿；严格对象也会拒绝回传只读的登记提示。
const config = z.strictObject({ stateDir: path.min(1), studioCwd: path.min(1), assistantModel: model.nullable(), leaderModel: model.nullable(),
  advisorModel: model.nullable().exactOptional(), guardModel: model.nullable().exactOptional(),
  guardMode: z.enum(['off', 'semantic']).exactOptional(), guardMaxReviews: z.int().min(0).max(3).exactOptional(),
  gitConcurrentMergeMode: z.enum(['auto-merge', 'keep-branch']).exactOptional(),
  assetPolicy: z.strictObject({ quotaMb: z.int().positive().max(1_048_576), maxFileMb: z.int().positive().max(1024), retentionDays: z.int().nonnegative().max(36_500) }).exactOptional(),
  feishu, workerModelRoutes: z.array(model.extend({ id, capabilityTier: z.enum(capabilities).exactOptional(), costTier: z.enum(costs).exactOptional(),
    speedTier: z.enum(speeds).exactOptional(), allowedRoles: z.array(z.enum(routeRoles)).max(3).exactOptional(),
    taskProfiles: z.array(z.enum(taskProfiles)).min(1).max(3).exactOptional() })).max(64),
  workerModelDefaults: z.strictObject({ assistant: id.exactOptional(), leader: id.exactOptional(), read: id.exactOptional(), edit: id.exactOptional(), reasoning: id.exactOptional() }),
  defaultWorkerPermission: z.enum(['read-only', 'workspace-write']),
})

export const configurationChange = z.strictObject({ revision, config, routingVersion: z.literal(2).exactOptional(), allowReload: z.literal(true),
  verificationId: z.uuid().exactOptional(), directory: z.strictObject({ mode: z.enum(['copy', 'empty']), confirmation: path }).exactOptional(),
}) satisfies z.ZodType<ConfigurationChange>

/** The credential is supplied to one explicit verification action only, never to the ordinary configuration API. */
export const feishuCheck = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('start'), revision, appId, botOpenId: openId.exactOptional(), ownerOpenId: openId.exactOptional(),
    chatId: chatId.exactOptional(), secret: z.string().min(1).max(256).regex(/^[^\s\p{Cc}\p{Cs}]+$/u).exactOptional() }),
  z.strictObject({ action: z.enum(['status', 'cancel']), id: z.uuid() }),
]) satisfies z.ZodType<FeishuCheck>

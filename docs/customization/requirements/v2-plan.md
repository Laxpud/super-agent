# Agent Studio V2 设计与分阶段实施计划

> **更新日期：** 2026-12-10　｜　**定位：** Agent Studio V2（日常增效与智能守卫）的详细架构设计、已拍板边界、分阶段实施路径与验收标准。　｜　**状态：** 阶段 A–D、12 项现场打磨、隔离副本真实模型实测及真实 super-agent 真机终验已全部通过，V2 正式收口（进展见 [定制进展与下一步](../progress.md#2026-12-10--v2-真实-super-agent-真机终验通过与正式收口记录)）。

## 1. 背景与目标

V1 与 V1.1 已经跑通了「Web + 飞书统一入口、本地工作区真实执行、双端内嵌卡片与富文本、实时受理反馈、受控自举更新」的日常闭环。在此基线上，V2 聚焦**日常增效**与**智能守卫**四个核心方向，解决高频使用中的四类瓶颈：

1. **模型选用与排障止损粗糙**：已有命名路由清单（`WorkerModelPolicy`）尚无能力/费用/速度元数据与按场景选路策略，缺少复杂问题可咨询的独立 Advisor，也缺少反复失败时的自动止损与受阻汇报。
2. **文件输入与非文本产物未闭环**：对话仍依赖纯文本粘贴，Web 与飞书尚不支持把文件/图片直接作为任务材料交给 Worker；`studio_task.artifacts` 目前仅存文本摘录，图表、表格、报告、补丁等文件产物缺少跨端索引、预览下载与空间生命周期治理。
3. **安全拦截过度依赖人工确认**：V1 的 [worker-guard.ts](../../../src/managed-worker/worker-guard.ts) 对工作区内 `bash` 采用极窄静态白名单，对工作区外路径与沙箱提权一刀切拦截，导致大量已在用户指令中明确授权的动作仍需频繁人工点「允许」。
4. **多任务同目录写入缺乏并发隔离**：多个写任务同时指向同一本地仓库或目录，或执行期间用户手工改动同一文件时，尚无 `git worktree` 隔离、串行写锁或基线冲突校验，存在静默覆盖风险。

## 2. 已确认的设计决策与边界

以下设计边界已完成讨论并拍板，作为 V2 四个阶段的硬约束：

| 议题 | 拍板方案 | 边界与说明 |
| --- | --- | --- |
| **V2 范围与阶段顺序** | 全量覆盖蓝图四大能力，按 **阶段 A（模型调度 / Advisor / 止损）→ 阶段 B（文件输入与受管产物）→ 阶段 C（语义 Guard 与有限复核）→ 阶段 D（共享资源并发保护）** 依次落地。 | 阶段 A 先补齐路由元数据与角色模型底座，直接服务阶段 C 的独立 Guard 模型配置；阶段 B 先建好受管产物快照，直接承接阶段 D 清理 `git worktree` 前的交付物。 |
| **双端文件材料输入** | **Web 与飞书同步打通**：Web 支持拖拽/上传到受管目录 + 附加本机路径引用；飞书私聊收到的图片/文件自动拉取落盘并关联至当前消息/任务。 | 不可读、格式不支持或拉取失败时如实反馈，绝不假装已读取；材料只定向暴露给获准执行者。 |
| **受管产物存储与生命周期** | **引用优先（`reference`）+ 按需快照（`managed`）+ 配额/过期 GC**，不盲目全量复制工作区文件。 | 持久工作区内的产物默认仅登记元数据与 SHA-256（Studio 永不删除工作区原文件）；跨端上传、临时目录/待清理 worktree、中小体积显式固定交付物才落入受管副本（单文件复制上限默认 50 MB，同文件系统优先硬链接/内容去重）。受管目录支持总配额（默认 2 GB）、过期保留期（默认 30 天）、单条 Pin 长期保留与 LRU 自动清理（保留元数据记录）。 |
| **飞书产物回传策略** | 图片与中小体积常规产物可直接回传飞书私聊；超出体积阈值或敏感类型仅发摘要与 Web 取回入口。 | 不默认外传大文件或敏感文件；若飞书应用未开通对应上传/下载权限，按绑定优雅降级并给出设置页提示，不阻断主流程。 |
| **语义 Guard 定位与范围** | 对标 Codex Guardian / "approve for me"，采用 **三层漏斗**：确定性直通 → 语义 Guard 代批（涵盖工作区内高影响命令、工作区外路径、联网/装包/外部命令等受控单次提权）→ 极窄硬红线。 | **允许 `read-only` 任务在用户真实原话明确包含修改意图时由 Guard 升级放行**；若原话仅要求查看或意图模糊，则 `deny` 或 `escalate`。硬红线仅保留三项：Studio 控制面/数据库与本机核心凭据保护、自举更新人工确认、已中止会话/已撤销授权。 |
| **Guard 可见度与设置项** | 自动放行时在对话中展示**极简折叠提示**（如「Guard 已代批放行 N 项动作」，默认不刷屏、展开看详情），同时完整写入任务收据与审计日志；在「Studio 设置」开放 **Guard 开关/模式、Guard 模型选择、纠错复核次数上限**。 | 复核仅在提供新证据、实质缩小范围或具体指出事实/规则矛盾时允许，复核期间严禁执行；动作指纹或授权版本变化则旧批准立即失效。 |
| **精细调度、Advisor 与止损** | 扩展 `WorkerModelPolicy` 支持路由元数据（能力 / 费用 / 速度 / 用途限制）并按「效果 → 费用 → 速度」选路；Advisor 为一次性只读专家咨询工具；反复失败自动标 `blocked`。 | Advisor 不持有写权限、不直接派工，咨询记录挂在任务/项目下可查；止损保留全部已有进展并清晰回报障碍与继续条件。 |
| **共享资源并发修改保护** | Git 仓库默认自动建独立 `git worktree` + 任务分支隔离，收尾**默认自动快进/三方安全合并**，并在「Studio 设置」提供切换选项（可切为「保留分支/补丁待审」）；非 Git 目录采用排他写锁串行 + 基线哈希防覆盖。 | 任何冲突（合并冲突、目标分支脏改动冲突、非 Git 期间用户手工改文件）一律中止覆写、保留现场并清晰报告。 |

---

## 3. 阶段 A · 精细模型调度、Advisor 协作与反复失败止损

### A.1 路由元数据与「效果 → 费用 → 速度」调度

1. **配置与协议扩展**
   - 在 [settings-protocol.ts](../../../src/studio/settings-protocol.ts)、[settings-schema.ts](../../../src/studio/settings-schema.ts) 与 [text-worker-model-policy.ts](../../../src/managed-worker/text-worker-model-policy.ts) 扩展命名路由 `WorkerModelRouteConfig`（保持向后兼容，新增字段均可选）：
     - `capabilityTier?: 'basic' | 'standard' | 'strong'`（能力档位）
     - `costTier?: 'low' | 'medium' | 'high'`（费用档位）
     - `speedTier?: 'fast' | 'medium' | 'slow'`（速度档位）
     - `allowedRoles?: ('worker' | 'advisor' | 'guard')[]`（适用角色/用途限制，未设置时默认仅限 `worker`，遵循用户关于部分模型限制用途的偏好）
     - `taskProfiles?: ('read' | 'edit' | 'reasoning')[]`（适用任务类型标签）
   - 扩展角色默认配置：
     - `workerModelDefaults` 保留 `assistant` / `leader`，新增按任务类型的可选默认路由映射（`read` / `edit` / `reasoning`）及独立角色槽位 `advisorModel`（供 A.2）与 `guardModel`（供阶段 C，提前预留并支持校验）。
     - 保留 [models.ts](../../../src/studio/models.ts) 的实时目录校验：配置保存与派工前均核验精确三元组 `provider + model + reasoningEffort`，不编造未声明的回退路线。
2. **调度优先级与覆写边界**
   - 在 [text-worker-model-policy.ts](../../../src/managed-worker/text-worker-model-policy.ts) 实现确定性选路函数 `selectWorkerRoute()`：
     1. 若派工参数显式指定了 `routeId`，先校验该路由在允许清单且允许 `worker` 角色使用，命中即采用；
     2. 否则按任务的最低能力要求（`read` / `edit` / `reasoning` 或显式 `minCapability`）过滤候选路由；
     3. 在满足能力要求的候选中，严格按 **效果达标 → 费用更低（`low < medium < high`）→ 速度更快（`fast < medium < slow`）** 排序选中，不默认一律拉满最高档；
     4. 若路由均未填写元数据，平滑回退到现有角色默认路由与宿主默认模型。
   - 在 `studio_task`（或执行记录表 `studio_task_execution`）记录该次实际使用的 `routeId` 与模型三元组，方便任务详情页溯源核对。

### A.2 Advisor 按需只读咨询

1. **受控工具 `studio_consult_advisor`**
   - 在 [protocol.ts](../../../src/studio/protocol.ts) 新增工具常量 `CONSULT_ADVISOR = 'studio_consult_advisor'`；在 [assistant.ts](../../../src/managed-worker/assistant.ts) 仅对 **Assistant** 与 **现任项目 Leader** 注册，并纳入 `ownerRequest()` 归属校验与 `ctx.tools.guard` 白名单。
   - 输入参数：`question`（明确待解决的争议/疑难）、`contextSummary`（当前进展、约束与已尝试路径）、可选 `taskId`（关联任务）与 `workspaceFiles`（可选只读文件路径列表，经工作区路径校验后由宿主安全截取摘录，Advisor 自身不写文件、不执行 shell）。
2. **独立隔离会话与只读契约**
   - Advisor 使用独立 `advisor` 角色会话（复用 `StudioRecordRole` 已有的 `'advisor'`），绑定 `advisorModel` 配置（默认倾向高思考深度强推理配置，未配置时需明确报错提示先在设置页配置或显式回退，不静默降级）。
   - 宿主对 Advisor 会话施加严格只读约束（零写工具、零 shell、不可派工、不可立项、不可调用自更新），输出结构化建议（结论 / 备选方案 / 风险点 / 建议下一步）。
3. **咨询留痕与展示**
   - 在 [store.ts](../../../src/managed-worker/store.ts) 新增 `studio_advisor_consultation` 表（`consultation_id`, `project_id`, `task_id`, `requester_role`, `requester_session_id`, `advisor_session_id`, `model_json`, `question`, `advice_text`, `created_at`）。
   - 任务详情 API 与 Web 任务详情面板展示关联的 Advisor 咨询记录，支持溯源到只读会话记录。

### A.3 反复失败止损机制

1. **失败证据追踪与止损判定**
   - 在任务账本与执行记录中跟踪连续失败状态（`failure_streak`、`last_failure_signature`、`last_strategy_hash`、`blocked_reason`）：
     - **同签名重复失败**：连续 ≥ 2 次执行命中同一失败签名（相同检查命令失败输出摘要、相同 Guard 拒绝指纹或相同运行时错误码）且派工指令/策略未发生实质变化；
     - **连续无进展失败**：同一任务连续 ≥ 3 次执行均未达成预期（含校验失败、异常中断、无新文件改动/无新证据产出）。
   - 上限参数设合理默认值并纳入设置/常量管理；当用户补充了新指令、修改了授权或 Leader 明确提供了新证据/新策略时重置连续失败计数。
2. **自动止损动作**
   - 命中止损条件时，宿主拒绝继续同策略重试，保留已保存的文件改动、检查收据与产物，将任务状态推进至 `blocked`，写入结构化 `blockedReason`（具体障碍、已尝试路径、解除继续条件），并主动通知当前负责人（Leader / Assistant）与双端用户，杜绝模型空转烧额度。

---

## 4. 阶段 B · 文件材料输入（Web + 飞书）与受管产物交付

### B.1 统一资产存储与数据模型

1. **受管存储目录布局**
   - 在 Studio `stateDir` 下建立独立目录 `assets/`（与 SQLite 状态库同级，并受 `protectedRoots` 写保护，Worker 仅获准只读访问分配给当前任务的输入材料，写产物通过宿主受控登记完成）：
     - `assets/blobs/<sha256前2位>/<sha256>`：内容寻址存储（同文件系统复制/快照优先 `linkSync` 硬链接或复用已有同哈希 blob，避免重复占空间）。
     - `assets/tmp/`：下载与上传临时落盘区，校验完成后原子移入。
2. **SQLite 新增表结构（兼容现有库迁移）**
   - `studio_asset`（统一索引输入材料与受管产物）：
     - `asset_id`（主键）、`direction`（`'input' | 'output'`）、`storage_mode`（`'reference' | 'managed'`）、`origin_channel`（`'web' | 'feishu' | 'workspace' | 'worktree'`）
     - `conversation_id`、`project_id`、`task_id`、`message_id`（可空，支持先挂消息再随派工绑定任务）
     - `filename`、`mime_type`、`size_bytes`、`sha256`
     - `source_path`（原始本机路径，对 `reference` 为读取地址；对 `managed` 保留溯源路径）
     - `managed_blob`（`managed` 模式指向 blob 相对路径；GC 清理后置空）
     - `pinned`（`0 | 1`，长期保留标记）、`state`（`'available' | 'source_changed' | 'source_missing' | 'expired'`）
     - `label`、`created_at`、`last_accessed_at`、`expires_at`
   - `studio_task.artifacts` 继续向后兼容既有纯文本 `StudioArtifact`，同时通过结构化任务详情返回 `inputs: StudioAssetSummary[]` 与 `outputs: StudioAssetSummary[]`（或扩展判别联合 `StudioArtifact`），保持历史任务零破坏读取。

### B.2 双端文件材料输入

1. **Web 端输入（双形态并存）**
   - **拖拽/选择上传**：在 [http.ts](../../../src/studio/http.ts) 新增同源鉴权上传端点 `POST /agent-studio/api/assets/upload`（流式限额，默认单文件上限 50 MB，可配置；带 MIME 与扩展名识别、内容哈希落盘，返回 `assetId`）。在 [conversation.tsx](../../../src/studio-web/conversation.tsx) 输入栏支持拖拽文件、粘贴图片与按钮选文件，展示待发附件芯片，随消息一起提交。
   - **本机路径引用**：支持在输入栏或任务表单中附加本机绝对路径作为 `reference` 材料；宿主立即校验路径存在性、可读性与非受保护凭据路径（禁止附加 Studio 数据库、DSH 凭据、`~/.ssh` 等敏感路径），不可读或被拒时立即在界面给出明确反馈，绝不静默忽略或假装已读取。
2. **飞书端输入（图片与文件同步打通）**
   - 在 [feishu-sdk.ts](../../../src/studio/feishu-sdk.ts) 封装 `im.v1.messageResource.get`（按 `message_id` + `file_key` + `type: 'image' | 'file'` 流式下载并遵守单文件大小上限与超时控制）。
   - 在 [feishu.ts](../../../src/studio/feishu.ts) 扩展入站消息解析：
     - 支持 `image`、`file` 以及 `post` 富文本中内嵌的图片/文件节点；
     - 收到后立即自动下载到受管 `assets/` 目录并登记为 `direction='input', storage_mode='managed', origin_channel='feishu'`，关联到该条 Studio 消息；
     - 若文件超限、格式不支持或缺少飞书资源读取权限，立即在原消息链路如实回复失败原因（同时保留文本部分正常进入对话，权限缺失按绑定去重降级提示）。
3. **材料定向交给执行者**
   - Assistant / Leader 派工时，宿主将绑定到来源消息（或显式引用的 `assetId` 列表）的材料清单注入任务上下文，并在 [worker-guard.ts](../../../src/managed-worker/worker-guard.ts) 的第 1 层允许该任务 Worker **只读**访问这些已核准的材料路径（即使材料位于受管 `assets/` 目录或用户明确附加的外部可读路径），其他任务的材料严格隔离不可读。
   - 文本/表格/日志/JSON/代码/图片等受支持材料给出清晰类型、大小与可读路径（图片可通过 `read_image` 查看）；二进制/加密/损坏文件明确标示类型与不可直接文本读取状态。

### B.3 受管产物登记、预览与生命周期管理（GC）

1. **产物登记机制（引用优先，按需快照）**
   - 为 Worker 注册受控工具 `studio_register_artifact`（并支持宿主在 `worktree` 清理前自动收集声明产物）：
     - 若目标路径位于持久 `workspacePath` 内且未被标记强制快照且非临时路径：默认按 `storage_mode = 'reference'` 登记元数据（`path / mime / size / sha256 / label`），**零额外磁盘复制**；
     - 若目标来自临时目录、即将清理的 `git worktree`，或单文件小于快照上限（默认 50 MB）且显式请求 `snapshot: true`（如易被后续任务覆写的图表/补丁/报告）：按 `storage_mode = 'managed'` 写入内容寻址 blob（同文件系统优先硬链接）；
     - 超过单文件快照上限的巨型文件（如仿真体数据、大模型权重）一律强制 `reference` 并如实提示不复制副本。
   - 读取/下载 `reference` 产物前实时校验文件存在性与 SHA-256（大文件可结合 `mtime + size` 快检与按需哈希校验）；若原文件已被外部修改或删除，如实展示 `source_changed` / `source_missing` 状态；**Studio 在任何情况下都绝不删除用户工作区里的原文件**。
2. **Web 预览、下载与空间治理**
   - 在 [http.ts](../../../src/studio/http.ts) 新增：
     - `GET /agent-studio/api/assets/:id/content`（安全 `Content-Disposition`、`nosniff`、禁止 HTML/SVG 主动脚本执行的内联渲染风险，支持图片/纯文本/Markdown/CSV 安全预览与全类型下载）；
     - `POST /agent-studio/api/assets/:id/pin`（切换长期保留 Pin 状态）；
     - `GET /agent-studio/api/assets/storage` 与 `POST /agent-studio/api/assets/gc`（查看受管空间占用、文件数、可回收量与手动触发清理）。
   - **自动 GC 策略**：
     - 在「Studio 设置 → 存储与产物」可配置：受管存储总配额（默认 `2048 MB`）、单文件上传/快照上限（默认 `50 MB`）、已完结/归档任务受管副本保留天数（默认 `30` 天）。
     - 定时（低频如每小时）与写入超配额时触发 GC：仅清理**非活跃任务且 `pinned = 0`**的 `managed` 副本（先清过期项，仍超配额再按 `last_accessed_at` LRU 淘汰），若 blob 无任何存活 `studio_asset` 引用则删除物理文件；数据库元数据保留并标记 `state = 'expired'`，保证历史任务仍可追溯“曾产出过何物”。

### B.4 飞书产物回传策略

1. 在 [feishu-sdk.ts](../../../src/studio/feishu-sdk.ts) 封装 `im.v1.image.create`（图片上传换 `image_key`）与 `im.v1.file.create`（文件上传换 `file_key`），并封装对应发送接口。
2. **回传分流规则**：
   - 图片类产物（PNG/JPEG/WebP/GIF，且 ≤ 飞书图片限制，默认 ≤ 10 MB）：随任务交付消息直接发送图片预览；
   - 中小体积常规交付文件（如 `.md` / `.csv` / `.pdf` / `.patch` / `.txt` / `.json`，默认 ≤ 10 MB 且非敏感凭据/私钥模式）：直接作为飞书文件消息回传；
   - 超体积、敏感后缀（`.env` / `.pem` / `.key` / 凭据类）、或 `source_missing` 产物：不自动外传，只在交付卡片中列出文件名、大小、路径与「在 Web Studio 查看/下载」指引。
   - 若缺少飞书图片/文件上传权限，优雅降级为摘要 + Web 取回提示，并在设置页标明所需权限。

---

## 5. 阶段 C · 模型语义 Guard 与有限纠错复核

### C.1 三层漏斗执行架构（对标 Codex Guardian）

结合 [index.ts](../../../src/managed-worker/index.ts) 中 DSH 既有的两个钩子（同步 `ctx.tools.guard` 与异步 `tools/execute` 中间件），将 Worker 工具调用拆分为清晰的三层漏斗：

1. **第 1 层 · 确定性直通（同步 `ctx.tools.guard`，零模型成本）**
   - 获准工作区内的常规只读工具（`studio_list_directory` / `read` / `read_image` / `glob` / `grep`）、本任务已绑定的只读输入材料、以及 `workspace-write` 下的工作区内 `write` / `edit` 与既有安全测试/只读检查命令，直接放行，零延迟、零模型消耗。
2. **第 3 层 · 极窄硬红线（同步 `ctx.tools.guard`，永远不可由 Guard 自动放行）**
   - 无论用户怎么说、模型怎么判，以下三类一律由宿主确定性拦截，不送语义 Guard 代批：
     1. **Studio 自身控制面与本机核心凭据保护**：禁止 Worker 读写或经 shell 访问 Studio `stateDir`（数据库、锁、配置）、DSH 凭据与 profile 配置目录、`~/.ssh` 私钥、系统敏感凭据目录；
     2. **Agent Studio 自举更新切换**：`studio_prepare_self_update` 触发的重建/切换/重启永远必须经人工确认卡片批准；
     3. **失效执行与显式撤销边界**：已中止/已失权 Worker 会话、无活跃归属任务、或目标动作已被用户最新撤销记录明确禁止。
3. **第 2 层 · 语义 Guard 代批（异步 `tools/execute` 中间件，真正减少人工点确认）**
   - 凡是不在第 1 层直通、也未触犯第 3 层硬红线的动作——包括：
     - 工作区内高影响/复杂 `bash`（如 `rm` / `mv` / `cp`、脚本 `python` / `node`、管道与链式命令、`git add / commit / checkout / reset`、清理算例目录等）；
     - 跨出默认工作区边界的读写（如读取/清理用户指令里点名的外部算例目录）；
     - 需要放宽沙箱/联网/外部命令的操作（如 `pnpm install`、`curl`、`ssh` / `rsync` 等）；
     - `read-only` 任务中 Worker 发起的写入或改写命令（核验用户真实原话是否实际包含修改授权）。
   - 均进入异步语义 Guard 审查流程（若用户在设置中将 Guard 切为「关闭/纯人工确认」，则跳过模型审查，直接按 V1 逻辑走双端人工确认卡）。

### C.2 宿主权威上下文与防提示注入隔离

1. **权威证据包（仅由宿主构造）**
   - Guard 审查器只能消费以下由宿主从数据库与当前请求直接装配的不可伪造信息：
     - 用户的**原始请求原文**（`studio_task.request_text` 与来源消息原文）；
     - 该任务所属对话/项目在任务创建之后的**用户跨渠道补充指令**与**最新撤销/收紧记录**；
     - 任务当前的 `workspacePath`、`permission`、`authorizationVersion`、以及本项目已生效的显式偏好/禁令；
     - 本次待执行工具的**真实工具名、规范化参数、解析后的实际目标路径清单与影响范围评估**（由宿主确定性提取）。
   - **严格隔离**：绝不把 Worker 的对话思考、自我辩解或 `justification` 文本当作用户授权依据（Worker 自述仅作为待核验的“动作声明”放在独立隔离区，并在系统提示词中明确标为不可信输入）。
2. **Guard 只读补查能力**
   - 面对诸如“清理选中的算例结果、保留输入文件”这类需看现场才能判断真实效果的命令，Guard 会话可配置极窄的**只读检查工具**（仅限列目录/查看文件头/检查 `git status` 或目标文件列表，严禁写文件、严禁运行任意 shell，最多有限步如 3 步与严格超时上限如 20s），核实实际影响对象后再下裁决。

### C.3 裁决分流、单次提权契约与 DSH 宿主适配

1. **结构化三选一裁决**
   - Guard 必须输出强校验 JSON 裁决：`{ decision: 'approve' | 'escalate' | 'deny', riskLevel: 'low' | 'medium' | 'high', summary: string, reason: string, authorizedByQuote?: string }`。解析失败、超时或模型不可用时一律**安全降级为 `escalate`**（转双端人工确认卡，绝不静默放行）。
   - **`approve`（代批放行）**：
     - 宿主为该**精确动作指纹 + 当前 `authorizationVersion`**签发一次性放行票据（单次消费，动作参数或授权版本一变立刻失效，绝不永久放宽整个 Worker 会话沙箱）。
     - 若该动作属于 `read-only` 任务的合意修改或需要单次沙箱提权，在模型裁决 `approve` 后由 Worker 发起携带 `sandbox_permissions` 的全新单次调用，经 `tools/execute` 核验后由该 Worker 专属的原生 `approval/request` 应答器在精确调用栈内原子消费一次性票据（`allowed-once`），会话常驻沙箱保持不放宽（`read-only -> workspace-write -> read-only`），并完整计入 `worker-evidence.ts` 宿主收据（变更文件与命令输出同样留证）。
     - **DSH `0.2.2-rc.5` 已实测机制与透明边界**：实测确认 DSH `0.2.2-rc.5` 会在进入工具钩子前冻结 `exec.arguments`，因此单次提权不能在钩子内改写参数，而是通过 Worker 自身发起带 `sandbox_permissions` 的全新调用 + Worker 专属 `approval/request` 应答器消费精确一次性票据（`allowed-once`）完成，绝不放宽常驻沙箱；同时由于 DSH `0.2.2-rc.5` 原生沙箱仅限制写入而不隔离进程读取，可静证路径范围的字面文件操作（`rm` / `cp` / `mv`）、有界 Python 与经校验的 `git commit` 在获用户授权时可由语义 Guard 自动代批放行，而无法在静态层排除对第 3 层受保护凭据间接读取的不透明任意 shell 脚本或管道命令，则透明 fail-closed 转人工确认（并在确认卡附上 Guard 风险摘要）。
   - **`escalate`（升级人工确认）**：
     - 挂起任务（`waiting_approval`），通过既有双端确认卡管道推送 Web 内嵌卡 + 飞书交互卡片，卡片内附上 Guard 的动作摘要与风险说明；用户点批准后签发该单次动作许可并继续，拒绝则记录为人工拒绝。
   - **`deny`（明确拒绝）**：
     - 阻断本次调用，返回结构化拒绝理由给 Worker，并在审计表登记该拒绝指纹与计数；禁止 Worker 换壳/改写等效命令反复试探绕过。

### C.4 极简折叠提示与有限纠错复核

1. **对话内极简折叠提示（自动放行可见度）**
   - 为避免打断主阅读流、同时保证透明可核查：同一任务/轮次内由 Guard 自动放行的动作，汇总持久化到 `studio_guard_audit` 表，并在 Web 对话流对应轮次下方渲染一行**极简折叠提示条**（如 `Guard 已代批放行 2 项动作 ▸`），默认折叠不刷屏，点击展开可见每项动作的工具、目标摘要、引用用户授权依据与时间戳；飞书端在最终交付卡片底部附一行紧凑摘要（如「已由 Guard 自动放行 2 项动作，详见任务收据」），不单独多发刷屏消息。
2. **有限纠错复核（Review）**
   - 当某动作被 Guard `deny` 后，仅当执行方通过结构化复核入口提交以下三类之一时，允许发起有限次纠错复核：
     1. **新事实证据**（指出 Guard 漏看的文件/目录事实，由宿主只读核验）；
     2. **实质缩小范围**（如从删除整个目录收窄为仅删除明确指定的结果子文件）；
     3. **具体指出规则适用或事实读取矛盾**。
   - 复核期间原动作**严格禁止执行**；每个任务或同一被拒动作指纹的复核次数受设置项 `guardMaxReviews`（默认 `1`，可配 `0–3`）硬限制，超限后禁止再次复核，只允许放弃或转人工确认。复核改判 `approve` 同样受精确动作指纹与当前 `authorizationVersion` 绑定。

### C.5 「Studio 设置」新增 Guard 选项

在 [settings-schema.ts](../../../src/studio/settings-schema.ts)、[settings-protocol.ts](../../../src/studio/settings-protocol.ts) 与 [settings.tsx](../../../src/studio-web/settings.tsx) 新增「安全与 Guard」配置分组：
- `guardMode`: `'off' | 'semantic'`（默认 `'semantic'`；`'off'` 表示跳过模型审查，所有超第 1 层动作直接走双端人工确认卡）
- `guardModel`: `StudioModel | null`（独立 Guard 模型配置，支持从允许清单选择低延迟强指令遵循模型；未配置时可明确提示或显式回退，且通过 `confirmStudioModel` 实时校验）
- `guardMaxReviews`: `number`（整数 `0–3`，默认 `1`，单任务/同动作最大纠错复核次数）

---

## 6. 阶段 D · 共享资源并发修改保护

### D.1 工作区类型识别与并发协调层

新增轻量模块 `src/managed-worker/workspace-concurrency.ts`，在所有 `workspace-write` 任务（含阶段 C 中 Guard 升级产生写动作的场景）获取执行权前统一介入：
1. **规范化资源键**：基于 `realpathSync` 识别目标工作区是否处于 Git 仓库中（定位 `git rev-parse --show-toplevel` 作为仓库根键，普通目录以其真实路径作为目录键）。
2. **只读 vs 写入兼容**：纯只读任务不阻塞其他只读任务；仅当目标资源已有活跃写任务或进入提交/合并临界区时触发隔离或串行协调。

### D.2 Git 仓库：`git worktree` 隔离与可切换合并策略

1. **自动隔离触发与创建**
   - 当某个 Git 仓库同时出现多个写任务（或启用强制 worktree 隔离）时，宿主为写任务在 `<stateDir>/worktrees/<taskId>` 创建独立 `git worktree` 与独立任务分支 `studio/task-<shortTaskId>`（基于当前 `HEAD` 提交点，记录 `baseCommit` 与 `targetBranch`）。
   - 若创建前发现主工作区目标分支存在**未提交的脏文件**：
     - 不强行 `stash` 或修改用户的未提交工作区，如实记录基线状态；`worktree` 基于当前 `HEAD` 隔离运行，合并阶段若目标工作区脏文件与任务改动路径重叠，直接中止自动合并并报告冲突，绝不静默覆盖用户未提交改动。
   - Worker 整个生命周期内的 `workspacePath` 指向其专属 `worktree`，并自动继承阶段 B 绑定的输入材料；收尾前先执行阶段 B 的**受管快照收集**，确保 worktree 清理后图表、报告、补丁等产物不会丢失。
2. **两种可切换收尾策略（在「Studio 设置」中配置）**
   - 配置项 `gitConcurrentMergeMode`: `'auto-merge' | 'keep-branch'`（默认 `'auto-merge'`）：
     - **`auto-merge`（默认）**：对同一仓库根获取串行合并锁 → 检查主工作区是否有与改动路径重叠的未提交修改 → 优先尝试快进合并（`git merge --ff-only`）或无冲突三方合并 → 合并成功且工作区干净后自动清理临时 `worktree` 与临时分支，并在任务收据中记录合并提交 SHA；**一旦发生任何冲突或脏文件重叠**，立即 `git merge --abort` 回滚原分支至干净状态，**保留任务分支与补丁产物**，任务标为 `blocked`（或需人工介入收尾状态）并清晰列出冲突文件列表与分支名。
     - **`keep-branch`（保留分支待审）**：不改写主分支，任务改动保留在 `studio/task-<shortTaskId>` 分支（并自动生成 `.patch` 受管产物快照供随时查看/下载），清理临时 worktree 目录或按需保留，在交付摘要中给出分支名、基线提交与合并命令建议，由用户或 Leader 决定何时合并。

### D.3 非 Git 目录：串行写锁与基线哈希防覆盖

面向科研算例目录、纯文档目录等非 Git 工作区：
1. **按目录排他写锁（串行排队）**：
   - 同一真实路径（及父子包含路径）同时只允许一个写任务进入执行；后续到达的同目录写任务保持 `queued` 并明确展示排队原因（正在等待任务 `taskId` 释放工作区），前序任务进入终态（含取消/失败/重启恢复）立即释放锁并唤醒下一项。
2. **基线快照与并发手工修改防覆盖**：
   - 在 Worker 首次 `read` 或拟修改目标文件前，宿主记录该文件的基线指纹（`size + mtimeMs + sha256`）。
   - 在每次 `write` / `edit` 执行前（经 `tools/execute` 中间件）校验目标文件当前指纹是否仍与本任务基线（或本任务上一次合法写入后的指纹）一致：
     - 若检测到文件在任务运行期间被用户或外部进程手工修改过，立即阻断本次覆写，返回冲突错误并标明被外部改动的文件路径，保留现场供用户确认或由 Worker 重新读取后再处理，**绝不静默覆盖用户手工改动**。

---

## 7. 跨阶段协同契约与终态预留

1. **模块新增与改造边界**（实施时同步更新 [docs/007-architecture.md](../../007-architecture.md) 模块与测试索引表）：
   - **阶段 A**：扩展 `src/managed-worker/text-worker-model-policy.ts`、`src/managed-worker/assistant.ts`、`src/managed-worker/store.ts`、`src/studio/settings-*.ts`、`src/studio-web/settings.tsx`；新增 `src/managed-worker/advisor.ts` 与 `src/managed-worker/stop-loss.ts`。
   - **阶段 B**：新增 `src/studio/assets.ts`（受管资产存储、哈希去重与 GC）；扩展 `src/studio/http.ts`、`src/studio/feishu-sdk.ts`、`src/studio/feishu.ts`、`src/managed-worker/worker-guard.ts`、`src/studio-web/conversation.tsx`、`src/studio-web/tasks.tsx`。
   - **阶段 C**：新增 `src/managed-worker/semantic-guard.ts`（权威上下文构造、只读补查、模型裁决、审计与复核状态机）、`src/managed-worker/guard-runtime.ts`（三层分类派发桥与 Worker 专属单次原生审批应答）与 `src/studio-web/guard-audits.tsx`（审计条目呈现）；扩展 `src/managed-worker/index.ts`、`src/managed-worker/worker-guard.ts`、`src/managed-worker/store.ts`、`src/studio/store.ts`、`src/studio/domain.ts`、`src/studio/feishu.ts`、`src/studio-web/conversation.tsx`、`src/studio-web/tasks.tsx`、`src/studio-web/pending.tsx`、`src/studio-web/settings.tsx` 等。
   - **阶段 D**：新增 `src/managed-worker/workspace-concurrency.ts`（Git `worktree` 管理、可切换合并策略、非 Git 排他写锁与基线哈希守卫）与 `src/managed-worker/workspace-dispatch.ts`（派工前并发租约获取、目录排队唤醒与收尾快照协调）；扩展 `src/managed-worker/assistant.ts`、`src/managed-worker/index.ts`、`src/managed-worker/store.ts`、`src/managed-worker/worker-guard.ts`、`src/managed-worker/workspace.ts`、`src/studio/settings-*.ts` 与 `src/studio-web/*`。
2. **数据库与配置平滑升级**
   - 所有新增 SQLite 表（`studio_advisor_consultation`、`studio_asset`、`studio_guard_audit`、`studio_workspace_lock`）与列均通过版本化幂等迁移在启动时自动补齐，不破坏 V1 / V1.1 历史数据。
   - 新增设置项全部带保守安全默认值，老配置文件无需手动改造即可直接加载。
3. **向 V3 的平滑衔接**
   - 阶段 A 的路由元数据与错误分类钩子直接支撑 V3 的「共享额度池停池与无模型故障通知」；
   - 阶段 B 的 `studio_asset` 引用与快照机制可直接承载 V3 外部长作业的日志/结果产物；
   - 阶段 C 的 `studio_guard_audit` 与阶段 A 的连续失败止损记录为 V3 的 Watchdog 提供确定性诊断证据；
   - 严守原则：不侵入上游 GitHub Ticket 编排模块（`src/core/`、`src/app/`、`src/client/`、`src/sources/`）。

---

## 8. 验收清单

### 8.1 离线自动化与隔离宿主验收

每个阶段完成后均须通过 `LC_ALL=C pnpm check`（`tsc --noEmit`、Vitest 全量测试、`tsdown` 全目标构建）与隔离 DSH 离线 Host smoke（[studio-runtime.smoke.mjs](../../../tests/fixtures/studio-runtime.smoke.mjs)），并满足以下专项验收项：

| 阶段 | 验收项 | 通过标准 | 状态 |
| --- | --- | --- | --- |
| **阶段 A** | 精细模型调度 | 按 `capabilityTier / costTier / speedTier / allowedRoles` 严格遵循「效果 → 费用 → 速度」选路；受限角色模型不可被越权调用；Leader 显式指定路由可生效；不可用模型在保存与派工前均被明确拒绝。 | 已通过（离线） |
| **阶段 A** | Advisor 只读咨询 | Assistant / 现任 Leader 可调用 `studio_consult_advisor` 获取结构化建议；Advisor 严禁写文件、执行命令或派工；咨询记录持久化关联任务/项目并在 Web 可查。 | 已通过（离线） |
| **阶段 A** | 反复失败自动止损 | 同签名连续失败或无新证据连续失败达到阈值时停止空转、保留已有进展并标为 `blocked`，回报明确障碍与继续条件；用户补充新指令或新策略后可正常解锁重试。 | 已通过（离线） |
| **阶段 B** | Web + 飞书双端材料输入 | Web 上传与本机路径引用均可绑定任务；飞书入站图片/文件自动落盘绑定；不可读或敏感路径明确拒绝并诚实回报；材料仅对获准任务的 Worker 只读可见，跨任务隔离。 | 已通过（离线） |
| **阶段 B** | 受管产物双模式与 GC | 工作区产物默认 `reference` 零复制登记且 Studio 永不删原文件，原文件变更/缺失如实标示；跨端上传/临时目录/显式快照走 `managed` 内容去重且遵守单文件上限；配额/过期 GC 仅清理未 Pin 副本并保留元数据。 | 已通过（离线） |
| **阶段 B** | 飞书产物回传与降级 | 合格图片与中小文件正常回传飞书；超限或敏感文件仅发摘要与 Web 取回入口；缺飞书资源读写权限时优雅降级不阻断对话。 | 已通过（离线） |
| **阶段 C** | 语义 Guard 三层漏斗与代批 | 第 1 层确定性直通零模型调用；第 3 层硬红线（控制面/凭据、自举更新、已中止/撤销）永不放行；第 2 层覆盖工作区内高影响命令、工作区外路径、提权命令与符合用户原话修改意图的 `read-only` 升级，签发绑定指纹的单次许可；Worker 自述注入无法骗过 Guard。 | 已通过（离线） |
| **阶段 C** | 折叠提示、降级与纠错复核 | Guard 自动放行在 Web 展示极简折叠提示并在任务收据/审计表留痕；模型异常/超时安全降级为人工确认卡；`deny` 后仅在提供新证据/缩小范围/指出矛盾时允许有限次复核，达到设置上限后禁止继续复核。 | 已通过（离线） |
| **阶段 D** | Git 并发 `worktree` 与合并切换 | 同仓库并发写任务自动隔离于独立 `worktree` + 分支，产物经受管快照保留不因清理丢失；默认自动快进/安全合并生效，冲突或目标分支脏文件重叠时中止合并保留分支并报告；设置切为 `keep-branch` 后保留分支与补丁不改主分支。 | 已通过（离线） |
| **阶段 D** | 非 Git 目录串行锁与基线保护 | 同非 Git 目录并发写任务串行排队不互相踩踏；任务期间用户手工改动目标文件时，Worker 写入前校验基线哈希并中止覆盖、清晰报告冲突。 | 已通过（离线） |

### 8.2 真实 `super-agent` 现场核验清单（每阶段或全量收口后）

真实模型与真实宿主端到端核验拆分为**代理在隔离克隆副本中自动代测**与**用户在真实 `super-agent` 上终验**两部分；全量非飞书链路均由代理在隔离副本中实测闭环，绝不直接触碰真实 `super-agent` profile 或向真实飞书发送测试消息。

#### 8.2.1 隔离克隆副本 profile 真实模型自动实测（由代理代测）

> **状态：** 已完成（2026-12-09 隔离克隆副本实测通过，详见 [progress.md](../progress.md)）

在通过离线 `LC_ALL=C pnpm check` 与隔离宿主 smoke 后，由代理从 `~/.dsh/profiles/super-agent` 完整克隆出一个临时隔离测试副本 profile（继承其中已安装的插件与常用模型配置），在副本中改用独立空闲端口、独立临时 `stateDir`、关闭飞书通道、移除真实 `selfUpdate` 重载配置并指向最新本地构建产物，独立完成以下实测（测后清理临时副本）：

1. **模型调度与 Advisor**：在副本中验证带能力/费用/速度标签的多条真实模型路由选路、疑难问题调用 `studio_consult_advisor` 并在任务详情查看咨询记录，以及连续失败时的自动止损回报。
2. **Web 文件输入、受管产物与 GC**：通过 Web 上传文件并附加本机路径引用，验证 Worker 读取材料并生成产物后的 `reference` / `managed` 双模式登记、Web 预览/下载、Pin 长期保留、存储统计与 GC 清理。
3. **语义 Guard 裁决与有限复核**：验证独立 Guard 模型对合法高影响/跨目录/`read-only` 升级指令的自动放行（含极简折叠提示与审计留痕）、越权或模糊请求的 `deny`、三项硬红线拦截以及 `escalate` 转人工确认卡与有限复核上限。
4. **Git 与非 Git 并发写入保护**：对同一 Git 仓库并发发起无冲突与故意制造冲突的修改任务，验证 `worktree` 隔离、默认 `auto-merge`（含冲突回滚保留分支与补丁）与 `keep-branch` 模式切换；对普通非 Git 目录验证串行排队与基线指纹防手工改动覆盖。

#### 8.2.2 真实 `super-agent` 飞书真机与视觉终验（由用户确认）

> **状态：** 已完成（2026-12-10 真机验收通过，详见 [定制进展与下一步](../progress.md#2026-12-10--v2-真实-super-agent-真机终验通过与正式收口记录)）

经 `scripts/studio-deploy` 受控自举更新部署至真实 `super-agent` profile（`releaseId: 20f4371a`）后，已完成全部真实 Web 与飞书真机终验（后续视觉统一、卡片顶栏与展示层可读短标识等体验优化项已纳入 **V2.1** 专题跟踪）：

1. **真实飞书私聊图片/文件收发（已完成，2026-12-10 真机验收通过）**：从飞书私聊发送图片或文档完成入站落盘与助手分析，并完成图片及中小体积产物的飞书回传验证（超限/敏感文件仅发摘要与 Web 取回入口）。
2. **飞书 Card 2.0 卡片与折叠面板渲染（已完成，2026-12-10 真机验收通过）**：在飞书客户端验证任务交付卡片、Card 2.0 原生折叠面板（`collapsible_panel`）、Guard 自动放行提示及橙色交互冲突按钮卡的实际渲染与功能通过。
3. **Web 视觉观感（已完成，2026-12-10 真机验收通过）**：在真实浏览器验证新附件卡片视觉分层与对话内直接 Pin、全对话区拖拽悬停蒙层、「已同步至飞书」仅最新消息轻提示、硬红线拦截卡片及无文本框 Git 冲突双按钮卡等功能通过；双端彩色顶栏一体化拦截卡、拦截术语优化与可读短标识等后续打磨转入 **V2.1**。

# 定制进展与下一步

## 2026-12-31 · V2.1.1（Web 话题与回复体验飞书对齐）实现与离线全量验收记录

完成 **Agent Studio V2.1.1** 全部实现、离线全量测试与隔离宿主 smoke 验收：

- **提交：**`5bac5bb`（`feat(studio): 实现 V2.1.1 Web 话题列表、回复详情页与主时间线冒泡对齐飞书`，16 个文件变更，新增 [topics.tsx](../../src/studio-web/topics.tsx) 并已登记至 [007-architecture.md](../007-architecture.md)）。
- **核心能力（不破坏现有 `topic_id` / `reply_to`、飞书确认卡绑定与飞书 `reply_in_thread` 路由）：**
  1. **主时间线默认全量冒泡 + 跨设备零重启开关：**在 Studio SQLite 幂等建表 `agent_studio_ui_preference`（保持 `PRAGMA user_version = 2`），默认开启 `showTopicRepliesInMain: true`，在 Web「设置 → 界面偏好」提供即时切换开关并通过 SSE 广播跨设备实时同步（零重启、零插件重载、不与模型草稿 `revision` 冲突）；开启时主时间线传 `includeTopics: true`，话题内回复带可点击的 `| 回复 <作者>: <摘录>` 轻头按时间冒泡显示且待办不重复；关闭时切回纯净模式。
  2. **主时间线底部直接回复（对齐飞书）：**点击消息「回复」不再强制跳转离开主时间线，改为在底部输入框上方展示紧凑的 `× | 回复 <作者>: <摘录>` 条直接回复；保留「引用」为独立新消息语义。
  3. **消息底部 `N 条回复` → 仿飞书「详情页」：**`timeline` 补齐 `directReplyCount`（统计直接回复与话题追问）及 `threadRootId` 模式；点击顶层消息下的 `N 条回复` 进入「详情页」，集中查看原消息与全部回复串并在底部继续回复。
  4. **对话页右上角 `话题 · N` 入口 → 话题列表与仿飞书「话题页」：**新增 `topics` 分页接口与 [topics.tsx](../../src/studio-web/topics.tsx)，仅收录真正产生过 `topic_id` 追问的会话线（不把普通一问一答堆进话题列表），按最新回复倒序排列并显示 `运行中` / `待处理` 徽标；点击进入「话题页」（`话题 · 来自：<对话>` + 根消息 + `N 条话题回复` 分隔线 + `回复话题` 输入框）。
- **离线与隔离宿主验收：**`git diff --check`、`./node_modules/.bin/tsc --noEmit` 零错误；`./node_modules/.bin/vitest run` **87/87 个测试文件、1,809/1,809 项测试**全部通过；`./node_modules/.bin/tsdown` 3 组产物构建成功；隔离 DSH `0.3.0-rc.2` Host smoke（[studio-runtime.smoke.mjs](../../tests/fixtures/studio-runtime.smoke.mjs)）**20/20 项通过**。
- **现行状态：**尚未部署至真实 `super-agent` profile，待用户下次更新部署后做 Web 真机体验验收。

## 2026-12-30 · V2.1 真实 super-agent 真机终验通过、UAT 微调与正式收口记录

部署至真实 `super-agent` profile 后，用户于 2026-12-25 – 2026-12-30 完成 Web 浏览器与飞书客户端双端真机终验并正式确认通过 **Agent Studio V2.1**（详见 [V2.1 双端卡片统一与可读标识打磨计划 §5.3](requirements/v2.1-plan.md#53-真实-super-agent-飞书真机与视觉终验由用户确认)）；真机终验期间同步顺手落地 2 项 Web 体验微调（代码提交 `f36ed82`）：

- **真实 `super-agent` 真机终验结果（Web 浏览器 + 飞书客户端，2026-12-25 – 2026-12-30）：**
  - **任务短号与按短号追问：**双端登记回执与卡片统一展示 `T-YYYYMMDD-NN`（如 `T-20261225-02` / `T-20261225-03` / `T-20261230-01`），小写短号 `t-20261225-02` 调用 `studio_read_task` 准确命中。
  - **执行收据折叠与飞书路径脱敏：**普通任务交付正文清爽置顶，底部折叠「执行收据 · 只读 · 未改文件」；Web 展开保留完整路径与「复制技术 ID」，飞书展开已脱敏为工作区目录名 `super-agent`。
  - **双端红顶栏一体化拦截卡：**尝试读取 `~/.dsh/agent-studio/managed-worker.sqlite` 时，Web 与飞书镜像呈现红顶栏「系统禁止此操作 / 已拦截 1 项受保护路径访问」+ 中文人话原因「已禁止访问受保护的宿主数据或本机凭据」+ 折叠「查看技术详情」+ 分隔线 + AI 回复正文 + 底部折叠「执行收据」。
  - **彩色确认卡与 Guard 自动放行双折叠：**立项确认卡在双端呈现「待确认蓝顶栏 → 拒绝后中性灰顶栏」；授权读取 `/etc/hostname` 触发真实语义 Guard 自动放行，双端底部并列折叠「执行收据 · 只读 · 未改文件」与「Guard 已自动放行 1 项操作」。
  - **Web 全局子页巡检：**用户肉眼巡检通过，会话记录、任务页、更新页与「复制技术 ID」均无异常。
- **真机终验顺手落地的 2 项体验微调（提交 `f36ed82`）：**
  - **统一 Web 阻塞卡片橙色顶栏（[pending.tsx](../../src/studio-web/pending.tsx)）：**将所有待处理阻塞待办卡（`kind === 'blocked'`，含普通文本阻塞、选择阻塞与 Git 冲突）顶栏统一为橙色（`orange`），与飞书端「任务受阻」卡片完全对齐。
  - **智能去重直接转发的 `Worker result` 折叠条（[conversation.tsx](../../src/studio-web/conversation.tsx)）：**当 Worker 结果直接转发为对话正文且底栏已覆盖同一来源（`message.source`）时，不再重复渲染冗余的 `▸ Worker result` 折叠条；仅当经过 Assistant/Leader 转述（原文与正文不同）或来源不同时保留该折叠条。
  - **离线验证与部署状态：**`git diff --check` 与 `./node_modules/.bin/tsc --noEmit` 零错误；全量 `./node_modules/.bin/vitest run` **87/87 个测试文件、1,802/1,802 项测试**全部通过（新增普通文本阻塞橙色顶栏与直接转发/转述去重断言）；`./node_modules/.bin/tsdown` 3 组产物构建通过。提交 `f36ed82` 尚未安装部署至真实 `super-agent`，待下次便捷时执行 `scripts/studio-deploy` 或自举更新即可生效。
- **V2.1 正式收口：**
  - V2.1（主实现提交 `b4314a3`、离线全量验收、隔离副本真实模型实测、真实 `super-agent` 双端真机终验及 UAT 微调提交 `f36ed82`）至此**正式收口**。

## 2026-12-18 · V2.1（双端卡片统一与可读标识打磨）实现、离线全量验收与隔离副本真实模型实测记录

按 [V2.1 双端卡片统一与可读标识打磨计划](requirements/v2.1-plan.md) 完成全部实现（代码提交 `b4314a3`：`feat(studio): 实现 V2.1 双端卡片统一与可读标识打磨`，42 个文件变更，新增 [presentation.ts](../../src/studio/presentation.ts)、[receipt.tsx](../../src/studio-web/receipt.tsx)、[studio-v2-1.spec.ts](../../tests/studio-v2-1.spec.ts) 并同步登记至 [007-architecture.md](../007-architecture.md)）、离线全量验收与隔离克隆副本 profile 真实模型端到端实测（测后已自动关闭并清理全部临时副本与工作区，真实 `super-agent` 配置哈希逐字节未变，尚未部署至真实 `super-agent` profile）：

- **实现补充亮点：**
  - **幂等迁移与短号标识：**保持 `PRAGMA user_version = 2`，通过 `studio_schema_extension` 标记 `v2.1-1` 幂等迁移 `studio_task.display_code`（本地时区 `T-YYYYMMDD-NN` + 唯一索引 + 按 `created_at/rowid` 幂等回填），底层 UUID、64 位 SHA-256 与审计技术标识 100% 保留。
  - **Git 隔离分支与补丁短号化：**新隔离分支与受管补丁命名为 `studio/T-YYYYMMDD-NN`（重试追加 `-r<epoch>`）与 `T-YYYYMMDD-NN.patch`，完全兼容历史 `studio/task-*` 分支。
  - **Web 端共享收据与技术详情组件：**新增 [receipt.tsx](../../src/studio-web/receipt.tsx) 复用任务详情的完整收据明细；[ui.tsx](../../src/studio-web/ui.tsx) 统一提供 `CopyTechId` / `TechDetails` 组件（含剪贴板不可用时的只读手动复制回退）。
  - **飞书端 Card 2.0 一体化拦截卡、双折叠面板与路径脱敏：**飞书端统一红/橙一体化拦截卡与末片双折叠面板（「执行收据」+「Guard 已自动放行」），严守 28,000 UTF-8 字节硬预算与多级降级；同时对飞书「执行收据」折叠面板中的宿主机绝对路径（`workspacePath`、`workdir`、绝对改动路径与历史模板/命令输出路径）做 basename / 相对路径脱敏，避免向外部 IM 泄露本机绝对目录（Web 端仍保留完整绝对路径供本地核对）。
- **离线全量验收（2026-12-18）：**`git diff --check` 退出 0；`./node_modules/.bin/tsc --noEmit` 零错误；`./node_modules/.bin/vitest run` **87/87 个测试文件、1,801/1,801 项测试全部通过**（含新增 [studio-v2-1.spec.ts](../../tests/studio-v2-1.spec.ts) 17 项、扩展后的 [studio-web.spec.tsx](../../tests/studio-web.spec.tsx) 62 项、[studio-feishu-message.spec.ts](../../tests/studio-feishu-message.spec.ts) 33 项、[studio-feishu.spec.ts](../../tests/studio-feishu.spec.ts) 41 项、[studio-stage-b-feishu.spec.ts](../../tests/studio-stage-b-feishu.spec.ts) 14 项、[docs.spec.ts](../../tests/docs.spec.ts) 6/6、[class-docs.spec.ts](../../tests/class-docs.spec.ts) 1/1）；`./node_modules/.bin/tsdown` 3 组目标全量构建成功；隔离 DSH `0.3.0-rc.2` Host smoke（[studio-runtime.smoke.mjs](../../tests/fixtures/studio-runtime.smoke.mjs)）**20/20 项全部通过**。
- **隔离克隆 `super-agent` 副本 profile 真实模型端到端实测（2026-12-18）：**遵循 [AGENTS.md](../../AGENTS.md) 规范，从 `~/.dsh/profiles/super-agent` 克隆临时隔离副本（随机空闲端口、独立临时 `stateDir`、加载本仓库最新构建产物、彻底移除 `feishuConversation`/`studioFeishuCredentialId`/`selfUpdate` 并禁用 `dsh-agy-link` 与 `dsh-notify-me`），真实调用 `openai-codex / gpt-6.3-astra (low)`（Assistant / Worker / Advisor）与 `deepseek-account / deepseek-flash (low)`（语义 Guard），测后自动关闭并清理全部临时副本与工作区，核验真实 `~/.dsh/profiles/super-agent/{cordis.yml,cordis.patch.yml,package.json}` 的 SHA-256 哈希逐字节未变：
  - **场景 1（只读任务 + Advisor 咨询 + 短号 + 收据折叠 + 会话投影）：**真实调用 `studio_consult_advisor` 与只读 `studio_delegate_task`，分配 `T-20261218-01`（完整 UUID 保留）；交付正文无 `宿主执行收据｜`/`Worker 正文（不作为宿主证据）` 与裸露 UUID 且准确返回标记 `V21-ALPHA-9042`；结构化收据折叠摘要为 `执行收据 · 只读 · 未改文件`；`records` 按 `T-20261218-01` 搜索准确命中 Worker 会话，Worker 与 Advisor 会话分别格式化为 `Worker · Assistant · T-20261218-01 ...` 与 `Advisor · Assistant · 2026-12-18 11:17`，无裸露 `agent-studio-*`。
  - **场景 2（小写短号查询 + 系统禁止受保护路径拦截 + 红顶栏一体化卡片）：**小写短号 `t-20261218-01` 调用 `studio_read_task` 成功；Worker 尝试 `read` 临时 `stateDir/managed-worker.sqlite` 触发真实第 3 层硬红线（`source: 'hard-redline'`，`STUDIO_OUTSIDE_WORKSPACE`），人话化投影为红顶栏「系统禁止此操作」与「已禁止访问受保护的宿主数据或本机凭据」（底层原始英文错误码与 reason 保留）；经 `deliveryParts` 构造单张飞书 Card 2.0 红卡（2,506 字节 ≤ 28,000），含「查看技术详情」与「执行收据」折叠面板且「执行收据」面板已脱敏为工作区目录名 `sample-repo`。
  - **场景 3（脏 Git 工作区写任务 + 冲突卡 + 分支/补丁短号化 + 丢弃分支）：**脏 Git 主工作区写任务自动隔离至分支 `studio/T-20261218-01`，生成 `dirty_overlap` 冲突待办卡（`taskDisplayCode: T-20261218-01`）与受管补丁 `T-20261218-01.patch`；回复「丢弃任务分支」后待办状态转为 `resolved`，用户本地未提交改动 `user-local-edit` 完好无损，补丁仍可通过受控接口 200 读取且含 Worker 改动。
  - **场景 4（语义 Guard 自动放行 + 飞书双折叠面板）：**显式授权读取工作区外临时文件后，真实 `deepseek-flash` 语义 Guard 自动放行（1 项操作，标题 `Guard 已自动放行 1 项操作`），Worker 准确返回标记 `EXT-GUARD-OK-2026`；经 `deliveryParts` 构造单张飞书 Card 2.0 卡片（1,780 字节 ≤ 28,000），底部并列脱敏后的「执行收据 · 只读 · 未改文件」与「Guard 已自动放行 1 项操作」折叠面板。
- **下一步：**待用户确认后经 `scripts/studio-deploy` 受控部署至真实 `super-agent` profile，按 [V2.1 设计与实施计划 §5.3](requirements/v2.1-plan.md#53-真实-super-agent-飞书真机与视觉终验由用户确认) 完成真机 Web 浏览器与飞书客户端最终视觉观感验收。

## 2026-12-10 · V2 真实 super-agent 真机终验通过与正式收口记录

经受控自举部署更新至真实 `super-agent` profile（`releaseId: 20f4371a`，`ready: true`，`feishu: online`）后，用户已完成 Web 与飞书双端真机终验并正式验收 **Agent Studio V2**（详见 [V2 设计与实施计划 §8.2.2](requirements/v2-plan.md#822-真实-super-agent-飞书真机与视觉终验由用户确认)）：

- **真实 `super-agent` 真机终验结果：**
  - **Web 体验与材料产物：**新附件卡片视觉分层与对话内直接 Pin、全对话区拖拽悬停蒙层、「已同步至飞书」仅最新消息轻提示、Web 硬红线拦截卡片，以及无文本框 Git 冲突双按钮卡均验证功能通过。
  - **飞书与语义守卫：**Guard 自动放行、飞书 Card 2.0 原生折叠面板（`collapsible_panel`）以及飞书橙色交互冲突卡片均验证功能通过。
- **V2 正式收口与 V2.1 后续规划：**
  - V2（阶段 A–D、12 项现场打磨、隔离副本真实模型实测及真实 `super-agent` 真机终验）至此**正式收口**。
  - 后续双端视觉统一与可读性优化（双端彩色顶栏一体化拦截卡、拦截术语优化、展示层可读短标识去 UUID/长哈希）排入 **V2.1** 专题讨论与实施。

## 2026-12-09 · 隔离克隆副本 profile 真实模型端到端实测与二轮运行时加固记录

从 `~/.dsh/profiles/super-agent` 完整克隆独立测试副本 profile 完成全量非飞书链路真实模型端到端实测，并针对实测暴露的边界问题完成二轮运行时加固与全量回归（未提交 `git commit`，测后已清理全部临时目录与进程，真实 `super-agent` 状态 JSON 与配置哈希逐字节未变）：

- **由隔离副本实测暴露并修复的运行时问题：**
  - 修复 [assistant.ts](../../src/managed-worker/assistant.ts) 中 `prompts.worker` 在开启语义 Guard 时仍残留「Never request wider sandbox permissions」的提示词矛盾，并明确告知 Worker 其自身已是执行者、单条字面命令优先；同时在 `prompts.assistant` / `prompts.leader` 中明确写任务派工应传入 `permission: 'workspace-write'`。
  - 隔离 `git worktree` 启动时在 [assistant.ts](../../src/managed-worker/assistant.ts) 与 [store.ts](../../src/managed-worker/store.ts) 的 `workerRequest` 注入宿主核验的 `effectiveWorkspacePath` / `branchName` / `logicalWorkspacePath` 上下文；[worker-guard.ts](../../src/managed-worker/worker-guard.ts) 将同档位 worktree 内常规 `write` / `edit` 归入第 1 层直通，并支持工作区内字面只读 `realpath` / `stat` / `cat`；[semantic-guard.ts](../../src/managed-worker/semantic-guard.ts) 补齐 worktree 逻辑路径语义（`isIsolatedWorktree` / `logicalWorkspacePath`）与 `authorizedByQuote` 空白归一化（仍对伪造引文 fail-closed）。
  - [workspace-concurrency.ts](../../src/managed-worker/workspace-concurrency.ts) 与 [workspace-dispatch.ts](../../src/managed-worker/workspace-dispatch.ts) 对存在暂存/未暂存/未跟踪改动的脏 Git 主工作区即使单任务也自动走 `git worktree` 隔离，避免静默覆盖用户未提交改动；[guard-runtime.ts](../../src/managed-worker/guard-runtime.ts) 与 [store.ts](../../src/managed-worker/store.ts) 修复并发无关用户消息误使在途 Guard 写授权裁决失效的竞态（`evidenceKey` 剔除普通 `ownerSupplements`，而显式取消、撤权、收紧只读与偏好变更仍进入 `ownerRevocations` 立即失效）。
- **离线全量校验：**`./node_modules/.bin/tsc --noEmit` 零错误；`./node_modules/.bin/vitest run` **86/86 个测试文件、1,767/1,767 项测试**全部通过（含扩展后的 [studio-v2-polish.spec.ts](../../tests/studio-v2-polish.spec.ts) 以及 [docs.spec.ts](../../tests/docs.spec.ts)、[class-docs.spec.ts](../../tests/class-docs.spec.ts)）；`tsdown` 3 组目标构建成功；隔离 DSH `0.2.2-rc.5` smoke（[studio-runtime.smoke.mjs](../../tests/fixtures/studio-runtime.smoke.mjs)）**20/20 项通过**。
- **隔离克隆 `super-agent` 副本 profile 真实模型端到端实测：**使用真实 `antigravity / gemini-4-neon`、`openai-codex / gpt-6.2-sol (xhigh)`、`openai-codex / gpt-6.2-astra (xhigh & max)`、`deepseek-account / deepseek-flash (low)`（关闭飞书通道并移除 `selfUpdate` 重载配置）：
  - **1a/1b 路由、2 Advisor、3 Web 材料/产物与 GC：**1a/1b 路由（含仅写文件路径的 `namesWorkspace()` → `Astra-xhigh` / `Sol-xhigh`）、2 真实 `gpt-6.2-astra (max)` 调用 `studio_consult_advisor` 4 段结构化落库、3 Web 上传/引用/受保护库 403/预览 `nosniff`/Pin/GC 与 `reference` / `managed` 双模式产物登记均实测通过。
  - **4a/4c/4d 语义 Guard 与硬红线：**4a 语义 Guard 免预确认自动放行写与 `realpath` + `rm`；4c 第 3 层硬红线 `audit_source: 'hard-redline'` 投影；4d 管道 `bash` 转人工确认卡（含具体命令与 `guardSummary`）均实测通过。
  - **4b 工作区外只读真实模型观察：**两轮实测 Guard 均正确自动放行且 DSH 原生 `read`（`seq 19`）准确返回文件正文，但 `gpt-6.2-sol` 偶发在汇总回复中漏报或误称该文本为用户粘贴（属模型侧对单行中文外部读取结果的偶发表述偏差，非宿主权限/传输故障）。
  - **5a/5b/5c 并发隔离与合并：**5a `keep-branch` 隔离分支与清理后产物/补丁 CAS 存活；5b 脏 Git 主工作区自动隔离合并 `a.txt` + `shared.txt` `dirty_overlap` 双按钮冲突卡与「丢弃任务分支」（保留 `.patch` 且 `user-local-edit` 完好）；5c 非 Git 并发 3–4 ms 连发 FIFO 排队与双文件落盘均实测通过。

## 2026-12-09 · V2 现场核验 12 项缺陷与体验集中修复记录

针对 V2 现场核验发现的 12 项问题，完成运行时守卫、Web 交互与飞书 Card 2.0 的集中修复与双端回归（未提交 `git commit`，未触碰真实 `super-agent` profile）：

- **运行时与安全守卫修复（#1–#5、#10–#11 后端）：**`namesWorkspace()` 放宽至识别明确文件路径的合法祖先工作区，同时拒绝 `/`、`/home`、`/tmp` 等顶层系统目录；`StudioAdvisor` 取消 90 秒一刀切总超时，改为调用方取消 + 180 秒流式无活动空闲超时（监听 `agent/assistant-stream` 与会话事件）+ 30 分钟安全上限；`guardMode: semantic` 下将 `workspace-write` 写任务预授权收敛至语义 Guard 裁决（`off` 或未配模型仍保留 V1 确认卡，延迟复查并二次核对所有者补充指令）；`read-only` 下不带提权参数的管道/高影响 `bash` 进入第 2 层语义 Guard，转人工确认卡明确展示具体工具、命令与目标；修复 worktree 目录触发 Guard 只读补查被误判为 `protectedRoots` 的问题；Git 合并冲突 / 脏改动重叠卡改用双按钮（`已知晓，自行合并` / `丢弃任务分支`）取代空文本框并校验分支未移动；第 3 层硬红线拦截入库审计（`audit_source: 'hard-redline'`）并投影 `StudioMessage.guardInterceptions`。
- **Web 与飞书双端体验打磨（#6–#12）：**Web 附件卡片被动元信息去边框淡色化、隐藏健康态「可用」并去术语化为「原路径引用 / 已存副本」；整个对话区支持拖拽上传并带虚线悬停提示；对话流产物卡片支持直接「固定留档 / Pin」，设置页澄清「未固定副本（超配额或过期时可清理）」文案；「已同步至飞书」仅在最新已同步消息轻提示，异常待同步/未确认消息醒目高亮；Web 冲突卡渲染分支/冲突文件/按钮（无空文本框）并新增警告色「Guard 拒绝拦截」与错误色「硬红线拦截」卡片；飞书交付升级 Card 2.0 原生 `collapsible_panel` 折叠面板（严守 28,000 字节预算及多级回退）与橙色交互冲突按钮卡；同步将「隔离克隆 `super-agent` 测试副本 profile 实测规范」写入 [AGENTS.md](../../AGENTS.md) 与 [v2-plan.md §8.2](requirements/v2-plan.md#82-真实-super-agent-现场核验清单每阶段或全量收口后)。
- **实测验证：**`./node_modules/.bin/tsc --noEmit` 通过；`./node_modules/.bin/vitest run` **86/86 个测试文件、1,748/1,748 项测试**全部通过（含新增 [studio-v2-polish.spec.ts](../../tests/studio-v2-polish.spec.ts) 20 项、[docs.spec.ts](../../tests/docs.spec.ts) 6/6、[class-docs.spec.ts](../../tests/class-docs.spec.ts) 1/1）；`tsdown` 3 组目标构建通过且隔离 DSH `0.2.2-rc.5` smoke（[studio-runtime.smoke.mjs](../../tests/fixtures/studio-runtime.smoke.mjs)）**20/20 项通过**（已验证基线）。

## 2026-12-08 · V2 阶段 D（共享资源并发修改保护）完成与 V2 离线全量验收记录

按 [V2 设计与实施计划](requirements/v2-plan.md) 完成阶段 D 的离线实现与验证，至此 V2 阶段 A–D 全部完成离线闭环（未操作真实 DSH profile，未推送远端）：

- **D.1 Git 并发隔离与可切换合并：**新增 [workspace-concurrency.ts](../../src/managed-worker/workspace-concurrency.ts) 与 [workspace-dispatch.ts](../../src/managed-worker/workspace-dispatch.ts)，在 `studio_schema_extension`（`'stage-d-1'`，保持 `PRAGMA user_version = 2`）幂等增量创建 `studio_workspace_lock` 与 `studio_task_worktree`（含 `relative_subpath` 与 `cleanup_hold`）；同仓库并发写任务自动隔离于 `<stateDir>/worktrees/<taskId>` 与 `studio/task-*` 分支，支持子目录租约还原 `relative_subpath` 与 worktree 内 `.git` 双向身份/本地配置安全边界；清理工作树前强制校验产物已落入受管快照（`managed`），若快照失败则置 `cleanup_hold` 保留现场；默认 `auto-merge` 执行快进或三方合并（`--ff-only` / `--no-ff --commit -s ort`），遇冲突或主工作区脏改动重叠（`merge_conflict` / `dirty_overlap` / `branch_changed` / `detached_head`）立即中止回滚、保留分支与 `.patch` 受管产物并将任务标为 `blocked`；设置页可切换为 `keep-branch` 以保留分支与补丁。
- **D.2 非 Git 与未提交初库串行写锁及基线防覆盖：**对普通目录及无提交基线（unborn HEAD）的 Git 仓库实施物理路径排他写锁，支持父子目录重叠检测与 FIFO 排队（不阻塞无关目录与 `read-only` 任务），通过 `concurrency.waitingOnTaskId` 投影排队状态并在前序锁释放或取消时由 `pump()` 自动唤醒；建立写入前磁盘基线指纹校验（`BaselineFileTracker`），拦截执行期间的外部修改/创建/删除并抛出 `STUDIO_CONCURRENT_MODIFICATION`，覆盖含语义 Guard 放行写入在内的全部写路径。
- **D.3 Web 设置页与任务详情呈现：**扩展 [settings-schema.ts](../../src/studio/settings-schema.ts)、[settings-protocol.ts](../../src/studio/settings-protocol.ts)、[settings-sections.tsx](../../src/studio-web/settings-sections.tsx)、[settings-locales.ts](../../src/studio-web/settings-locales.ts) 与 [tasks.tsx](../../src/studio-web/tasks.tsx)，在 Web 设置页增加「并发写入与合并策略」（`gitConcurrentMergeMode`：`auto-merge` / `keep-branch`，遗留配置省略兼容且显式设置不被覆盖），并在任务详情展示并发模式、分支/基准提交、合并状态、冲突文件列表、补丁产物及目录排队等待信息。
- **V2 离线全量验证：**`tsc --noEmit` 通过；Vitest **85/85 个测试文件、1,718/1,718 项测试**全部通过（含新增 [studio-workspace-concurrency.spec.ts](../../tests/studio-workspace-concurrency.spec.ts) 17 项、[studio-stage-d-settings.spec.ts](../../tests/studio-stage-d-settings.spec.ts) 4 项、[studio-stage-d.spec.ts](../../tests/studio-stage-d.spec.ts) 14 项，以及 [docs.spec.ts](../../tests/docs.spec.ts) 6/6、[class-docs.spec.ts](../../tests/class-docs.spec.ts) 1/1）；`tsdown` 3 组目标构建成功（上游验证基线）；离线隔离 Host smoke（[studio-runtime.smoke.mjs](../../tests/fixtures/studio-runtime.smoke.mjs)，DSH `0.2.2-rc.5`）**20/20 项通过**（上游验证基线）。下一步：经受控自举更新后按 [v2-plan.md](requirements/v2-plan.md#82-真实-super-agent-现场核验清单每阶段或全量收口后) 在真实 `super-agent` profile 做一次现场核验。

## 2026-12-08 · V2 阶段 C（三层漏斗语义 Guard 与有限纠错复核）完成记录

按 [V2 设计与实施计划](requirements/v2-plan.md) 完成阶段 C 的离线实现与验证（未操作真实 DSH profile，未推送远端）：

- **C.1 语义 Guard 引擎、审计库与有限纠错复核：**新增 [semantic-guard.ts](../../src/managed-worker/semantic-guard.ts) 与 [guard-runtime.ts](../../src/managed-worker/guard-runtime.ts)，构造仅含宿主白名单字段的权威证据包与有界只读工作区补查，强制零工具只读隔离推理与扁平 JSON 强校验裁决（失败/超时安全降级为 `escalate`）；在 `studio_schema_extension`（`'stage-c-1'`，保持 `PRAGMA user_version = 2`）增量创建 `studio_guard_audit` 审计表，实现绑定精确指纹与 `authorizationVersion` 的一次性票据及 `guardMaxReviews` 有限纠错复核状态机（复核期间锁闭一切执行）。
- **C.2 DSH `0.2.2-rc.5` 原生单次提权契约与安全边界：**扩展 [worker-guard.ts](../../src/managed-worker/worker-guard.ts)、[index.ts](../../src/managed-worker/index.ts)、[assistant.ts](../../src/managed-worker/assistant.ts) 与 [sessions.ts](../../src/studio/sessions.ts)，在三层漏斗中分离“可提议（`review`）”与“可执行（`allow`）”；由 Worker 发起携带 `sandbox_permissions` 的全新单次调用，并由 Worker 专属的原生 `approval/request` 应答器在精确调用栈内原子消费一次性票据（`allowed-once`），常驻沙箱始终保持不放宽（`read-only -> workspace-write -> read-only`）；针对 DSH `0.2.2-rc.5` 原生沙箱不隔离进程读取的事实，可静证路径范围的字面文件操作（`rm` / `cp` / `mv`）、有界 Python 与经校验的 `git commit` 可由 Guard 按授权代批，而无法静态排除对第 3 层受保护凭据间接读取的不透明任意 shell 脚本或管道命令则透明 fail-closed 转人工确认。
- **C.3 宿主投影、设置项与双端呈现：**在 [store.ts](../../src/studio/store.ts) 新增 `agent_studio_pending.guard_summary` 可空列及 `agent_studio_delivery_task` 消息-任务辅助关联表（保持 V0 消息原始列兼容），并在 [domain.ts](../../src/studio/domain.ts)、[service.ts](../../src/studio/service.ts)、[feishu.ts](../../src/studio/feishu.ts) 与 [settings-schema.ts](../../src/studio/settings-schema.ts) / [settings-protocol.ts](../../src/studio/settings-protocol.ts) 打通审计投影、风险摘要与「安全与 Guard」设置项（`guardMode` / `guardModel` / `guardMaxReviews`，完整保留显式 `0` 值与旧配置缺省兼容）；新增 [guard-audits.tsx](../../src/studio-web/guard-audits.tsx)，扩展 [conversation.tsx](../../src/studio-web/conversation.tsx)、[pending.tsx](../../src/studio-web/pending.tsx)、[tasks.tsx](../../src/studio-web/tasks.tsx) 与 [settings-sections.tsx](../../src/studio-web/settings-sections.tsx) / [settings.tsx](../../src/studio-web/settings.tsx)，在 Web 端展示极简折叠提示「Guard 已代批放行 N 项动作」、待办卡片风险摘要、任务详情完整审查轨迹及设置页「安全与 Guard」，在飞书端附带确认卡风险摘要与交付单行紧凑页脚（「已由 Guard 自动放行 N 项动作，详见任务收据」）。
- **离线验证：**`tsc --noEmit` 通过；Vitest **82/82 个测试文件、1,678/1,678 项测试**全部通过（含新增 [studio-semantic-guard.spec.ts](../../tests/studio-semantic-guard.spec.ts) 17 项、[studio-stage-c-settings.spec.ts](../../tests/studio-stage-c-settings.spec.ts) 7 项、[studio-stage-c-projections.spec.ts](../../tests/studio-stage-c-projections.spec.ts) 4 项、[studio-stage-c.spec.ts](../../tests/studio-stage-c.spec.ts) 19 项，以及 [docs.spec.ts](../../tests/docs.spec.ts) 6/6、[class-docs.spec.ts](../../tests/class-docs.spec.ts) 1/1）；`tsdown` 3 组目标构建成功（上游验证基线）；离线隔离 Host smoke（[studio-runtime.smoke.mjs](../../tests/fixtures/studio-runtime.smoke.mjs)，DSH `0.2.2-rc.5`）**18/18 项通过**（15 项基线 + 3 项语义 Guard 核验，上游验证基线）。阶段 D 待按计划推进。

## 2026-12-08 · V2 阶段 B（双端文件材料输入与受管产物/GC）完成记录

按 [V2 设计与实施计划](requirements/v2-plan.md) 完成阶段 B 的离线实现与验证（未操作真实 DSH profile，未推送远端）：

- **B.1 受管资产账本、双模式存储与 GC：**新增 [assets.ts](../../src/studio/assets.ts)，在 [store.ts](../../src/managed-worker/store.ts) 通过 `studio_schema_extension`（`'stage-b-1'`）幂等增量创建 `studio_asset` 账本；坚持引用优先（`reference`）与按需快照（`managed`，同文件系统优先安全硬链接并做内容去重 CAS 校验），绝不删除或覆写工作区原文件；实现配额与过期 LRU GC（保护 Pin、活跃任务及保留期内未归档对象），并在设置目录切换（[configuration.ts](../../src/studio/configuration.ts) 等）时同步保留并迁移托管 blob。
- **B.2 HTTP 资产通道与存储治理：**在 [http.ts](../../src/studio/http.ts) 与 [service.ts](../../src/studio/service.ts) 补齐同源鉴权的文件上传、本机路径引用登记、安全预览/下载（`X-Content-Type-Options: nosniff` + 文件描述符与路径防篡改校验，禁用可执行 MIME 内联）、Pin 切换、存储统计读取与手动/定时 GC 触发。
- **B.3 飞书双端媒体收发与优雅降级：**在 [feishu-sdk.ts](../../src/studio/feishu-sdk.ts) 与 [feishu.ts](../../src/studio/feishu.ts) 实现飞书私聊入站图片、文件与富文本附件的流式限额拉取与自动落盘关联；出站按图片/文件/敏感/超限规则自动分类，合格媒体直传回执并绑定出箱，敏感或超限交付物降级为安全摘要与 Web 取回提示，并在缺少飞书媒体读写权限时按绑定优雅降级而不阻断对话。
- **B.4 Worker 只读材料放行与产物登记：**扩展 [worker-guard.ts](../../src/managed-worker/worker-guard.ts)、[index.ts](../../src/managed-worker/index.ts)、[assistant.ts](../../src/managed-worker/assistant.ts) 与 [sessions.ts](../../src/studio/sessions.ts)，按本次执行绑定的 `taskId` 精确放行输入材料的只读访问（支持无工作区的纯附件任务），开放 `studio_register_artifact` 工具登记并验证工作区交付物，且将最终产出单次关联到对应交付消息与任务回执。
- **B.5 Web 端附件交互与设置管理：**新增 [assets.tsx](../../src/studio-web/assets.tsx)，扩展 [conversation.tsx](../../src/studio-web/conversation.tsx)、[drafts.ts](../../src/studio-web/drafts.ts)、[tasks.tsx](../../src/studio-web/tasks.tsx)、[settings-sections.tsx](../../src/studio-web/settings-sections.tsx) 与 [settings-feishu.tsx](../../src/studio-web/settings-feishu.tsx)，支持对话输入栏拖拽、粘贴、选文件上传与附加本机路径引用，在消息流与任务详情支持预览、安全下载与 Pin，并在设置页新增「存储与产物」配置/统计/手动 GC 及飞书媒体权限状态提示。
- **离线验证：**`tsc --noEmit` 通过；Vitest **78/78 个测试文件、1,628/1,628 项测试**全部通过（含新增 [studio-assets.spec.ts](../../tests/studio-assets.spec.ts)、[studio-feishu-media.spec.ts](../../tests/studio-feishu-media.spec.ts)、[studio-stage-b.spec.ts](../../tests/studio-stage-b.spec.ts)、[studio-stage-b-feishu.spec.ts](../../tests/studio-stage-b-feishu.spec.ts)、[studio-stage-b-worker.spec.ts](../../tests/studio-stage-b-worker.spec.ts) 以及 [docs.spec.ts](../../tests/docs.spec.ts) 6/6、[class-docs.spec.ts](../../tests/class-docs.spec.ts) 1/1）；`tsdown` 3 组目标构建成功（上游验证基线）；离线隔离 Host smoke（[studio-runtime.smoke.mjs](../../tests/fixtures/studio-runtime.smoke.mjs)，DSH `0.2.2-rc.5`）**15/15 项通过**（上游验证基线）。阶段 C–D 待按计划依次推进。

## 2026-12-08 · V2 阶段 A（精细模型调度、Advisor 与止损）完成记录

按 [V2 设计与实施计划](requirements/v2-plan.md) 完成阶段 A 的离线实现与验证（未操作真实 DSH profile，未推送远端）：

- **A.1 精细模型调度（路由元数据与按场景选路）：**在 [text-worker-model-policy.ts](../../src/managed-worker/text-worker-model-policy.ts)、[settings-protocol.ts](../../src/studio/settings-protocol.ts)、[settings-schema.ts](../../src/studio/settings-schema.ts)、[configuration.ts](../../src/studio/configuration.ts) 与 [settings-sections.tsx](../../src/studio-web/settings-sections.tsx) 为路由补齐 `capabilityTier / costTier / speedTier / allowedRoles / taskProfiles` 元数据及 `read / edit / reasoning` 场景默认槽位，严格按准入条件与「效果 → 费用 → 速度」选路并持久化所选 `route_id` 与模型快照；拒绝非 Worker 路由越权派工；`assistant / leader / advisor / guard` 独立槽位与路由元数据改动在保存与派工前均执行实时目录核验。
- **A.2 独立只读 Advisor：**新增 [advisor.ts](../../src/managed-worker/advisor.ts)，在 [assistant.ts](../../src/managed-worker/assistant.ts) 与 [index.ts](../../src/managed-worker/index.ts) 为 Assistant 与现任项目 Leader 开放 `studio_consult_advisor`（项目换任即时同步刷新资格）；每次咨询绑定独立一次性零工具只读会话（`tools.restrict({ allow: [] })` + 原生 `read-only` 沙箱），仅投递宿主有界上下文与 UTF-8 文件摘录（单文件上限 4,096 字节，校验常规文件防符号链接/硬链接与受保护目录），要求结构化四段答复并持久化至 `studio_advisor_consultation`，在任务详情页（[tasks.tsx](../../src/studio-web/tasks.tsx)）提供关联咨询记录只读查看。
- **A.3 反复失败自动止损：**新增 [stop-loss.ts](../../src/managed-worker/stop-loss.ts) 并扩展 [store.ts](../../src/managed-worker/store.ts) 与 [sessions.ts](../../src/studio/sessions.ts)，基于宿主检查收据与运行错误签名（不采信 Worker 自述、不把原错误串中的敏感信息写入摘要或通知）累计 `failure_streak` 与 `no_progress_streak`；同签名连续失败 2 次或无新增文件/新通过检查连续失败 3 次（含重复触发同指纹 Guard 拒绝）即停转标为 `blocked`，保留既有成果与累计收据并写入结构化 `blocked_reason` 回报所有者；仅在所有者补充新指令、新策略、新证据、切换路由或提升权限时解锁并复用原任务重试，拒绝盲目重放。
- **向后兼容：**在 [store.ts](../../src/managed-worker/store.ts) 通过 `studio_schema_extension`（`'stage-a-1'`）在既有 V1.1 数据库启动事务内幂等增量迁移并回填历史 `model_json`，保持 V1.1 备份格式版本不变；在 [configuration.ts](../../src/studio/configuration.ts) 与 [settings-protocol.ts](../../src/studio/settings-protocol.ts) 通过 `routingVersion: 2` 保护老客户端保存时保留未识别的新角色槽位及路由受限字段，无元数据路由维持 V1 首条回退语义。
- **离线验证：**`tsc --noEmit` 通过；Vitest **73/73 个测试文件、1,553/1,553 项测试**全部通过（含新增 [studio-stage-a.spec.ts](../../tests/studio-stage-a.spec.ts) 及 [docs.spec.ts](../../tests/docs.spec.ts) 6/6）；`tsdown` 3 组目标构建成功（上游验证基线）；离线隔离 Host smoke（[studio-runtime.smoke.mjs](../../tests/fixtures/studio-runtime.smoke.mjs)，DSH `0.2.2-rc.5`）**14/14 项通过**（上游验证基线）。阶段 B–D 待按计划依次推进。

## 2026-12-07 · 对话界面飞书风微调与双端确认卡语义对齐记录

围绕真实日常使用反馈完成 Web 对话界面交互微调、飞书风气泡视觉对齐与双端确认卡状态语义修复（未操作真实 DSH profile，未推送远端）：

- **Web 输入框与按键偏好：**[input-prefs.ts](../../src/studio-web/input-prefs.ts)、[conversation.tsx](../../src/studio-web/conversation.tsx) 与 [settings.tsx](../../src/studio-web/settings.tsx) 默认采用 `Enter` 发送、`Shift + Enter` 换行（含 DSH 同款 IME 组合态 + 10 ms 保护窗、`Ctrl/Cmd + Enter` 兼容发送与自动增高上限 `22vh`），在输入栏发送按钮旁与「Studio 设置 → 对话 → 界面偏好」提供双向同步的 `Enter` / `Shift + Enter` 切换并持久化于浏览器 `localStorage`。
- **Web 飞书风气泡与镜像来源配色：**[conversation.tsx](../../src/studio-web/conversation.tsx)、[styles.ts](../../src/studio-web/styles.ts) 与 [locales.ts](../../src/studio-web/locales.ts) 按真实飞书浅/深色截图精准取色，Web 发出为飞书蓝（`#D2E3FF` / `#123062`），飞书发出与项目内转发（「转发自 Assistant」）为中性灰（`#F2F3F5` / `#2B2D30`），AI 回复为白底/抬升深底卡片配 1px 细边框（去掉 3px 左侧粗彩条）；全左对齐 + 32px 圆形头像 + 气泡外元信息 + `width: fit-content` 自适应宽度（普通文本与内嵌确认卡上限 `min(680px, 100%)`，仅代码块、表格与产物放宽 `max-width: 100%`，不再强制 `width: 100%` 撑满）+ 5 分钟同角色同渠道连续消息分组（隐藏重复头像与作者、左侧相邻圆角 `10px → 4px`）+ 飞书风单行引用条与气泡下回复计数；「引用 / 回复 / 查看来源」移至气泡下方、排在状态徽标前（悬停或键盘聚焦时平滑展开并让状态徽标顺势后移，无徽标则平滑展开底栏并轻微分开相邻连续气泡，触屏常显并遵循 `prefers-reduced-motion`）；飞书同步文案统一为「等待同步至飞书」「已同步至飞书」「未确认同步至飞书」。
- **双端确认卡片状态语义对齐：**[feishu.ts](../../src/studio/feishu.ts) 与 [pending.tsx](../../src/studio-web/pending.tsx) 统一区分待确认（蓝，`info_outlined`）、已批准 / 已答复（绿，`done_outlined`）、已拒绝 / 已取消 / Guard 处理（中性灰，`close_outlined`，不再显示绿钩）与已失效（中性灰，`time_outlined`），并同步修复超长确认纯文本回退的 Guard 状态文案。
- **实测验证：**`LC_ALL=C pnpm check` 退出 `0`（`tsc --noEmit` 通过、Vitest **72/72 个测试文件、1,539/1,539 项测试**全部通过，较 V1.1 收口净增 17 项回归用例、`tsdown` 3 组构建成功）；离线隔离 Host smoke（[studio-runtime.smoke.mjs](../../tests/fixtures/studio-runtime.smoke.mjs)，DSH `0.2.2-rc.5`）**12/12 项通过**；已通过真实 `super-agent` 浏览器与飞书实测验收（气泡宽度、底栏操作动效、飞书同步文案、`Enter` / `Shift + Enter` 切换与拒绝确认卡灰色语义均已验证通过）。

## 2026-12-07 · V1.1 现场核验通过与正式收口记录

V1.1 全部离线自动化验证、隔离宿主 smoke 与真实 `super-agent` profile 现场核验已正式通过并收口：

- **现场发现并修复的问题：**
  - 首轮现场核验中，在多轮真实 ACP 会话（`antigravity / gemini-4-neon`，由 `dsh-agy-link` 经 loopback HTTP 回调 MCP 工具，无原生 `tool/call` 且不继承 Studio 私有 `AsyncLocalStorage`）发送「请开始自举更新」时，原 `ownerRequest()` 将“存在历史轮次且无私有 ALS”误判为无权，导致 `studio_prepare_self_update`（以及转发、派工、立项等全部 `ownerRequest()` 消费者）失败。
- **修复与回归要点：**
  - 重构 [assistant.ts](../../src/managed-worker/assistant.ts) 公共归属校验（并核全 [project-intake.ts](../../src/managed-worker/project-intake.ts) 等全部调用者），取消对历史轮次强制要求私有 ALS 的误杀，同时严格校验调用 Agent / 工具名、无 `parent`、信号未中止、Agent 运行中、无排队输入、唯一活跃轮次与 [sessions.ts](../../src/studio/sessions.ts) 在途请求精确匹配，保留显式 ALS / 不匹配 DSH initiator 拦截、Session 级一次性 `callId` 消费及单信号不可跨 Agent / 请求改绑。
  - 在 [studio-self-update.spec.ts](../../tests/studio-self-update.spec.ts) 与 [studio-v1-host.spec.ts](../../tests/studio-v1-host.spec.ts) 新增真实两轮 loopback HTTP 回归（已在 `40a1633` 上红绿对照复现）及全套负例。
- **离线验证与真实 `super-agent` 现场核验（全部通过）：**
  - **离线验证：**`LC_ALL=C pnpm check` 退出 `0`（`tsc --noEmit` 通过、Vitest **72/72 个测试文件、1,522/1,522 项测试**全部通过、`tsdown` 构建成功）；离线隔离 Host smoke（[studio-runtime.smoke.mjs](../../tests/fixtures/studio-runtime.smoke.mjs)，DSH `0.2.2-rc.5`）**12/12 项通过**。
  - **真实 `super-agent` 现场核验（5/5 项全部通过）：**① 受控自举更新平滑切换至 V1.1 及修复版本；② 飞书 Card 2.0 Markdown 排版与 `OnIt` Reaction；③ Web SSE 工作态与双端实时同步；④ Assistant 问句「现在可以自举更新了吗？」不触发预检；⑤ 切入多轮 ACP 桥接修复版本后，真实多轮 Assistant 会话经模型工具 `studio_prepare_self_update` 触发自举更新预检，且确认卡片在 Web / 飞书处理后于原对话时间线保留最终结果与决定渠道。

### 下一步（V2 规划）

V1.1 底座收口、双端体验对齐与真实 `super-agent` 现场核验已全部验收收口（完整记录见 [底座收口与双端体验对齐设计计划](requirements/cross-channel-ux-and-hardening.md#42-已完成真实-super-agent-现场核验记录2026-12-07)）。下一阶段按 [终态蓝图与演进路线](requirements/roadmap-and-blueprint.md#3-v2-规划日常增效与智能守卫) 进入 V2 规划：文件材料输入与受管产物交付、模型语义 Guard 与有限纠错复核、精细模型调度与 Advisor 协作，以及多任务共享资源并发修改保护。

## 2026-12-04 · V1.1 收尾加固完成记录

在 2026-12-01 完成阶段 A–C 主体实现后，针对收尾审查中暴露的边界条件完成两轮专项加固（仍未操作任何真实 DSH profile，未推送远端）：

- **核心、自更新与桥接加固：**
  - **中途进度与中断/失败提醒：**区分中途进度消息与终态/控制回复——仅发过中途进度后若遭遇非用户主动停止或改向的 `aborted`、`disposed`、运行异常或宿主硬重启，仍在同事务发出一次性中断或失败提醒；流式分段使用持久幂等键，同一步连续 `text` block 分条落库；流式边界明确为：`text → delegate` 严格抑制，`text → reasoning` 与 `text → 非派工工具` 支持任意自然语言早发，若 `reasoning` 之后才出现 `delegate` 则不补发该步剩余正文。
  - **自更新锚点、终态通知与工具校验：**自更新确认卡绑定经宿主核验的来源对话、消息或话题（设置页无来源消息入口则在 Assistant 建立稳定通知锚点），批准、拒绝或过期后均保留在原对话时间线显示最终结果与决定渠道，不再消失；恢复通知仅在账本或控制器存在明确切换与回退证据时通知“自动回滚”，排空阶段硬停且无切换证据时如实通知未能确认切换、仍运行原版本；`studio_prepare_self_update` 工具仅对 Assistant 及项目绑定 Studio 源码仓库的现任 Leader 呈现（宿主侧保留双重校验），纯问句仍硬否决，但带事后咨询的明确执行复合指令（如「请执行自举更新，完成后告诉我如何回滚」）不被误拒；`ownerRequest()` 消费桥接 `callId` 并绑定活跃请求上下文，防止跨轮误归属。
- **飞书体验与可靠性加固：**
  - **Card 2.0 富文本与长表格分片：**[markdown-links.ts](../../src/studio/markdown-links.ts) 与 [feishu-message.ts](../../src/studio/feishu-message.ts) 补齐带标题行内链接、引用式链接与本机自动链接的清洗；长 Markdown 表格跨卡分片按数据行切分并在续卡自动重复表头与分隔行，严格满足 28,000 JSON UTF-8 字节预算；新增专项测试 [studio-feishu-message.spec.ts](../../tests/studio-feishu-message.spec.ts)。
  - **Reaction 持久化调和与降级：**[store.ts](../../src/studio/store.ts)、[feishu.ts](../../src/studio/feishu.ts) 与 [feishu-sdk.ts](../../src/studio/feishu-sdk.ts) 将 `OnIt` Reaction 坐标与清理意图持久化至 V2 兼容辅助表；终态清理采用 `pending_delete` 持久化与单轮最多 3 次有限退避重试（250 ms / 1 s），仅删除成功或飞书接口明确返回目标/消息/话题已不存在时移除本地坐标；WS 短断重连不撤掉仍在 `queued`/`running` 轮次的表情、也不重复报警，重连或重启后自动调和活跃与待删项；缺权限降级按绑定去重且不阻塞主通道，宿主重载、重新应用飞书设置或换绑后重置生效。
  - **分片多别名寻址：**飞书分片消息每确认一片即持久化分片 `remote_id` 回执（第 0 片为主锚点），回复任意已确认分片均可归属原 Studio 消息；若第 0 片成功而后片失败，整笔投递标为 `unconfirmed`（不盲重发），但已确认第 0 片仍可承接后续回复与 GUI Reaction。
- **Web GUI 加固：**
  - [events.ts](../../src/studio-web/events.ts)、[query.ts](../../src/studio-web/query.ts)、[pending.tsx](../../src/studio-web/pending.tsx) 与 [conversation.tsx](../../src/studio-web/conversation.tsx)：SSE 断线重连成功后立即补读快照，收到 `401/403` 停止无效重试并清理卸载定时器；高频刷新采用序号版本防 UI 饥饿；独立「待我处理」页（含历史分页）订阅 SSE 实时同步跨端审批；对话时间线内嵌自更新卡处理后保留结果与决定渠道；中途进度到达后只要轮次仍运行继续保留工作态占位行，直至轮次进入终态才平滑移除。
- **验证与文档同步：**
  - `LC_ALL=C pnpm check` 退出 `0`：`tsc --noEmit` 通过、Vitest **72/72 个测试文件、1,519/1,519 项测试**全部通过（较阶段 C 完结时的 71 文件 / 1,466 项净增 1 个测试文件、53 项回归用例）、`tsdown` 全目标构建成功。
  - 离线隔离 Host smoke（[studio-runtime.smoke.mjs](../../tests/fixtures/studio-runtime.smoke.mjs)，独立临时 `HOME` / `DSH_HOME`、DSH `0.2.2-rc.5`）**12/12 项全部通过**，未操作任何真实 DSH profile。

## 2026-12-01 · V1.1 底座收口与双端体验对齐完成记录

对照 [底座收口与双端体验对齐设计计划](requirements/cross-channel-ux-and-hardening.md)，三个阶段已全部实现并分批提交，未操作任何真实 DSH profile，未推送远端：

- **阶段 A（底座收口与可靠性加固）：**
  - `664c514`：拆分并固化 [assistant.ts](../../src/managed-worker/assistant.ts) 中 `ownerRequest()` 对外部 MCP 桥接（无 `tool/call` 事件）的兼容逻辑，并加固为仅当前轮无原生 `tool/call` 记录时允许回退；在 [studio-v1-host.spec.ts](../../tests/studio-v1-host.spec.ts) 补齐边界单测。
  - `73e515a`：移除 [owner-text.ts](../../src/studio/owner-text.ts) 的自然语言自举更新正则拦截（保留精确命令 `/studio-update` 应急直通），新增模型受控工具 `studio_prepare_self_update`（覆盖 Assistant 与绑定 Studio 源码仓库的 Leader，仍强制经双端确认卡片批准）；补全同进程 `failed_drain`、控制器异常退出、回滚预检失败及重启收敛的主动结果通知；在 [sessions.ts](../../src/studio/sessions.ts) 补充非用户主动取消的 `aborted / disposed` 轮次中断提示。
- **阶段 B（双端消息形态、内嵌卡片与富文本对齐）：**
  - `914aa9f`：Web 时间线新增可选 `pending` 字段，在 [conversation.tsx](../../src/studio-web/conversation.tsx) 内嵌可复用 `PendingCard`（含无锚点自更新确认卡），与左侧「待我处理」全局收件箱联动；GUI 升级全宽左对齐头像布局、仅对飞书入站消息显示渠道徽标，并新增零依赖安全 Markdown 渲染器 [markdown.tsx](../../src/studio-web/markdown.tsx)（禁用 raw HTML 与危险协议）；飞书出站升级为 Card 2.0 Markdown（清洗本机绝对路径链接、28,000 字节预算分片），GUI 提问按方案 A 同步为「你 · 来自 Web」灰底紧凑小卡片并以 `replyCard` 挂载 AI 回复。
- **阶段 C（实时受理反馈、中途消息即时发布与推送）：**
  - `4c4cbe1`：[sessions.ts](../../src/studio/sessions.ts) 解除整轮缓冲并订阅 `agent/assistant-stream`，支持原生多步消息与 ACP 单步多块（`text` 切入 `reasoning` / 非派工 `tool-call`）中途即时落库并唤醒出箱，同时保留派工抑制与防重契约；新增同源鉴权 SSE 端点 `GET /agent-studio/events`（[http.ts](../../src/studio/http.ts)、[events.ts](../../src/studio-web/events.ts)）与 GUI 动态工作态占位行；[feishu-sdk.ts](../../src/studio/feishu-sdk.ts) 与 [feishu.ts](../../src/studio/feishu.ts) 新增跨端 `OnIt` 处理中 Reaction（覆盖飞书入站与 GUI 灰底小卡片）及权限缺失优雅降级提示。
- **验证与边界：**
  - `pnpm check` 退出 `0`：`tsc --noEmit` 通过、Vitest **71/71 个测试文件、1,466/1,466 项测试**全部通过、`tsdown` 构建成功；离线隔离 Host smoke（[studio-runtime.smoke.mjs](../../tests/fixtures/studio-runtime.smoke.mjs)）**12/12 项全部通过**（含 SSE 鉴权与 ACP 单步多块提前发布验证）。
  - **现场边界：**飞书 Card 2.0 视觉渲染、Reaction 实机权限与真实手机端收发仍需在完成受控自举更新后于真实飞书私聊做一次现场核验（已于 2026-12-07 在真实 `super-agent` 完成全部现场核验并正式收口，详见上方记录）。

## 2026-11-28 · 阶段 4（自举无缝更新与 V1 验收）完成记录

- **自举更新：**部署者登记专用仓库、托管发布根与同一 profile 的重载配方；准备与批准分开。Web 与飞书共用有时限的一次性确认；拒绝旧指纹、过期确认和补交审批。操作见 [自举更新与回滚](agent-studio.md#自举更新与回滚)。
- **Step 4.5 审查加固：**隔离工作树校验四条门禁脚本，再固定参数依次执行 `pnpm exec tsc --noEmit`、`pnpm exec vitest run` 和 `pnpm exec tsdown`，检查产物后才生成待办。发布根独占锁及持久化归属哈希阻止跨状态目录争抢；原宿主封存后用 SQLite backup API 留下独立且已验证的备份。候选通过私有 Unix 探针核验实际 PID、指纹、原回环 Origin 和就绪状态前，不准入业务写入；探针使用绝对截止时间，HTTP 健康接口不返回 Origin。回退先确认失败候选退出，按 PID、系统启动 ID、进程启动时间及锁目录身份清理已死亡宿主的残锁，再校验数据库与现役表外键；损坏或缺失时从备份原子恢复并复检基线。旧宿主在控制器异常退出且尚未切换时恢复写入；重启按加载指纹和 `current` 收敛旧中间态，不重放批准。不能证实恢复时标记 `recovery_required`，不循环重启，也不把历史记录永久当作在途更新。HTTP 状态只返回脱敏日志引用和稳定失败码，不返回绝对日志路径。
- **构建信任边界：**独立 HOME/XDG/依赖仓、剥离宿主环境及禁止依赖生命周期脚本，不等于 OS 进程隔离。候选的测试、构建配置和运行代码仍以宿主 UID 执行，原则上可访问该 UID 能读写的目录，也不保证网络隔离。只对可信的登记仓库执行；受管 Linux 宿主依赖 `/proc` 和 `flock`。
- **验证：**阶段 4 原有新增 13 项后端／控制器测试及 4 项 Web 交互测试；Step 4.5 再新增 12 项回归，自举更新测试共 25 项。复用隔离 HOME/XDG 的 `pnpm check` 退出 `0`，类型检查、69 个文件的 1,411 项测试及构建全部通过。运行 smoke 11/11 `OK`，更新 smoke 9/9 `OK`，分别退出 `0`。更新 smoke 在真实 Chromium 上核对新构建 ID 和由 Worker 编辑的可见标签，并验证 SQLite 备份、回退及含任务收据的数据连续性；脱离控制器保留隔离宿主的 `HOME`，无需解析 DSH 宿主 SDK。
- **验收边界：**使用隔离的 DSH `0.2.2-rc.5`、离线合成模型与合成飞书 SDK 传输。真实飞书私聊至手机收发、真实线上大模型调用、替换或写入用户正在使用的生产 profile 均未执行。下面区分真实隔离宿主、合成依赖和本轮未做的现场步骤，不把单测或离线结果冒充现场通过。

### V1 验收清单与证据

对照 [V1 规格与验收](requirements/v1-scope.md#8-v1-验收清单)。**运行 smoke** 指 [已有 11 项宿主场景（V1.1 阶段 C 已扩展至 12 项）](../../tests/fixtures/studio-runtime.smoke.mjs)，**更新 smoke** 指 [隔离多进程更新场景](../../tests/fixtures/studio-self-update.smoke.mjs)。回归证据另见 [后端更新测试](../../tests/studio-self-update.spec.ts) 与 [Web 组件测试](../../tests/studio-web.spec.tsx)。

| # | 核验方式 | 结果与未覆盖范围 |
| --- | --- | --- |
| 1 | 运行 smoke：原生 Assistant 简单答复直接返回；委派进入独立 Worker 并交付；合成模型记录调用与工具。 | 隔离宿主覆盖；真实模型的自行分流未现场验证。 |
| 2 | 运行 smoke：Web 入口在未立项目录使用真实原生列目录、读取、搜索，核对文件行号、原文、mtime 与项目数。 | Web 隔离宿主覆盖；真实飞书到手机的原入口交付未做。 |
| 3 | 运行 smoke：绑定项目后逐任务批准真实写入与检查，观察 `npm run check` 退出 `0`、`npm test` 退出 `7`；另核对指名转交、Leader 与 Worker 真实交付。 | 真实文件和命令分别覆盖；更新 smoke 另证实直达已绑定项目的 Worker 可以编辑并跑通 `pnpm check`，不代替从 Assistant 或飞书指名转交后在同一任务里执行检查的验收。 |
| 4 | 运行 smoke 和守卫测试：符号链接越界、`git push`、可执行 Git 配置、Shell 删除和原生目录漂移均在派发前被拒；撤销的旧调用不得进入本体。 | 隔离宿主覆盖，无危险命令实际执行。 |
| 5 | Web 测试、阶段 3 集成测试及运行 smoke：七态过滤、回执和等待确认；原生停止保留部分观察，测试确认独立任务 B 不受任务 A 停止影响。 | 隔离宿主和组件／集成覆盖；真实飞书切入口未做。 |
| 6 | 阶段 3 飞书集成及更新单测：同一持久待办、两入口 CAS、过期／重复拒绝、补交不可重放；更新 smoke 使用合成 SDK 持久化真实配置并活动出箱。 | 合成传输覆盖；未在真实飞书手机与 Web 同时收卡、确认和查状态。 |
| 7 | 运行 smoke 通过真实 Web API 创建、修改、换任、归档、重新开启；阶段 3 集成／Web 测试核对旧 Leader 栅栏和档案只读。 | 隔离宿主和组件／集成覆盖。 |
| 8 | 更新 smoke：在 PID1 的 Studio 项目绑定临时克隆，现任 Leader 委派，任务账本先进入 `waiting_approval`；在统一待办批准 `workspace-write` 后，Worker 调用 DSH 原生 `edit` 修改可见标签，并交付真实 `changedFiles` 和 `pnpm check` 退出码 `0` 的宿主收据。以同一项目 ID 和管理轮次调用 `prepareSelfUpdate`，隔离通过 `tsc`、`vitest`、`tsdown` 后再确认更新。脱离控制器封存 SQLite、原子切换 `current`、同端口重载 PID1 → PID2；Chromium 加载新构建并渲染 Worker 修改的新标签，逐项比较对话、项目、任务收据、档案、全局／项目偏好、飞书绑定和凭据引用完全一致。 | 隔离 DSH 真宿主与原生工具闭环；模型使用离线脚本化适配器，未调用真实线上模型、未连接真实飞书私聊、未替换生产 profile。 |
| 9 | 更新 smoke：前置类型错误不动指针或 PID；构建通过而健康失败的候选被终止，恢复原指纹、记录失败阶段和日志；隔离旁路 profile 在 200 次以上探测中保持原 PID 和 Web `200`。控制器单测另覆盖基线也失败。 | 隔离发布目录和进程覆盖；未在生产 profile 注入失败。 |
| 10 | 运行和更新 smoke：Studio 正常运行，Ticket Host、源和预设关闭；完整 `pnpm check` 保留上游 Ticket 的既有测试与构建。 | 独立部署隔离及上游回归覆盖；本轮未并挂生产实例。 |

## 2026-11-28 · 阶段 3（闭环交互与管理）完成记录

- **Assistant 与跨入口交付：**简单问题直接回答，不必派工；需要独立执行的未立项工作才交给 Worker。Web Assistant 或飞书私聊明确指名现有项目时，将认证原文登记给现任 Leader，重复消息不重复转发。受理回执、最终回复或任务关键状态回到原入口，不同步项目内部步骤。可用消息 ID、飞书消息 ID 或转发追踪号查询受理；分界后的合格飞书消息可按精确 ID 幂等补交，不回放旧确认或控制指令。
- **项目、任务与显式偏好：**Web 支持新建项目、编辑目标与改绑／解绑工作区、更换负责人、归档与重新开启。管理轮次防止过期操作覆盖新状态，换任、改绑或归档会撤销旧在途工作的授权。统一任务面板展示七态、按范围和对话筛选，显示宿主收据和只读来源；写入确认期间已可见，可按任务 ID 独立停止并让对应待办失效。项目档案跟随项目；偏好显式按全局或项目登记、按版本编辑、可忘记。Assistant 只注入全局活跃偏好；Leader 另外注入本项目活跃偏好及档案，不带入其他项目数据或已忘记的偏好。操作见 [Agent Studio 使用指南](agent-studio.md)。
- **Step 3.5 审查加固：**宿主只转发认证原文唯一指名的现役项目；同一位置取最长完整匹配，多个候选要求澄清。Web 转发收据只在当前飞书绑定代已有原消息出箱锚点时镜像。实时入站和补交共享控制消息分类；绑定验证挑战及包括守卫文字决定在内的控制指令不能通过补交进入账本或模型。两级偏好与档案共享 12,000 UTF-16 单元的提示词背景预算，优先保留最新内容，报告截断和省略项，不替代宿主授权、工作区边界或所有者确认。任务详情展示负责人和实际执行者，历史页所选任务与详情一起刷新。状态目录复制发布准备标记前检查 SQLite 版本及全部现役表外键，仍允许旧只读快照保留已知的不完整外键。
- **验证：**继阶段 3 原有的 10 项后端集成测试和 4 项 Web 组件测试，Step 3.5 再新增 9 项后端／SQLite 回归和 1 项 Web 回归。`pnpm check` 退出码 `0`：类型检查、68 个测试文件共 1,382 项测试及构建均通过。DSH `0.2.2-rc.5` 实机离线 smoke 11/11 `OK`、退出码 `0`，涵盖未指名／歧义拒绝、明确名称／ID 转发、回执与交付、真实 HTTP 项目生命周期及 Leader 上下文的范围隔离和总预算。飞书使用模拟传输与持久出箱；烟测使用临时独立配置档和离线模型，不修改真实配置档，不连接真实飞书。
- **下一步：**[阶段 4 · 自举迭代与无缝更新](requirements/cleanup-and-reuse.md#6-建议实施顺序)，验证本仓库的安全构建、安装／重载、失败回滚与真实环境现场验收。

## 2026-11-28 · 阶段 2（打通本地工作区执行）完成记录

- **工作区与派工：**Assistant 可按所有者原文给出的现存绝对目录派发未立项任务；Leader 只能使用项目绑定目录。宿主规范化路径、校验设备号和 inode，不把无效路径回退到 `studioCwd`。未绑定仍为无本地工具的纯文字任务；绑定默认只读，`workspace-write` 必须按任务原文和规范目录逐次取得所有者明确确认，默认设置和项目绑定本身不授权。
- **守卫与交付：**工具生效前检查执行轮次、沙箱、Session 工作目录、命令与路径；自定义 `$DSH_HOME` 和实际配置档位置均受保护。`read-only` 不开放 Shell；`workspace-write` 拦截 `rm`、`mv`、`cp` 和含危险配置的 Git 调用。需要所有者决定时先同步吊销旧执行，再在 SQLite 原子撤权和结束执行。Web 待办和飞书出箱另行写入，满桶或通知失败不恢复旧授权；取消或解除等待都不会重放原动作。宿主只统计实际测试、构建、类型检查等检查，查看命令不计入；任一检查失败即 `failed`，没有检查则 `not_run`。手动停止保留已观测的改动以及已完成或中止的检查。Web 与宿主只接受正整数省略计数；零值不输出，旧纯文本仍可读取。
- **验证：**阶段 2 初始新增 63 项回归，安全审查修复再新增 31 项，覆盖真实路径与符号链接、分级守卫、撤权与通知故障、诚实检查统计、停止时收据和 Web/宿主校验契约。`pnpm check` 的类型检查、67 个测试文件共 1,358 项测试及构建均通过。DSH `0.2.2-rc.5` 实机离线 smoke 9/9 `OK`：只读调查使用真实文件且无 Shell；项目确认后真实写入，记录检查退出码 `0` 与 `7`，查看命令不计入，手动停止保留部分证据；原生派发前拦截链接越界、Git 高危命令或配置、Shell 删除及 Session 工作目录漂移，验证旧执行失效且不重放。烟测使用临时本地目录和离线模型，未接入真实飞书私聊。
- **威胁模型边界：**`tools.guard` 负责 Studio 命令及路径拦截，配合 DSH `workspace-write` 沙箱强制写约束；这不是对不可信项目脚本的完整隔离，DSH `0.2.2-rc.5` 原生 POSIX 沙箱没有对项目脚本做完整网络隔离。只在可信目录运行确认过的脚本；模拟飞书出箱和答复不等于真实私聊送达已验收。
- **下一步：**[阶段 3 · 闭环交互与管理](requirements/cleanup-and-reuse.md#6-建议实施顺序)。

## 2026-11-28 · 阶段 1（做减法与稳骨架）完成记录

- **减负范围：**现役 Studio 移除了受管文档与接续、纯文字修订、Study、Advisor、Watchdog、共享额度管理、外部作业及两套旧飞书收件箱。保留 Web/飞书共用的 Assistant 对话、项目 Leader、无工具 Worker、任务交付、待处理事项和只读来源。上游 GitHub Ticket 代码、预设和测试不受此轮改动影响。
- **SQLite、配置与预设：**SQLite `user_version = 1` 使用统一七态任务账本，分开 Bot、项目、Session、任务和执行身份；旧库保留已发布消息、对话设置和飞书分界，隔离旧会话与受保护成果，不重放中断的工作。项目档案与显式偏好使用简化存储。设置收敛为「对话模型」「Worker 派工」「飞书」「高级」；旧模型配置仅向新路由键兼容，旧飞书收件箱不会自动启用共用对话。Studio 三个预设独立于 Ticket；`workspace-write` 当前只记账，执行仍是只读沙箱，Worker 不开放文件或 shell 工具。
- **验证：**隔离的 DSH `0.2.2-rc.5` Host smoke 复跑通过，覆盖原生 Web 授权、项目会话隔离、统一派工交付和结果来源；没有连接真实飞书。阶段骨架初始新增 14 项测试，覆盖真实 SQLite V0 → V1 迁移与防泄漏、执行和项目管理栅栏、档案和偏好、配置兼容、模型核验及活动 Worker 拒绝文件写入和 shell。审查修复另补 12 项回归；最终 `pnpm check`（类型检查、66 个测试文件共 1,264 项测试、构建）通过。
- **下一步：**[阶段 2 · 打通本地工作区执行](requirements/cleanup-and-reuse.md#6-建议实施顺序)，实现限定目录的只读调查、受控修改与本地检查，并验证宿主在实际工具执行时拒绝越界和未获准的高危动作。

> **历史基线：** 需求文档已于 2026-11-27 重整为[Agent Studio 需求总览](requirements/README.md)（含 [V1 规格与验收](requirements/v1-scope.md)、[终态蓝图与演进路线](requirements/roadmap-and-blueprint.md) 与 [现有代码保留与清理边界](requirements/cleanup-and-reuse.md)）。下文保留重整前对早期实验版本的模拟验证与隔离宿主记录，不代表阶段 1 的现役能力。

普通文字委派、跨入口更正和长作业接续三条主流程已在独立 DSH Web 宿主上运行。下文分别记录模拟验证和实际服务的验收范围。

## 已完成

- **可行性与只读运行时核查。** 原型的渠道、持久化和派工可以复用；动作获批后仍需在实际执行前核对授权，不能只靠 Guard 的初审。核查时，当时使用的 DSH `0.2.2-rc.3` 配置档加载了原型，但因 `repositoryUnset` 未启动业务循环，飞书也未启用。旧路径未改。
- **P0 暂停验证。** 在隔离 DSH 中用真实 Web GUI、工具管线和 SQLite 验证：正常对照写入一次；暂停持久提交后，释放已获批的原动作仍不写入；暂停事务回滚时，GUI 不报「已生效」，同一宿主仍阻止写入。跨重启保护在第 1 步另行验证。
- **受管 Worker 接入和移交验证。** 新增[不依赖 GitHub、默认关闭的实验入口](<managed-worker.md>)。通过原生 Web RPC 验证：移交后释放的旧调用、重启后恢复的同一个旧会话均因 `STALE_EXECUTION` 被拒；只有当前执行轮次的 Worker 成功写入一次。两轮隔离环境均已清理，未改当前 profile。
- **代码整理。** 新增代码注释和预设文字已统一为英文，既有中文本地化保留。两个新模块已补入[架构模块表](<../007-architecture.md#modules>)，类型检查、现有测试和构建均通过。

## Agent Studio 统一入口与跨渠道对话

- **已实现：**Studio 在 DSH「工作区」上方有独立入口，默认打开 Assistant；项目打开当前 Leader。常规工作区不列 Studio Session，原生存储和索引保留。「会话记录」和「查看来源」只读打开对应日志。引文不创建话题，回复归到同一话题；未受保护的已完成文字任务可以在原任务下修订。具体启用和限制见 [Agent Studio 使用指南](agent-studio.md)。
- **隔离宿主验证：**在已安装 DSH `0.2.2-rc.5` 的独立临时 profile，用真实浏览器认证接口、Web 插件发布、SQLite、Session 日志和离线模型适配器核对：未登录、跨源、其他 Peer 不能调用；隐式 Assistant 和 Leader 分别使用已保存模型及思考深度；两个项目不串上下文；原任务修订没有新建任务；消息与 Worker 成果能冷读原始事件，读取不启动会话。测试后清理临时 profile。
- **模拟与组件证据：**组件测试覆盖入口、引用跳转、话题、待办、只读记录和设置；共享账本及 SDK 模拟覆盖双向文字与话题坐标、绑定分界、来信去重、Card 2.0 答复、GUI/飞书状态更新、错误或过期卡片拒绝。真实飞书私聊到手机的送达、当前 GUI 的实际渲染尚未现场验收；该轮未更改正在运行的 profile，也未迁移旧版数据。

### Assistant 并发与文字确认

- **本轮实现：**普通查询和澄清不登记为确认。已登记的后台任务与等待确认的原动作不占用 Assistant 前台；明确的停止和改向只作用于指定事项，普通文字任务改向保留原任务 ID。GUI 与飞书共享有效确认状态；飞书主聊天提示，支持直接用文字批准或拒绝，沿用原动作的权限约束。
- **验证范围：**在隔离 DSH `0.2.2-rc.5` 宿主用离线模型验证了等待 A 的确认期间查项目并派发 B、停止 A 后 B 仍交付、按名称用文字批准与拒绝两项确认、改向时不投递旧轮答复，以及运行中的普通文字任务保留原任务 ID 出修订。飞书 SDK 与共享账本的现有测试核对了确认在主聊天投递、文字直接回复和状态更新。不向真实飞书发送测试消息，未替换当前 Web profile。

### Studio 完整设置

- **已实现：**[Studio 设置](agent-studio.md#studio-设置)覆盖现有的 Studio 宿主配置项；飞书状态和配置按钮分开，设置页可用一次性私聊消息验证绑定。密钥只保存在 DSH 凭据服务。宿主设置经过依赖检查、修订校验和生效回读；数据目录另行确认，保留原库。
- **验证：**现有 1,250 项测试、类型检查及构建通过。独立 DSH `0.2.2-rc.5` 宿主核对了未认证读取拒绝、依赖冲突、未提供密钥的验证拒绝、普通设置生效回读、过期修订，以及 SQLite 复制和空库切换；切换后保留两个先前的数据库。原 Web 地址已提供新版 Studio 客户端构建。没有在当前配置档更改业务配置或绑定飞书；登录后界面、真实飞书绑定与手机收发需现场核对。

## 实施顺序

| 顺序 | 工作 | 通过标准 |
| --- | --- | --- |
| **1 · 第一个可用版本（通过隔离 Web 宿主验证）** | 在隔离环境跑通 GUI → Assistant 委派 → 受管 Worker → 原入口取得成果。建立稳定的 Bot、任务和会话标识，先支持一种受管资源。 | 普通文字任务不依赖 GitHub，Assistant 不代做；成果可追溯到 Worker，结束会话后仍可取；暂停和移交仍能阻止旧动作。 |
| **2 · 持续项目与跨入口更正（文档主流程通过隔离验证）** | 增加明确立项和 Leader 当前管理权。GUI 与飞书共用指令登记，处理自然语言更正、重复和迟到的指令、共享文档冲突。 | 换入口更正后接续原任务；旧 Leader 不能再派工，旧 Worker 不能再推进；并发修改不静默覆盖。 |
| **并行 · 额度与长作业（停止与接续通过隔离验证）** | 验证共享额度池耗尽后底层业务重试确实停止；另选一条现有外部作业路径，验证其跨工作室重启并按条件接续。 | 通知不依赖耗尽的模型；等待释放 Worker 槽位，完成观察不重复接续、不覆盖人工暂停。 |

### 第 1 步的验证范围

- [从源码树隔离启动](<managed-worker.md#从源码树试用>)：独立 Web profile 实测真实 bundle 补丁加本地覆盖层，原型条目保持禁用，三个 Studio 预设沿用仓库配置。Leader 可通过原生命令立项，Assistant 向一个无工具 Worker 委派原请求并取回已保存成果。
- [普通文字任务](<managed-worker.md#交代文字任务和取回成果>)：DSH `0.2.2-rc.3` 单所有者宿主通过原生 Web RPC 接收消息，用本地固定响应模型验证一次委派、同消息去重、原入口成果与 Worker 来源一致。Web 实时订阅与历史读取收到相同的 `Worker result` 卡片正文和出处，给 Assistant 的工具回执只含摘要与出处。Worker 会话结束和宿主重启后仍能取回原文，取回不调用模型。已在独立浏览器展开 `Worker result`，核对表格原文、任务 ID 和 Worker 出处。改用 DSH 原生工具结果收尾后，在独立 profile 用 `deepseek-official/deepseek-flash` 线上复验通过：Assistant 派工和无工具 Worker 各发出一次请求，均返回 HTTP `200`，原轮次正常结束。按同一任务 ID 取回时，原文和出处均与卡片一致，未发起新的推理。
- [普通文字 Worker 的组合限制](<managed-worker.md#限定普通文字-worker-的模型组合>)：独立 Web profile 验证 Assistant 委派和 Leader 手动派工只用清单中的深度；清单外不启动 Worker，已核实的深度在实际调用前失效时不进入适配器推理，也不改用其他组合。
- [两角色各自的文字派工默认组合](<managed-worker.md#限定普通文字-worker-的模型组合>)：独立 Web profile 验证双方各用配置的 Worker 组合，不改变发起会话；缺省时沿用本会话，已配置组合失效时不派工或回退。
- [按清单顺序限定角色范围](<managed-worker.md#限定普通文字-worker-的模型组合>)：独立 Web profile 验证两角色的端点组合可派工，显式选择或适配器默认深度越界时不启动 Worker、不自动换组合。
- [未立项的分项调查与整合](<managed-worker.md#未立项的分项调查与整合>)：独立 Web profile 验证两个无工具 Worker 分别调查、第三个 Worker 根据已保存的原文和出处整合，不创建项目。单项失败时不启动整合；重启后可无模型取回成功的整合结果或失败任务的部分成果。
- [受管文档](<managed-worker.md#文档写入控制>)是首个可变资源，只允许替换已登记的正文和版本。普通文字请求不能授予写入权；Assistant 没有业务工具，起草文字的 Worker 没有工具。原型 GitHub 路径保持不变。
- [暂停与重启保护](<managed-worker.md#宿主重启>)：验证过暂停事务回滚后重启仍阻止旧写入；接入 Assistant 后复验暂停、移交和显式恢复，旧 Worker 在移交及重启后均被拒绝，当前轮次只提交一次。
- [状态目录独占](<managed-worker.md#宿主重启>)：两个隔离 Web 宿主指向同一测试目录时，后启动者能打开 Web，但 Studio 加载被拒，不注册 Studio 命令，也不改业务记录；原宿主保持同一运行 ID，正常派工并交付一次。

### 第 2 步当前范围

- [项目管理权](<managed-worker.md#建立项目与移交管理权>)：所有者可用原生命令创建项目、复用 Leader Bot 或移交当前管理会话。隔离 Web RPC 验证同一 Bot 的管理轮次 `1 → 2` 后，原先已获准的旧调用也不能登记；旧会话重启后只读，重复输入未新增待办。
- [GUI 文档消息登记](<managed-worker.md#普通消息待核对>)：隔离试用验证原生 Web 收件先保存来源并阻止旧写入，不依赖 Worker 阅读；重投只登记一次，重启后待核对项仍阻止写入。SQLite 登记回滚的对照也验证了不报空箱、重开后保守暂停。登记本身不改变授权范围，所有者在 Web 核对实际效果。
- [飞书私聊登记](<managed-worker.md#飞书私聊登记>)：白名单私聊显式绑定原文档任务，与 GUI 共用待核对列表。独立 profile 用本地模拟 CLI 验证拒收错误身份和群聊、去重、待核对时阻止旧写入及重启后取回。Web 已确认收紧范围后，迟到飞书消息既不能再次收紧，也不能重投换正文；所有者核实保留现行范围后，另行续做才提交一次。未验证真实飞书送达，不补收断线期间的历史。
- [缩小修改范围并继续原任务](<managed-worker.md#缩小修改范围并继续原任务>)：独立 Web profile 中，从模拟飞书收件，在 GUI 确认只保留部分原批准行；过期确认与已获批的旧写入都被拒，同一 Worker 按新授权只写一次。在独立浏览器直接发起更正，已看到取消不改授权、确认后范围收紧的回执；只读核对确认仅保留第 1 行的许可，正文未写。原生复验另确认旧授权被拒，按新授权续做才写入获准的行。另用临时 SQLite 核对了窄化事务回滚和暂停保持。
- [共享文档](<managed-worker.md#多个任务修改同一文档>)：独立 Web profile 中，两条已经获批的任务写入竞争同一修订时，只有先提交的一条成功；人工先保存时，旧 Worker 及旧版人工保存也都报冲突。SQLite 保留三个有出处的修订，没有覆盖或多出一次工具提交。
- [Leader 派工和取回](<managed-worker.md#建立项目与移交管理权>)：独立 Web profile 中，旧 Leader 已过 Guard 的派工在移交后仍被拒；现任 Leader 让无工具 Worker 执行同一已登记待办。重投没有第二次执行，重启后仍可读取原文和结果出处。
- [文字派工诊断](<managed-worker.md#查看文字派工为何未完成>)：独立 Web profile 验证路线无法核实与原因未明分别显示；重复读取不派工，移交后由现任 Leader 查看诊断。
- [标记文字待办受阻](<managed-worker.md#标记文字待办受阻>)：独立 Web profile 验证受阻持续到移交，只有现任 Leader 能按 ID 解除；解除不执行，另发独立派工消息才启动 Worker。
- [单项待办选择一次派工模型](<managed-worker.md#为一项待办选择一次派工模型>)：独立 Web profile 验证保存与撤销不调用模型；带确切选择 ID 的新消息只派工一次，缺失、撤销或已用的选择均不回退。
- [自然语言立项](<managed-worker.md#建立项目与移交管理权>)：独立 Web profile 的原生问答验证了引文不符、拒绝、确认和重投；只有所有者确认才创建项目及独立 Leader，不会派工。
- [自然语言更正](<managed-worker.md#缩小修改范围并继续原任务>)：独立 Web profile 用模拟飞书验证了同任务收件、取消、过期确认及现版生效；建议不调用模型，旧批准不能写入，原 Worker 按新范围只提交一次。
- [飞书文字任务和同入口更正](<managed-worker.md#从飞书发起文字任务并取回>)：独立 Web profile 用模拟飞书验证了无工具派工和两入口无模型取回。同一私聊可兼顾文档更正；更换重复消息的正文不能改变原路由，迟到的文字任务不会派工。按官方 CLI `v1.0.90` 事件格式复验，纯文字保留父消息出处，富文本仅保留来源待核对，不派工。纯文字模式下，忙碌时被拒的消息在空闲后和重启后重投均不派工，另发的新消息正常完成。另以临时 SQLite 验证了旧记录兼容、重启及切回旧模式不重放。未连接真实飞书。
- [官方 SDK 直连](<managed-worker.md#飞书私聊登记>)：独立 Web profile 用官方 SDK `1.76.0` 和模拟网络验证了解析 v2 事件、一次无工具派工、向原消息发出两次不同幂等键的线程回复请求，以及按同一任务 ID 取回原文。本机 TLS 对端验证了 WebSocket 握手、二进制事件确认和取消握手时关闭连接。另用模拟 v2 事件验证了应用、用户或私聊不匹配时不登记、不派工、不回复。未连接飞书服务。
- [飞书与 Web 成果交接](<managed-worker.md#现场验收飞书与-web-的成果交接>)：独立 Web profile 通过官方 SDK 实收专用飞书私聊，原消息下显示登记和完成回复。文字 Worker 退出后，在新的 Studio Assistant 会话展开 `/studio-result` 回执，同一任务 ID、保存正文和 Worker 出处均一致，取回不再派工。使用本地固定响应，未验证线上模型输出。
- [飞书回复缺失后的取回](<managed-worker.md#从飞书发起文字任务并取回>)：独立 Web profile 用模拟 CLI 让接受和完成回复都失败；重启后从当前私聊的只读清单找到原任务并取回正文和出处，未重发或再次推理，换私聊配置后不再列出原任务。
- [持续项目文档接续](<managed-worker.md#项目待办关联文档任务>)：独立 Web profile 中，从自然语言确认立项、登记待办到飞书收紧范围，已过 Guard 的旧写入被拒；原 Worker 只提交一次。移交 Leader、共享文档再更新后，Web 仍按原待办取回实际提交的正文和出处，不调用模型。
- [查看已生效的文档范围更正](<managed-worker.md#查看已生效的文档范围更正>)：独立 Web profile 验证待核对不当作决定，生效后可查版本和原消息出处；移交后只有现任 Leader 能查询这段历史，同 Bot 的其他项目不可见。
- [跨入口继续原文档任务](<managed-worker.md#从-web-或飞书继续同一个文档任务>)：独立 Web profile 和模拟飞书验证 Web 多候选时不代选，私聊只接续已绑定的任务；暂停期间拒绝的旧消息重投不启动，原 Worker 按现行授权只写入一次。
- [查证文档写入为何未放行](<managed-worker.md#查看文档写入为何未放行>)：独立 Web profile 验证超范围、已过守卫后暂停和提交故障分别记录、均未改正文。另在初审读取注入一次存储故障，原生回执标为未核实而非范围拒绝，同版本续做不重放。故障解除后，在未启用 GUI 收件的对照中，新消息按原授权提交一次。
- [复核文档范围拒绝](<managed-worker.md#复核明确的文档范围拒绝>)：独立 Web profile 验证按原生调用复核同一版本只记录一次，换证据也不能再复核；临时 SQLite 夹具模拟初审误判，复核发现矛盾但未签发许可或写入。
- [独立 Advisor 咨询](<managed-worker.md#按需咨询-advisor>)：独立 Web profile 验证 Assistant 和现任 Leader 均可发起，实际调用使用指定模型和深度，Advisor 无工具、不派工。重投不重复咨询；移交后旧 Leader 不能发起，新 Leader 可读原意见，其他项目不能读。引用已完成文字待办的正例用临时 SQLite 验证。

### 并行验证：额度与长作业

- [共享额度停止](<managed-worker.md#共享额度停止与恢复>)：独立 Web profile 中，临时限流照常重试，明确耗尽会取消同池推理和退避；跨过原退避期限没有新增适配器调用，未映射路由仍可用，重启保留停止。已用模拟飞书 CLI 验证同一故障只向白名单所有者发一次[系统通知](<managed-worker.md#通过飞书接收额度故障通知可选>)，不调用模型。模拟收件后、回执尚未保存时中断独立宿主，重启仍保留原停池和发送记录，显示送达未确认且不重发。改用官方 SDK 后，以模拟回执复验请求只发往配置的所有者；私聊 ID 不匹配时记为送达未确认，重新打开状态库也不重发。另用安装版 `deepseek-account` 适配器接收模拟 HTTP `402`，确认原轮次取消并保存一条 `ACCOUNT_QUOTA` 停池记录，查询不增加推理。真实账户与通知投递未验证。
- [等待外部长作业](<managed-worker.md#等待已提交的外部长作业>)：独立 Web profile 实测同一 systemd 用户服务跨宿主重启，按单调时间运行约 31 分 40 秒；等待不占 Worker，完成后原待办凭现行许可派工一次并可取回成果。另用短时作业验证 Leader 离线时仍可观察完成，重复检查和重启不重放；封池期间只记完成，确认恢复后只接续尚获授权且未暂停的一项。
- [作业观察未知](<managed-worker.md#等待已提交的外部长作业>)：独立 Web profile 验证原调用消失、同名新调用完成时，手工和后台检查仍把原调用记为未知，不消耗许可或派工。另行关联新调用的待办正常交付一次，已确认终态不因该调用随后消失而丢失。
- [首次关联待核实](<managed-worker.md#等待已提交的外部长作业>)：独立 Web profile 实测待核实引用跨重启和移交保留，同名单元完成不会误绑定。交接只显示等待，不复制引用；旧 Leader 和旧候选均不能推进。现任 Leader 修正并核实后，另行派工一次才交付原待办。
- [移交后的作业接续](<managed-worker.md#自动观察和接续可选>)：独立 Web profile 实测同一 Leader Bot 在作业运行期间移交会话。作业完成后，后台只记录状态，不动用旧许可或派工；原会话不能再授权，现任 Leader 另行授权后，原待办才派工并交付一次。
- [后处理中断](<managed-worker.md#自动观察和接续可选>)：独立 Web profile 实测 Worker 已进入本地适配器但未交付时宿主异常退出。重启后外部作业仍为已完成，原后处理记为中断，已用许可不恢复、不重放；关联另一作业的新待办正常交付一次。
- [Watchdog 只读诊断](<managed-worker.md#用-watchdog-查看运行状态>)：独立 Web profile 验证可分别看到暂停、待核对、作业等待、观察未知和额度停止；会话未打开不报失败。查询前后 SQLite 业务记录一致，未新增模型或 systemd 调用。已记录的重启中断和过期宿主读取栅栏另用临时 SQLite 验证。
- [Watchdog 进展疑点](<managed-worker.md#用-watchdog-查看运行状态>)：独立 Web profile 验证同任务同轮次同授权的两次拒绝才提示，暂停时不提示，恢复到新授权后不计旧证据；查询不改业务状态或调用模型。
- [Watchdog 人工受阻状态](<managed-worker.md#用-watchdog-查看运行状态>)：独立 Web profile 验证受阻、未派工、解除与移交后的现任 Leader 分别显示；只读回执不复制受阻说明或增加派工。
- [Watchdog 作业接续状态](<managed-worker.md#用-watchdog-查看运行状态>)：独立 Web profile 用预置记录验证完成观测、暂停与自动许可分别显示；查询不观测外部作业，也不派工。
- [Watchdog 作业暂停先后](<managed-worker.md#用-watchdog-查看运行状态>)：独立 Web profile 用预置记录验证开始早于暂停与预约未开始分别显示；临时 SQLite 验证事务回滚、重启及旧记录先后未确认。
- [Watchdog 项目派工终止证据](<managed-worker.md#用-watchdog-查看运行状态>)：独立 Web profile 验证原生 `TRANSPORT` 终止与派工轮次一致、正常完成无该记录；临时 SQLite 验证尚未结算时两种状态可以同时显示。
- [故障后接替文档执行](<managed-worker.md#确认故障后接替文档执行>)：独立 Web profile 用本地适配器产生真实 DSH 终止事件，验证取消不变更、确认只接替一次且保持暂停；已过 Guard 的旧写入被拒。仅新 Worker 经另行恢复才提交原批准正文一次。
- [文档故障通知](<managed-worker.md#通过飞书接收文档故障通知可选>)：用独立 Web profile 和模拟飞书验证匹配回执记为已送达、错会话回执记为未确认，两者查询和重启均不重复发送，不调用模型或改变任务。

### 记忆与项目档案

- [明确登记的长期偏好](<managed-worker.md#管理已登记的长期偏好>)：独立 Web profile 验证了跨会话纠正、项目限域和遗忘；重启后原会话仍不能用旧版本或同一键恢复正文，历史出处可查，未调用模型。
- [偏好引用](<managed-worker.md#引用一条偏好的指定修订>)：独立 Web profile 验证了跨项目拒绝、纠正或限域后拒绝旧引用，以及遗忘后重启仍只可查历史出处。引用不复制正文，不调用模型。
- [项目事实](<managed-worker.md#从已完成的成果登记项目事实>)：独立 Web profile 验证了原文核对、跨项目拒绝、移交后仅现任 Leader 可修订、重启仍可取回；历史修订只返回出处，归档不发起推理。
- [Bot 经验](<managed-worker.md#保存同一-bot-可复用的经验>)：独立 Web profile 验证了同 Bot 跨项目读取及不同 Bot 隔离。原事实改版后旧经验只可查出处，重启不恢复；没有带入来源项目的摘录或发起推理。
- [自然语言登记长期偏好](<managed-worker.md#用自然语言登记长期偏好>)：独立 Web profile 验证一次性请求、错引文、拒绝确认和重投不保存；明确确认后按原话保存一个新键，可追溯原消息。
- [单项派工使用偏好引用](<managed-worker.md#在一项文字任务中使用偏好引用>)：独立 Web profile 验证偏好只交给该任务的无工具 Worker，重投不派工；来源在入模前更正时 Worker 不调用模型，成果已保存的则只可查出处。
- [自然语言查看偏好与出处](<managed-worker.md#用自然语言查看偏好与出处>)：独立 Web profile 验证全局与项目范围、历史仅见出处、重投不重复；查询只显示原生回执，不调用模型，后续模型也不接收查询正文。
- [自然语言纠正偏好](<managed-worker.md#用自然语言纠正一条偏好>)：独立 Web profile 验证拒绝不写入、同意后按原话保存、重投不重复；另一会话先更正后，旧确认不能覆盖新版本。纠正不调用模型。
- [自然语言限域或遗忘偏好](<managed-worker.md#用自然语言限域或遗忘偏好>)：独立 Web profile 验证拒绝不写入、限域保留原文、遗忘后旧引用失效且同键不能复活；两种操作都不调用模型。
- [移交时自动保存接续记录](<managed-worker.md#查看移交时记录和当前待办>)：独立 Web profile 验证只记录一次，移交后完成的工作只更新当前栏，旧 Leader 和其他项目不能查，重启保留且不派工。
- [单项待办使用项目事实](<managed-worker.md#在一项项目待办中使用当前事实>)：独立 Web profile 验证登记不派工，只有指定 Worker 收到摘录；跨项目拒绝，来源更正在入模前拦住旧摘录，已保存的结果只可查出处。Worker 已进入适配器后才修订所引用的事实时，旧轮次虽正常输出，Studio 仍拒绝保存，重投不派工；引用新修订的独立待办正常交付。移交后只修订另一事实键的对照中，原 Worker 正常结算一次，现任 Leader 可取回正文，原 Leader 只查出处。
- [单项待办引用已交付成果](<managed-worker.md#在一项项目待办中引用已交付成果>)：独立 Web profile 验证绑定不派工，只向指定 Worker 转交摘录；原正文改变但坐标未变时，阻止推理，已完成的派生成果只可查出处。

### 历史遗留局限（重整前保留）

对照新的 [V1 验收清单](requirements/v1-scope.md#8-v1-验收清单) 与 [现有代码保留与清理边界](requirements/cleanup-and-reuse.md)，以下保留重整前记录的旧局限：

- **真实账户停池待现场核对：** 只在正常使用中出现明确的 `ACCOUNT_QUOTA` 时核对停池和无模型状态查询，不主动耗尽额度。[API Key 路线的 `QUOTA`](<managed-worker.md#共享额度停止与恢复>) 不算这项验收。
- **当前不支持：** 写入动作限于[版本化受管文档](<managed-worker.md#文档写入控制>)，不写普通文件或删除算例结果；外部作业只读观测，不提交、重启或取消，额度恢复也不主动探测。这些边界不算通过了对应动作的验收。

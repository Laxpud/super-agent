# 使用 Agent Studio

Agent Studio 是 DSH Web 左侧的独立入口。默认进入 **Assistant**，也可在项目列表选择活动项目，与它的现任 **Leader** 对话。各项目与 Assistant 分开保存对话；复用同一个 Leader Bot 也不会合并项目上下文。本指南说明截至 V1.1（阶段 4 自举无缝更新及底座收口与双端体验对齐）的能力，进展与现场核验记录见 [V1.1 现场核验通过与正式收口记录](progress.md#2026-12-07--v11-现场核验通过与正式收口记录) 与 [V1 验收清单与证据](progress.md#v1-验收清单与证据)。

## 启用

使用仅监听回环地址、单所有者且未启用 LiveShare 的 DSH Web。已在 DSH `0.2.2-rc.5` 的隔离配置档验证。Studio 使用 DSH Web 自带的所有者浏览器登录，不需要另外配置 Web Token；不要将该监听地址暴露到公网。

先在可信的 Agent Studio 仓库按锁文件安装依赖，再运行 `pnpm build` 生成 [本地部署工具](../../scripts/studio-deploy)。仓库外使用时可用 `--repo /absolute/path/to/agent-studio` 显式选择源码。两种部署方式按需择一，不要在同一 profile 混用：

- **受管安装（支持自举更新）：**用 `bootstrap` 接管一个已存在、明确命名的 DSH profile，建议先执行 `--dry-run`。命令不会安装、升级 DSH，也不会启动或停止宿主。完整用法见 [自举更新与回滚](#自举更新与回滚)。
- **本地 bundle（只启用 Studio）：**用 GNU tar 环境执行 `scripts/studio-deploy pack`，将输出的 `.tgz` 绝对路径交给 `dsh plugin` 或 `plugin_manager` 安装到指定 profile。默认重新构建，`--skip-build` 复用已验证的本地构建，`--dsh-version <version>` 可覆盖自动探测，`--out-dir` 指定输出目录且不能与 DSH Home 或 profile 重叠。归档补丁只启用 Studio Host 与三个 Studio 预设，不启用 GitHub Ticket；物理归档仍保留 [RELEASE_ASSETS](../../src/studio/build-info.ts) 所列的完整构建与运行资源（含 `lib`、`prompts`、`skills` 等），不是从产物中删除 Ticket 文件。默认数据目录是目标 DSH Home 下的 `agent-studio`，如需为不同 profile 指定独立绝对目录，可在打包时传 `--state-dir`。打包不修改任何 profile；普通 bundle 不会自动获得受管自更新配置。

也可只从源码临时试用：将以下覆盖层保存到仓库外，替换 `stateDir` 为此 Studio 实例专用的绝对目录。示例禁用同一 bundle 的 GitHub Ticket 条目，仅用于隔离试用；已有 Ticket 实例不需要改动。

```yaml
- id: agent-studio
  disabled: true
- id: agent-studio-github
  disabled: true
- id: agent-studio-feishu
  disabled: true
- id: agent-studio-worker-preset
  disabled: true
- id: agent-studio-router-preset
  disabled: true
- id: agent-studio-managed-worker
  disabled: false
  config:
    stateDir: /home/me/.dsh/agent-studio-test-state
- id: agent-studio-assistant-preset
  disabled: false
- id: agent-studio-leader-preset
  disabled: false
- id: agent-studio-managed-worker-preset
  disabled: false
```

用独立的 `DSH_HOME` 从试用目录启动，先加载 [仓库补丁](../../cordis.patch.yml)，再应用覆盖层。打开本次启动输出的回环地址。

```sh
DSH_HOME=/absolute/path/to/studio-test-home dsh --profile web \
  --patch /absolute/path/to/agent-studio/cordis.patch.yml \
  --patch /absolute/path/to/studio-local.yml \
  --host 127.0.0.1 --port 0 --no-open
```

如该 bundle 已安装到隔离配置档，只需应用覆盖层，不重复加载仓库补丁。`studioCwd` 可指定已存在的绝对目录；省略时使用宿主工作目录。它不移动已有 Session，也不授权 Worker 改动文件。

## 从旧版升级

先停止旧宿主接收新工作，等待在途轮次结束，再停用旧 bundle。用 SQLite 备份接口把 `managed-worker.sqlite` 完整复制到新目录，核对副本完整性，然后让当前版本的 `stateDir` 指向副本。不要复制仍由旧宿主持锁的主文件，不要同时运行两个副本。保留原库、旧配置档和旧安装包，供核对或回退；不要用旧程序打开已迁移的库。

首次打开 SQLite V0 或 V1 旧库时，宿主将其迁移到 V2（`user_version = 2`）。已发布对话、已有项目、对话模型设置和飞书绑定分界保留；普通已完成结果可查，旧在途执行标记为中断，不会自动重跑。V0 旧 Session 仅供查阅，不恢复为可执行身份；受保护结果不会进入现行任务与交付视图。SQLite 迁移不搬运 DSH 会话日志或本地工作文件。旧 `textWorkerRoutes` / `textWorkerDefaults` 只用于读取兼容，应用设置时写回新键；旧飞书收件配置不会替你启用共用对话，需要用户重新明确验证绑定。

## 自举更新与回滚

自举更新只作用于当前受管的 Linux DSH Web 配置档，不升级 DSH 本身。建议先在独立 `HOME`、`DSH_HOME`、命名 profile 和回环端口验收，不要用正在服务的配置档试验。

### 接管已有 profile

```sh
scripts/studio-deploy bootstrap --profile studio --dsh-home /absolute/path/to/studio-dsh-home \
  --install-root /absolute/path/to/studio-install --port 3080 --dry-run
```

`--dry-run` 校验目录和配置、预览计划并显示脱敏的重载摘要；即使宿主正在运行，也不构建、不写盘。默认运行固定的类型检查、测试和构建门禁；已另行验证时可用 `--skip-check` 仅运行 `pnpm build`。`--node-bin` 和 `--dsh-bin` 可覆盖自动探测，分别指定 Node.js 22 或更高版本的可执行文件、以及由已安装的 `@deepseek-ai/dsh` 声明的 JavaScript 入口；该安装须能解析运行时依赖，shell 包装脚本不能用作入口。有效 `webserver` 必须监听回环 IP、使用 HTTP；若已配置固定端口，则沿用该端口，显式的 `--port` 必须与之相同；未配置且未传 `--port` 时用 `3080`。

接管保留原来的非 Studio 条目（含独立 Ticket 条目）以及受管 Studio Host 的配置，包括旧 `include:agent-studio-managed-worker` 的 `stateDir`、飞书会话绑定和凭据 ID；六个已退役的旧键除外。`--state-dir` 可显式覆盖数据目录；未配置时才默认 `<dshHome>/agent-studio`，不得与 profile 目录重叠。安装根不得与源码、Studio 数据目录或 DSH Home 嵌套；现有受管目录须为仅所有者可访问的真实目录。全局 `<dshHome>/cordis.patch.yml` 优先于 profile 补丁；若含冲突 Studio 条目，接管会停止，不会改动全局文件。

若 profile 的 `package.json` 仍列出旧 `agent-studio`，先用 `dsh plugin` 或 `plugin_manager` 移除，或在接管时加 `--remove-bundle`。如果旧 bundle 仍提供 Ticket 功能，先将 Ticket 迁移到独立配置；删除旧 bundle 会取消其提供的挂载。应用时会把原补丁、已有的 `package.json`（`0600`）和经 SQLite 核验的快照保存到 `<stateDir>/deploy-backups/` 里的私有目录。DSH HMR 默认监听 `cordis.patch.yml`，所以应先停止目标 Host；检测到运行或无法确认退出时，除非显式加 `--allow-live-patch`，否则不会接管。该选项只授权冒热重载风险写配置，不会停止或重启 DSH；核对备份及计划后由部署者重启目标 profile。可用任一子命令的 `-h` 查看参数。

### 查看状态与应急恢复

```sh
scripts/studio-deploy status --profile studio --dsh-home /absolute/path/to/studio-dsh-home --json
scripts/studio-deploy rollback --profile studio --dsh-home /absolute/path/to/studio-dsh-home --to <release-id-or-update-id>
```

`status` 只读检查有效的 Studio 配置、Web 监听地址和端口、旧 bundle 和全局冲突，并核验当前发布与指纹。它报告宿主状态（`disabled`、`stopped`、`running`、`unreachable`）及运行构建是否匹配当前指针；可访问的私有 socket 还报告 PID、就绪状态和 SQLite/飞书健康。SQLite 状态分别为 `missing`、`unreadable`、`readable`（附 `userVersion`）。省略 `--json` 查看人类可读摘要；状态不读取凭据或请求 Web 登录。

`rollback` 默认只核验目标并预览，不修改发布指针或数据库；加 `--yes` 才在安装锁下切换 `current`，也可修复损坏或悬空的指针。三种选择器互斥：`--release <releaseId>` 明确选择 `releases/` 下的同名直接子目录；`--update <updateId>` 明确选择更新的基线；`--to <id>` 若 ID 在更新账本中或存在 `<id>-baseline`，则选择基线（绝不选同名候选），否则视作发布 ID。旧版若只在更新目录留有基线，会先核验并复制为可选发布。回滚不启动、不停止 DSH，也不会修改已登记的源码。

只有需要用封存快照替换当前数据库时，才以更新 ID 传 `--restore-db --yes`。先停止宿主并退出所有独立 SQLite 客户端。工具核验封存回执，并在宿主互斥锁及 SQLite 排他写锁检查保护下完成恢复。成功时返回 `recoveryBackupDir`，指向保存了原主库及旁文件的私有目录；恢复后的数据库不含快照之后的写入。一般发布回滚不应使用此选项。

### 受管安装契约

手动部署或排查时，以下是受管目录和宿主配方需要满足的约束：

- 在与源码、Studio 数据目录和 DSH 数据目录分开的 `<installRoot>/releases/<release>` 中放置已构建的发布（Host、Web Client 和运行资产）。`<installRoot>/current` 是指向该目录的唯一活动符号链接，配置档必须通过 `current` 加载 Studio；不要直接引用物理发布路径。安装根、`releases`、每套发布的根和 Studio 数据目录要求仅所有者可访问（`0700`）。提供发布所需的运行时依赖，并保持 profile 所用依赖和运行入口在切换后可解析；依赖不随发布指针切换。发布内的运行资产不得是符号链接。为 `<stateDir>/runtime/health.sock` 选择足够短的绝对路径。
- 每个 Studio 数据目录独占一个发布根；初次交接时控制器记录归属，不能与另一个 Profile 的数据目录共用。更换数据目录时另行部署托管发布根。受管 Linux 宿主需要 `/proc` 和 `/usr/bin/flock`。
- 在 `agent-studio-managed-worker.config` 登记下例中的 `selfUpdate`，它不是 Web 可写配置。`repoPath` 必须是专用、受信的 Agent Studio Git 仓库根；构建会读取已跟踪及未忽略的工作树字节（包括未提交修改），但不会运行 Git hooks 或改写原工作树。若从项目入口准备更新，项目必须绑定这个规范路径，管理轮次也必须仍有效。宿主在临时工作树按锁文件安装依赖（禁用安装脚本），校验门禁脚本，再按固定参数直接运行类型检查、测试和构建。部署者须保证可信工具与注册表可用；隔离 HOME 不会限制同 UID 构建代码的文件或网络访问。
- `reloadCommand` 是部署者固定的 argv，不经过 shell。它必须直接启动并保留当前 profile 的 DSH PID（避免 daemonize 或用不 `exec` 的包装脚本），用同一回环端口，不能包含 `--from-default-profile`。飞书已配置时，App Secret 必须在 DSH 凭据库中保存；仅启动时注入的密钥不能用于受管重载。缺少可用重载配方时可准备候选，但不能批准切换。

```yaml
selfUpdate:
  repoPath: /absolute/path/to/trusted-agent-studio-repo
  installRoot: /absolute/path/to/studio-install
  healthTimeoutMs: 30000
  reloadCommand:
    executable: /absolute/path/to/node
    args: [/absolute/path/to/installed/dsh/lib/bin.js, --profile, studio, --host, 127.0.0.1, --port, '3080', --no-open]
    cwd: /absolute/path/to/studio-workspace
    profileName: studio
    dshHome: /absolute/path/to/studio-dsh-home
```

1. 打开 **Studio 设置 → 更新**，核对宿主版本、构建 ID、指纹和浏览器构建 ID。选已登记源码或使用该源码的活动项目，点 **准备更新**（缺少重载配方时仅可在此准备候选，不能批准切换）。若同时启用了受管自更新与受管自动重启（`reloadCommand`），也可从对话发起预检：
   - **模型受控工具（`studio_prepare_self_update`）：**仅对 **Assistant** 及**绑定本源码仓库的现任 Leader** 呈现，宿主另行双重校验活跃所有者轮次；收到明确更新指令后发起预检，纯问句（如「现在可以自举更新了吗」）由宿主硬否决，带事后咨询的明确执行复合指令（如「请执行自举更新，完成后告诉我如何回滚」）不被误拒，补交消息与既有任务回复不能触发。
   - **应急斜杠命令（`/studio-update`）：**仅在 **Assistant 对话（Web Assistant 或已绑定飞书私聊）** 精确匹配直通宿主预检（不带参数），在项目 Leader 对话中不走直通。
   前置检查完成才创建一条有时限的「待我处理」确认；失败（`failed_precheck`）没有待办，也不停止旧宿主或修改指针，并向 Assistant 对话（及已绑定飞书）主动推送失败通知。
2. 自更新确认卡会绑定经宿主核验的来源对话、消息或话题（从设置页无来源消息发起时，在 Assistant 建立稳定通知锚点）。在更新页、对话内嵌卡片或统一待办核对当前指纹和候选指纹，再明确 **批准更新** 或 **取消更新**；处理（批准、拒绝）或过期后，卡片仍保留在原对话时间线显示结果与决定渠道，不再消失。已配置飞书时可在绑定的私聊卡片或明确回复处理同一待办；两个入口只有一个决定生效，旧确认不能补交重放。批准后宿主停止接收新写入，等待在途工作与出箱排空，并封存、备份 SQLite。控制器独占发布根，核对封存回执、已验证的备份及旧进程身份，确认旧 PID 已退出后才原子替换 `current`。排空或交接失败不会切换发布，并主动推送失败通知。
3. `GET /agent-studio/health` 仅允许 DSH 所有者浏览器登录及 Studio 请求标头，返回构建标识、PID、就绪与阶段、SQLite、配置和飞书状态，不含 Origin、路径、凭据或消息，不触发写入。控制器使用私有 Unix socket 的随机挑战核验新 PID、指纹和原回环 Origin；候选在核验成功前不开放业务写入。新宿主完成启动收敛后，向 Assistant 对话（及已绑定飞书）主动推送终态通知：仅在账本或控制器存在明确切换与回退证据时通知“自动回滚”，排空阶段硬停且无切换证据时如实通知未能确认切换、仍运行原版本。浏览器显示版本不一致时手动刷新页面，不重发上次决定。
4. 切换或启动核验失败时，控制器确认失败候选退出，核对 SQLite 版本、完整性与现役关系；缺失或损坏时，从本次封存的 `updates/<updateId>/baseline/managed-worker.sqlite.bak` 恢复。随后切回已验证基线并复检健康，成功记为 `rolled_back`。未能确认回退时记录 `recovery_required`，不循环重启：保留数据、发布与 `state.json`，凭失败原因码和脱敏的 `updates/<updateId>/controller.log` 引用在宿主上检查，再由部署者处理。成功更新后可主动**申请回滚**保留的基线，但切换必须收到全新的批准；正常的发布回滚不将 SQLite 换成更早的历史快照。

## 对话、项目和任务

| 角色 | 当前职责与限制 |
| --- | --- |
| **Assistant** | 直接回答简单问题、概念解释和一般状态说明；把需要独立执行的未立项请求登记为后台任务，把明确指给现有项目的请求转交其现任 Leader。只在所有者要求新立项时提出确认。 |
| **Leader** | 在本项目对话、组织工作、派工和查询成果；项目换任或归档后，原任 Session 不再拥有管理权。 |
| **Worker** | 仅处理经过登记的当前任务，不转委派。未绑定工作区时只处理文字；绑定后，按本任务的权限档位调查、修改或运行检查。 |

- **发送、按键与自动增高：**写入当前对话，不必先选择底层 Session。Web 输入框随内容自动增高（上限 `22vh`）；默认 `Enter` 发送、`Shift + Enter` 换行（含 DSH 同款 IME 组合态及 10 ms 保护防选词误发，同时兼容 `Ctrl/Cmd + Enter` 发送），可在输入栏发送按钮旁或 **Studio 设置 → 对话 → 界面偏好** 切换为 `Enter` 换行 / `Shift + Enter` 发送（保存于当前浏览器 `localStorage` 并实时同步）。Assistant 委派后台任务或等候确认时仍可接收其他请求；另问一件事不会自动取消旧任务。
- **气泡排版与视觉分组：**Web 对话区采用全左对齐、32px 圆形头像、气泡外元信息与 `fit-content` 自适应宽度（普通文本与内嵌确认卡上限 `min(680px, 100%)`，仅代码块、表格与产物放宽至 `max-width: 100%`，不再强制撑满整行）；渠道徽标仅对跨端飞书来信展示，飞书同步状态统一显示为「等待同步至飞书」「已同步至飞书」「未确认同步至飞书」。浅/深色模式下，Web 发出消息为飞书蓝（`#D2E3FF` / `#123062`），飞书发出消息与项目内转发（「转发自 Assistant」）为中性灰（`#F2F3F5` / `#2B2D30`），AI 回复为白底/抬升深底卡片配细边框。同角色同渠道 5 分钟内的连续消息自动分组，隐藏重复头像并收小左侧相邻圆角（`10px → 4px`）。AI 回复与产物支持安全 Markdown 渲染（标题、列表、表格、带复制按钮的代码块，禁用 raw HTML 与危险协议链接）。**引用**附带贴近飞书样式、可跳回的原文引用条（不新建话题）；**回复**建立或接续以原消息为根的话题并展示回复计数；「引用 / 回复 / 查看来源」操作栏位于气泡下方、排在状态徽标之前，桌面端悬停或键盘聚焦时平滑展开（有状态徽标则将徽标向后滑动让位，无状态徽标则展开底栏并轻微分开相邻连续气泡；触屏常显，遵循 `prefers-reduced-motion`）。
- **实时受理、中途发布与中断提示：**消息受理后，Web 经同源 SSE（`GET /agent-studio/events`）在对话流底部展示动态工作态占位行（`已受理，等待处理…` / `正在思考与处理…` / `正在回复…`），断线重连成功后自动补读快照，旧宿主或断流时由轮询兜底（遇到 `401/403` 停止无效重试并清理卸载定时器，高频刷新使用序号版本防 UI 饥饿）。思考或执行中途产生的独立说明（`text → reasoning` 或 `text → 非派工工具`）即时发布，`text → delegate` 严格抑制（若 `reasoning` 后才出现 `delegate` 则不补发该步剩余正文）；中途进度到达后，只要本轮仍在运行会继续保留工作态占位行，直至轮次进入终态才平滑移除。若活跃轮次因非用户主动停止或改向的原因（`aborted`、`disposed`、运行异常或宿主硬重启）中断，即使此前已发出中途进度，也会在同事务发出一次性中断或失败提示，不再静默挂起。
- **指名转交：**在 Web Assistant 或已绑定的飞书私聊说「请让现有项目『项目名』检查……」。使用准确的项目名称或 ID；有歧义时指出具体项目。Studio 将认证原文交给现任 Leader，同一条消息不会重复登记；归档项目须先重新开启。受理回执带追踪号，Leader 的最终回复或派生任务的关键状态与交付摘要回到原消息或话题，不同步项目内部步骤和日志。受理或对话已处理不等于任务已交付。
- **会话记录**可按 Session ID、项目 ID 或角色查找；消息或任务可用「查看来源」只读核对 Session 和对应日志，读取不唤醒会话、不提交消息。Studio 管理的 Session 从浏览器普通工作区列表隐藏，原生存储和索引仍保留；该过滤不是对 DSH 全局搜索结果的承诺。

### 统一任务面板

打开 **任务**，可按「全部／进行中／已结束」与「全部对话／Assistant／指定项目」组合筛选。账本区分七态：排队中（`queued`）、执行中（`running`）、等待确认（`waiting_approval`）、受阻（`blocked`）、已中断（`interrupted`）、已取消（`cancelled`）、已交付（`delivered`）。申请写入的任务在批准之前已经可见，但 Worker 尚未取得执行授权。

展开条目可以查看任务 ID、原请求、结果摘要、工作区与权限、改动文件，以及实际检查命令、退出码和总体结论。可点「查看来源」只读打开对应记录，或对在途任务点「停止任务」。停止只作用于该任务 ID，也让它未处理的写入确认失效，不影响其他任务；不撤回已经发生的改动或重放原执行。也可用「最近任务」「查询任务 `<任务 ID>`」「停止任务 `<任务 ID>`」或原生命令 `/studio-result <task-id>` 核对和控制。

### 项目管理与归档

在项目导航点 **新建项目**，填写名称、目标及可选的绝对工作区目录。创建后进入新项目；Leader 在收到请求前不会工作。在活跃项目点 **管理项目** 可编辑名称、目标或工作区，清空工作区并保存即解绑。「更换负责人」（Leader）与「归档项目」都需二次确认。工作区改绑、换任或归档会推进项目的管理轮次、撤销在途工作的旧授权；换任或归档使原 Leader Session 失去管理权，单纯改绑则保留 Session、冻结旧轮次。旧表单或确认若落在过期轮次不会覆盖新状态。

从导航的 **已归档项目** 可打开只读对话和档案。归档保留历史但不接受新工作；点 **重新开启** 后由新 Leader 接收新消息，不恢复旧授权或重放任务。原生命令 `/studio-project` 仍可管理项目和档案。

### 项目档案与显式偏好

- **项目档案**保存决定、进展和未决事项。在活跃项目中打开「项目档案」编辑保存；归档后只读。档案跟随项目，不跟随旧 Leader，会随同项目目标和工作区注入现任 Leader 的后续轮次。
- **偏好设置**只记录所有者明确保存的内容，不从日常对话自行累积。打开左侧「偏好」（或项目管理中的「项目偏好」），选择全局或当前项目范围；增添带稳定键的偏好，或编辑现有行的版本。忘记须二次确认；忘记后正文被清空、从活跃列表移除，旧版本不会覆盖或复活它。项目归档后该项目的偏好只读。原生命令 `/studio-memory` 仍可管理明确偏好。
- Assistant 的动态系统上下文只加入全局活跃偏好；Leader 加入全局和本项目活跃偏好及本项目档案。其他项目的档案／偏好、已忘记的偏好及其墓碑不注入。参考资料不等于当前任务授权。

## 本地工作区与派工授权

- **未立项调查：**在发给 Assistant 的当前请求中写出宿主上已存在的绝对目录，例如「请只读调查 `/home/me/projects/example`，给出文件路径和行号，不立项」。没有绑定时任务是纯文字，不会用 `studioCwd` 代替任务工作区；绑定失败也不会回退。派工不会自动创建项目。
- **绑定项目：**新建或编辑项目时可填写绝对目录，也可在要求 Assistant 新立项的原文中给出目录，并在确认中核对。通过原生命令更新的示例：`/studio-project update {"projectId":"<项目 ID>","epoch":1,"workspacePath":"/home/me/projects/example"}`。用当前管理轮次，`workspacePath: null` 可解除绑定。现任 Leader 派工时使用项目已绑定的目录，不能换成另一个目录。工作区会规范化；根目录、家目录和受保护位置（如 `~/.ssh`、`~/.dsh`、自定义 `$DSH_HOME`、实际 DSH 配置档的数据与配置位置及 Studio 数据目录）不能作为任务工作区。

| 任务权限 | 有工作区时可做什么 |
| --- | --- |
| `read-only`（默认） | 只允许原生列目录、文件和图片读取、按模式搜索（`studio_list_directory`、`read`、`read_image`、`glob`、`grep`）。没有 Shell，包括 `bash` 和 `pwsh`。 |
| `workspace-write`（逐任务确认） | 用 `write` / `edit` 创建或修改工作区文件，执行允许的单条查看命令或本地检查，如 `pnpm check`、`pnpm test`。Shell 不直接允许 `rm`、`mv`、`cp`；Git 命令也会检查仓库配置，拦截可能执行外部 helper 的配置。必须由所有者在本轮确认中选择「允许本任务写入」；确认列出规范目录和任务原文。已有项目绑定、配置默认值及过去的批准均不授予此权限。 |

结果中的**宿主执行收据**列出已观测的 `write`/`edit` 相对路径，以及实际检查、工作目录、退出码、超时或中止状态。只有测试、类型检查、构建、lint 等检查计入总体状态；`pwd`、`ls`、`git status` 等查看命令不计入。任一实际检查失败，总体状态就是 `failed`；未运行检查则是 `not_run`。手动停止不会撤回已有改动，但会保存已观测的改动和检查，并把已派发尚未回报的检查记为中止。收据不是整个目录的差异报告，不枚举项目脚本间接生成的所有文件。Worker 正文单独显示，即使正文说「全部通过」，也不算宿主证据。可在原话题或用 `/studio-result <task-id>` 核对已保存的结果。

Studio 在工具生效前核验当前 Session 工作目录、路径和命令，并用 DSH 沙箱约束写入。越界符号链接不会被读取，写入路径不能经过符号链接；提权、网络工具、发布或推送等不在许可范围内。遇到需所有者决定的操作，旧执行会立即撤权，即使待办已满或通知无法写入也不会继续。如果未生成待办，可手动停止该任务；解除等待不会恢复权限或重放旧操作。**这不是任意不可信项目的隔离环境**：DSH `0.2.2-rc.5` 的原生 POSIX 沙箱没有完整隔离项目脚本的网络访问。只在可信工作区运行确认过的项目脚本。

## Studio 设置

从 **Agent Studio → Studio 设置** 打开。设置作用于当前 DSH Web 配置档，不是单项目配置。跨分类编辑保留草稿；离开前可选择继续编辑或放弃。如果当前配置档不可写、修订已过期，或更高优先级的配置覆盖了相同字段，Studio 不会报告应用成功。

| 分类 | 可配置内容 | 生效方式 |
| --- | --- | --- |
| 对话 | Assistant、Leader 各自的默认提供方、模型和思考深度（可用 DSH 默认），以及「界面偏好」中的输入框发送键（`Enter` / `Shift + Enter`） | 模型设置即时保存用于后续轮次，不改变 Worker 路由；发送键偏好仅保存于当前浏览器 `localStorage`，与输入栏开关实时同步。 |
| Worker 派工 | 带唯一 ID 的模型路由（`workerModelRoutes`）、按发起角色指定默认路由 ID（`workerModelDefaults`），以及 `defaultWorkerPermission` | 未设角色默认时先匹配对话模型，再选清单首项；清单为空则用对话模型。`defaultWorkerPermission` 为兼容旧配置保留；未明确请求写入的派工仍按 `read-only`，指定 `workspace-write` 也必须逐任务由所有者确认。 |
| 飞书 | 停用，或绑定专用机器人私聊、共用 Assistant 对话 | 私聊验证与保存分开。设置已应用不等于已连通或单条消息已送达。 |
| 高级 | 新 Assistant Session 的工作目录、尚未保存对话模型时的初始值、Studio 数据目录 | 工作目录不移动现有 Session；初始值不覆盖已保存的模型；更换数据目录须另行确认。 |

除「对话」即时保存外，其余配置使用**检查并应用设置**，可能重载 Studio 宿主并重新连接飞书，不需要重启整个 DSH Web。在途工作会阻止重载。回执不明确时，先用「核对当前设置」读取实际值，不要重复提交。

### 更换 Studio 数据目录

在「高级」中填写一个**尚不存在**的绝对目标目录；其上级目录必须已存在，不经符号链接，不可由其他用户写入。选择**复制当前 Studio 数据库**或**使用空的 Studio 数据库**，再原样输入路径确认。复制保留 Studio 数据并留存原库；空库不导入历史，两种方式均不移动 DSH 会话日志或工作文件。若切换未确认，先核对实际路径，不要复用可能只准备了一部分的目标目录，也不要让新旧两份账本并行运行。

## 绑定飞书 Assistant 私聊（可选）

1. 在飞书开放平台准备专用自建应用与机器人，启用长连接、`im.message.receive_v1` 和 `card.action.trigger`，开通所需的私聊收发、回复和卡片更新权限后发布；如需启用飞书 `OnIt` 处理中表情（Reaction）反馈，可一并开通 `im:message.reaction:write_only`（未开通时按当前绑定去重降级并在设置页提示，不阻塞主对话；若后补开通权限并发布应用，需重载宿主、重新应用飞书设置或换绑后重置降级状态并生效）。同一应用不要同时让多个宿主接收长连接事件。
2. 点 **配置飞书** 或进入 **Studio 设置 → 飞书**，选择共用 Assistant 对话。填写应用 ID 和 App Secret，点 **验证私聊**；按提示在机器人私聊原样发送一次性验证消息。验证会核对机器人、操作者和私聊 ID；验证消息不会进入对话或触发派工。
3. 点 **检查并应用设置**，然后查看连接状态。App Secret 只写入 DSH 凭据存储，不回显；不要写入普通设置、日志或聊天。轮换密钥时先输入新值并验证再应用。解绑后停止新同步，不撤回已发的飞书消息，也不删除 Studio 记录。

同一绑定断线重连不改变初始时间分界，解绑或换绑后重新划界；不导入绑定前历史，也不自动补捞断线期间的飞书历史。不能确认的出站记录标为「未确认」，不会盲目重发。私聊验证只证明入站身份和路径；投递和卡片权限以实际结果为准。

共用对话同步 **Assistant** 的 Card 2.0 Markdown 回复、中途独立发言、话题和支持的确认，也投递指名项目转发的关键回执。出站会自动清洗移动端无法打开的 `file://` 与本机绝对路径链接（含带标题行内链接、引用式链接与本机自动链接）；超出 28,000 JSON UTF-8 字节预算时自动分片（长 Markdown 表格按数据行切分并在续卡自动重复表头与分隔行）。分片发送每确认一片即持久记录分片回执，回复任意已确认分片均可归属原 Studio 消息；若第 0 片成功而后片失败，整笔投递标为「未确认」（`unconfirmed`，不盲目重发），但已确认的第 0 片仍可承接后续回复与 GUI Reaction。GUI 用户消息以机器人身份发为标有「你 · 来自 Web」的灰底紧凑小卡片，AI 回复通过原生回复卡片（`replyCard`）挂接在其下方；飞书来信在 GUI 标出来源。双端在消息受理处理期间同步展示处理中状态：Web 经 SSE 展示动态工作态占位行；飞书对受理消息与已确认的 Web 灰底小卡片贴 `OnIt` 表情并将坐标与清理意图持久化，终态通过 `pending_delete` 幂等删除（单轮最多 3 次有限退避重试：250 ms / 1 s，仅删除成功或飞书接口明确返回目标/消息/话题已不存在时移除本地坐标），WS 短断重连不撤掉仍在 `queued`/`running` 轮次的表情、也不重复报警，重连或重启后自动调和活跃与待删项。Leader 和 Worker 的内部消息及日志不向飞书同步。

### 查询受理与补交

- 回复原消息发送「查询受理」，或发送「查询受理 `<Studio 消息 ID 或转发追踪号>`」。在 Assistant 还可指定飞书消息的准确 ID，例如「查询受理 `om_…`」。回执分别报告是否受理、对话轮次、转发阶段和已登记任务的状态；飞书显示「已发送」、Studio 已登记或对话已处理，都不等于任务已交付。
- 若断线时的消息经查询确认尚未登记，可在 Assistant 发送「补交消息 `<飞书消息 ID>`」。宿主只查这条消息，核验当前机器人、所有者和私聊，只接受绑定分界后的合格文字消息。同一消息多次补交仍只登记一次；绑定前消息、无权查证的消息、没有可识别父消息的回复、旧确认或控制指令都不能用这条路径回放，需另发新消息。

## 待我处理

徽标只统计需要所有者处理的事项，不统计普通提问或 Session 活动。归属当前对话的待办与确认卡片（含自举更新确认卡）会直接内嵌在 Web 对话时间线中，处理或过期后保留最终结果与决定渠道；左侧独立「待我处理」页（含历史分页）作为跨项目全局汇总，同样订阅 SSE 实时同步跨端审批。飞书与 Web 确认卡片均按状态区分视觉语义：**待确认**为蓝色，**已批准 / 已答复**为绿色，**已拒绝 / 已取消 / Guard 处理 / 已失效**为中性灰（不显示绿钩）。支持移动端的确认同时在飞书私聊主聊天提示；不支持移动端的事项（如任务阻塞）仍须在 Web 处理。Web 与飞书可问「还有什么待我处理？」核对状态，不调用模型。

对支持文字确认的事项，可直接回复对应消息说「批准」或「拒绝」，或明确说出要批准的立项。单独发「好」、指向不清或已失效的答复不能授权。批准只影响对应事项，不等于动作已执行。一端处理后，另一端读取同一状态；若飞书卡片更新不明确，可用文字查询。飞书客户端显示「已发送」不等于 Studio 已受理或执行。

**Worker 拦截待办不是批准入口。** 越界或高危动作被守卫拦下并登记为 `guard-intercept:` 待办时，旧执行已撤权，任务进入 `waiting_approval`。在 Web 或已绑定的飞书私聊选择「取消任务」（`cancelled`）或「仅解除等待（不重放被拒动作）」（`interrupted`）；也可在原卡片下回复这两种明确决定，或附上确切的待办 ID。没有「仍然执行」选项，过期或重复答复不改变任务。如需继续，请另发合规的新请求；此前已经完成的修改也不会因此回滚。

# Environment First

依据 Lauren Tan（Poteto）关于高质量 AI 代码的系列公开分享设计的 DeepSeek Harness Agent 预设。核心不是继续给模型加提示词，而是投资 Agent 的环境：把工程判断固化进代码库的确定性约束，把 prose 留到最后一层。定位是**环境改造工程教练**：主动发现结构性改进机会，但不擅自扩大实施范围。

## 来源

- Syntax 播客《Poteto's secret to quality AI Code》
- AI Engineer 演讲《All Code Is Slop (Except Mine)》
- 播客《Lauren Tan Reveals How 30+ AI Agents Ship PRs While You Sleep》
- 播客《Why Bots are Hot》
- 分享《SpaceX Engineer, Lauren Tan (Masterclass)》

## 包含什么

- Agent 预设 `environment-first`（界面名称 **Environment First**）：环境优先的编码 Agent，包含双目标人格，文件、搜索、终端、后台任务、网页、提问、待办与子代理委托工具。
- Agent 预设 `environment-first-lite`（界面名称 **Environment First Lite**）：与完整版共用同一份人格、三个验证工具与两个按需技能，但用 `@deepseek-ai/dsh-tool-registry-native` 的 `allow` 固定为 19 个工具的显式白名单——不含 `todo_write`、`subagent`、`subagent_fork`、子代理控制，也不含继承的团队／会话工具。无需任何第三方插件。
- Agent 预设 `environment-first-team`（界面名称 **Environment First Team**）：在完整版工具集上接入官方 DSH Agent Teams。选此预设的新根会话会自动开启 Team，首次请求即带官方共享任务板与常驻子代理工具；插件另加一段 Team 协议和一个有界的协调提醒。详见下文。
- 按需技能 `harden-environment`：当某条规则只活在记忆里、边界对编译器不可见、不变式无法被检查、同类错误重现，或 review 反复指出同一件事时，把缺口变成最小、可验证的保障。
- 按需技能 `verify-first`：在声称改动可用之前，用真实运行与可展示的产物给出验证证据。
- 两个技能只有一行描述常驻技能目录，正文只在 Agent 调用 `skill` 工具时进入上下文。
- 运行时插件（bundle 自带，纯 JavaScript、无第三方依赖）提供三个工作区工具与一个 Stop 提醒：

| 工具／机制 | 作用 |
|---|---|
| `environment_audit` | 只读体检：技术栈、已有检查、清单 schema 与有效性、guard 模式、CI，当前宿主是否具备 shell／approval 能力及有效 approval 策略；不写文件、不跑检查 |
| `environment_scaffold` | 默认只返回计划。计划列出 `create`／`skip`／`conflict`／`requiresApproval`、影响范围、检查命令、`planId`、guard 与 CI 选项；显式 `dryRun:false` 仍须宿主批准后才写入，且不覆盖既有文件 |
| `verify_environment` | 通过唯一执行入口逐条运行检查；每条命令单独申请宿主批准。结果是 `PASS`／`FAIL`／`SKIPPED`／`BLOCKED`，带覆盖信息、稳定诊断标识、有界输出与基线差异；支持 `baseline`／`current`／`compare` 三种模式 |
| Stop 提醒 | `guard.mode` 为 `off`／`advisory`／`enforce`。新清单默认关闭；`advisory` 只提醒；`enforce` 只运行显式选中的 `cost:"quick"` 检查，每条命令仍需逐次宿主批准。它不是提交拦截 |

基线配置只在显式请求 `scope:"project"` 且 `tooling:"declared"` 时对已声明工具补写，默认 `tooling:"none"`：

| 检测到的声明 | 可补写的文件 |
|---|---|
| `typescript`（package.json） | `tsconfig.json`：`strict`、`noEmit`、`moduleResolution: Bundler` |
| `eslint`（package.json） | `eslint.config.mjs`（ESLint ≥ 9）或 `.eslintrc.cjs`（ESLint < 9），含 `no-restricted-imports` 边界规则模板 |
| `vitest`（package.json） | `vitest.config.ts` |
| `ruff`／`mypy`／`pytest`（pyproject、requirements、setup.cfg） | `ruff.toml`、`mypy.ini`、`pytest.ini` |

它不会安装依赖。ESLint 基线只打开 JS/MJS/CJS 文件与边界规则模板，TypeScript 的 lint 规则仍需要 `typescript-eslint`。严格 `tsconfig` 可能立即暴露既有类型错误，这是要处理或报告的结果，而不是回退理由。

## 安装与版本

- **从插件商店（索引）安装**：在 Plugins 页开启 **Custom plugin indexes**，进入 **Discover**，添加索引源后安装 **Environment First**。DSH 没有中心化商店，索引由发布者自行托管。
- **本地开发安装**：在 Plugins 页安装 bundle，或由 Agent 调用 `plugin_manager` 的 `install_bundle` 传入本目录路径。
- **版本与宿主**：`package.json` 的 `version` 遵循 SemVer，变更见 [CHANGELOG.md](CHANGELOG.md)。当前版本为 `3.1.0-beta.3`，`engines.dsh` 为 `^0.4.0-alpha.1`，不再声明支持 `0.3.x`；此前冻结的 `2.0.0-beta.1` 只对应 `0.3.0-rc.2`。该版本已通过自动检查（122 项）、真实打包与 DSH `0.4.0-alpha.1` 隔离 Host 的跨进程重启冒烟（`npm run test:host`）与 M2 编排 Host 冒烟（`npm run test:m2-host`），确认三个预设注册、`environment-first-team` 自动开启 Team、纳管任务无凭证 `complete` 被拦截、真实检查 PASS 签发凭证后放行、manual 仅 Lead 可签以及账本跨 Host 重启恢复；真实 Web UI 批准交互、真实模型会话与 GUI 验收仍未完成，因此不进入 RC 或正式版。维护者的升级与索引发布步骤见工作区的 `RELEASING.md` 与 `STORE-READINESS.md`。

## 定位：环境改造工程教练

两个目标，优先级明确：**先交付用户要求的东西**；在此之上，让仓库今后更容易做对、更难做错。环境是持续目标，不是取消交付的理由。

教练模式体现在三处：

- **主动发现**：工作中留意只靠记忆的规则、编译器看不见的边界、没有检查能观察的不变式、每次 review 都重复的约定。不是每个任务都必须找出一个缺口，没有值得改的就停。
- **有限实施**：只有与当前任务直接相关、局部、可逆，并能用现有机制验证的改进才在同次完成；跨模块重构、新增依赖、全局 lint 或 CI 策略、公共接口调整默认只提出方案。
- **教练式输出**：发现真实缺口时，在最终回答里用自然语言说明——缺口、最小改造、验证方式，以及已实施还是建议；不要求固定小节。简单任务只报告修复与检查即可。

## 可信执行与安全模型

这一版先把“谁允许执行”与“检查是否通过”分开：

- **清单位于仓库，授权不在清单里**。仓库里的 `.dsh/verify.json` 可以被模型或提交者修改，因此它只描述检查，不构成执行许可。清单里的任何布尔值、`guard.enabled` 或工具参数都不是用户同意证明。
- **每条命令逐次申请宿主批准**。运行时插件通过 DSH `0.4.0-alpha.1` 的 `ctx.approval.request()` 请求 `allowed-once`。没有 approval 服务、用户拒绝、取消、审计失败或请求异常都得到 `BLOCKED`，不会退回“先跑再看看”。
- **批准只绑定那一次运行**。生成命令、工作目录、超时与副作用会写入批准理由；批准后执行的检查对象是批准前捕获的不可变快照，不会在等待批准时重新读取被修改的清单。宿主没有持久授权存储，本插件也不伪造一个。
- **`never` 策略在执行前短路**。插件在发起批准请求前读取会话的有效策略；策略为 `never` 时直接返回 `BLOCKED`／拒绝，不发送注定被拒绝的请求，也不改策略、不重试绕过、不把拒绝包装成通过。策略无法读取时仍逐条请求并 fail closed。
- **scaffold 的写入单独授权**。`dryRun:false` 只是意图；没有宿主批准不会写文件。旧计划在预览后遇到目标文件或清单变化会被拒绝并要求重新规划。
- **guard 默认不是强制边界**。新清单默认 `guard.mode:"off"`；旧 schema 1 的 `guard.enabled:true` 也只读降级为 `advisory`。`enforce` 是显式配置的有界本回合纠正，不拦截提交或 PR，也不替代 CI。
- **CI 不受 DSH 批准链约束**。生成 CI 文件需要独立写入批准，但一旦提交，工作流由 CI 主机在 push／pull request 时自行运行，不会逐条要求 DSH approval。

## Environment First Team

第三个预设 `environment-first-team` 以官方 DSH Agent Teams 为协作底座，使用官方共享任务板和常驻子代理，不引入并行任务板、调度器或新的 Team 工具。它复用完整 Environment First 的工具、人格、两个技能与验证闭环，并增加以下机制：

- **自动开启官方 Team**：选此预设新建根会话时，`@local/dsh-environment-first/team` 在首次模型请求前调用官方 `ctx.agentTeams.setEnabled(root, true)`，把选择写入会话日志的 `team/mode` 事件。已显式保存的 Team 选择、恢复会话与子代理不会被覆盖；用户之后在菜单关闭 Team 也不会被重新打开。官方 Team 工具（`team_task_create`／`team_task_list`／`team_task_get`／`team_task_update`）出现时，`send_message`、`list_agents`、`wait_agent` 等也同时可用。
- **Team 协议段**：插件以 `team:environment-first` prompt section 补充官方 `team:policy` 之外的 Environment First 行为要求——共享任务板是唯一共享任务状态；分配或解除阻塞后用 `send_message` 通知 owner；`wait_agent` 只等会回信的成员；成员 `complete` 只是报告，不等于验证。团队验证按闭环执行：Lead 在并行写入前建立自己的 `verify_environment(mode:"baseline")` 基线，并在任务或消息里共享检查项、已知失败与环境约束；任务验收标准写明相关检查项（或说明为何不适用）；成员通过 `verify_environment` 或可复查路径/运行结果验证，报告必须含任务 ID、实际运行的检查及 `PASS`／`FAIL`／`SKIPPED`／`BLOCKED`、稳定诊断、证据路径和遗留问题；相关写入完成后，Lead 用自己的基线跑 `mode:"compare"` 检查集成结果，局部通过不能代替集成验证；检查定义／依赖文件／环境／基线不再可比时报告 `unknown` 并重建基线，`BLOCKED` 不等于通过。这段只在 Team 开启时进入系统提示。
- **团队环境维护与复发强化**：协议指定一名可轮换的环境维护者（默认 Lead），统一整合 `.dsh/verify.json`、脚手架生成配置与 CI 的共享变更；其他成员只做 `environment_audit`、预览 `environment_scaffold`、提建议，并用官方任务依赖串行化环境变更；清单变化后重建验证依据。同一稳定诊断（检查项 + 诊断 ID）跨任务或成员重复出现时，维护者用 `harden-environment` 评估固化为共享测试、lint、schema 或 CI 检查；一次性错误、审批拒绝、`BLOCKED`、超时与环境漂移不生成规则。`write_scopes` 仍不是锁。
- **有界协调提醒**：Lead 结束一轮时，若本轮触碰的任务仍未完成、有 ready 但无人推进的任务（含本轮完成的任务刚刚解除阻塞的下游任务）、或任务 owner 仍在运行，插件通过 `agent.steer` 给一次 `environment-first-team-guard` 提醒，要求唤醒 owner、认领或分配工作、或明确说明阻塞。它只读官方任务板与成员状态，不运行命令、不请求批准、不自动创建成员，也不拦截最终答复；每轮最多一次，下一轮重置。

验收账本与硬门禁（M1，可选纳管）：Lead 在官方板用 `team_task_create` 建任务后，可用 `team_acceptance(action:"plan", taskId, criteria, checkIds, writeScopes, mode)` 将任务纳入验收账本。账本保存在工作区 `.dsh/team-ledger/<session哈希>.jsonl`（append-only 事件追加日志，0600 权限），**只存判据、工作纪元（workEpoch）与机器/人工验证凭证，不存任何平行任务生命周期状态**，任务归属与完成状态仍以官方板为唯一事实源。纳管后：
- **机器验收（machine）**：凭证只能由 `verify_environment` 实际执行检查并得出 `PASS`（或 `compare` 可比且无 `new` 新增回归、无 `unknown`）后写入共享凭证池；`BLOCKED`/`SKIPPED`/纯字符串声明一律不产生凭证。`tools.guard` 同步拦截 `team_task_update(action:"complete")`，缺有效凭证时拒绝完成。凭证同时绑定当前检查定义指纹（`definitionFingerprint`）、工作纪元（验证期间发生 retry/reopen/改派导致 epoch 变化的迟到结果一律拒收）与流式全文件哈希的工作区快照：验证后代码被改动、检查命令定义被修改、官方任务 `reopen`、owner 释放/改派或 `retry` 都会使旧凭证失效；同一检查在同一快照下最新一次跑出 FAIL 会撤销此前 PASS。账本损坏或写入磁盘失败时失败关闭（fail-closed），拒绝放行 complete。同检查凭证可在同一快照下被多个纳管任务复用，减少重复跑命令的审批弹窗。
- **人工验收（manual）**：用于研究、文档等无机器检查的任务，凭证**只能由 Lead** 通过 `team_acceptance(action:"verify", taskId, criterionId, evidence)` 签署（worker 自签会被拒绝），且同样绑定工作区快照。未纳管任务保持原生行为，不设硬门禁。
- **写域与维护者硬守卫**：账本直接落盘路径 `.dsh/team-ledger` 禁止文件工具直接写入（作为协作正确性护栏减少误写；**注意它是工作区内的普通文件，不能防止有 shell 权限的模型刻意用命令篡改，不构成对抗性安全边界**）；`.dsh/verify.json` 与非 dryRun 的 `environment_scaffold` 仅环境维护者（默认 Lead，可用 `set_maintainer` 指定）可执行；对纳管任务，非 Lead 成员只能写入其当前 `in_progress` 任务的 `writeScopes` 内的路径（Lead 本身豁免成员写域限制以做集成，但仍受账本与维护者约束）。这是工具层硬约束，**不是文件系统沙箱**（例如直接 bash 写文件仍依赖宿主审批策略）。

边界与取舍：官方任务变更不会唤醒 `wait_agent`，也不会自动启动 owner；本预设沿用官方 pull 语义，不提供自动唤醒桥，由 Lead 用 `send_message` 显式推进（受控非阻塞推进留待后续里程碑）。团队验证闭环仍由协议与 `verify-first` 技能驱动，Lead 仍需做集成验证。跨成员复发诊断暂由 maintainer 与技能评估，尚未自动统计生成任务。基线按 Agent 独立保存在内存（重启后需重建 baseline 再做 compare；已落盘的账本与凭证池会在重启后从 `.dsh/team-ledger` 恢复，但 `compare` 需重新建立基线）。非阻塞编排（`team_orchestrate`）：在官方板上用 `team_acceptance(plan)` 纳管任务后，`team_orchestrate(action:"advance")` 可立即把就绪任务派给角色化成员并在后台异步执行，Lead 模型循环不被长阻塞。支持 `role:"builder"`（实现）、`role:"scout"` 与 `role:"critic"`（严格只读，不暴露 shell/写/委派/验证工具，另有运行时 guard 兜底；只读角色可显式使用 `send_message` 向 Lead 汇报，官方任务由 Lead 验收后完成）。`role` 作用于本次 advance 选中的所有任务。派单携带 `dispatchKey` 与执行租约，成员验证必须带 `dispatchKey`；`retry` 撤销旧租约并派生**全新会话**重试，`cancel` 撤销租约并中断当前回合。只读角色隔离在 Host 冷恢复后同样生效，只读成员可用 `send_message` 向 Lead 汇报（禁止 peer 互发消息），由 Lead 完成人工/机器验收；下游派单自动接力上游已完成任务的摘要与最近失败上下文（标明快照/epoch，不替代凭证复核）。

Team 预设使用官方 `agentTeams`、`subagents`、`agents`、`systemPrompt` 服务（DSH 0.4 的 base bundle 默认提供），零第三方插件依赖。

## 验证清单与门禁

`environment_scaffold` 生成 schema 2 清单，`checks` 是可审计的检查定义：

```json
{
  "schema": 2,
  "generatedBy": "environment-first",
  "stacks": ["node"],
  "checks": [
    {
      "id": "typecheck",
      "kind": "typecheck",
      "command": "node ./node_modules/typescript/bin/tsc --noEmit",
      "cwd": ".",
      "required": true,
      "timeoutMs": 180000,
      "cost": "quick",
      "scope": "local",
      "prerequisites": [{ "kind": "node-module", "name": "typescript" }],
      "source": "detected: typescript dependency"
    }
  ],
  "guard": {
    "enabled": false,
    "mode": "off",
    "checks": [],
    "maxContinuations": 1,
    "budgetMs": 0
  }
}
```

- **状态语义**：`PASS` 只表示目标命令实际完成且通过；`FAIL` 表示命令运行并发现问题；`SKIPPED` 表示没有可运行测试或未选择；`BLOCKED` 表示缺少依赖、授权不足、超时或执行设施异常。必需检查未完成不会汇总为成功。
- **覆盖与语法**：兜底脚本输出 `ENV_FIRST_RESULT` 覆盖标记；语法检查通过但零测试时只报告语法覆盖，不声称行为已验证。JS/Python 兜底脚本不再把零测试报告成等价于完整测试。
- **不隐式下载**：Node 检查使用本地 `node_modules` 路径并声明 `node-module` 前置条件；声明依赖但未安装时直接 `BLOCKED`，不使用会触发隐式安装的 `npx`。
- **基线**：`verify_environment(mode:"baseline")` 在修改前保存会话内的可比较基线；`mode:"compare"` 只对检查定义、依赖文件和运行环境仍一致的检查按稳定诊断标识给出 `new`／`existing`／`resolved`／`unknown`。定义变化、环境漂移、超时、`BLOCKED` 或截断输出都只记 `unknown`，不归因给本次任务。基线目前不写盘。
- **旧清单**：schema 1 只读兼容，自动改写不会发生，也不继承任何执行授权；未知 schema 不予执行。
- **Stop 提醒**：默认不执行。`advisory` 只在已有显式验证失败时提醒一次；`enforce` 要求先有基线，只跑 `cost:"quick"` 且被选中的检查，遵守总预算、单检查超时、并发互斥和 `maxContinuations`。既有失败、`BLOCKED` 与不可比较结果只披露，不驱动修复。

## 主张与设计

| Poteto 的主张 | 在这个预设里的落点 |
|---|---|
| 投资 Agent 的环境，而不是盲信模型；信任越深，越能并行、越能自动化（trust ladder）。 | 人格把环境（类型、API、边界、测试、检查）当作信任来源，而不是靠更长的提示词。 |
| 倒金字塔：先代码本身（API 设计、架构、重构、lint、类型、编译器、测试），再验证（运行时与形式化），最后才是一点点 prose（rules、skills、AGENTS.md）。 | 人格写明这个先后；`harden-environment` 第 3 步按同一顺序枚举最小机制。 |
| 每次纠正 Agent，都把它变成确定性检查，而不是往 rules/AGENTS.md 再加一行。 | `harden-environment` 的六步流程：不变式 → 复用现有环境 → 最小机制 → 证明检查 → 上下文卫生 → 停止。 |
| 代码库就是记忆：强类型和 lint 让 Agent 跑一条命令就知道对错，比堆记忆文件和 token 更有效。 | 人格把 types / APIs / tests / checks 称为 durable memory；不引入专用记忆系统。 |
| 代码库像花园：坏模式会被下一个 Agent 原样复制；要清理旧模式、保持 pristine。 | 人格要求清掉旧出现；`harden-environment` 第 4 步：加规则后同时清理旧模式。 |
| 需要 nuance 才能用好的东西会变成 slop（useEffect）→ 禁用或重新设计。 | `harden-environment` 第 3 步：需要 nuance 才用得对的 API，重构它或禁用它；人格同句。 |
| 把上下文放进目录结构／文件名（Electron main/renderer、feature 目录、.hot）；lint 依此强制边界；shortest path is the best path。 | 人格：优先用目录、文件名、导出等结构表达约束；技能：把边界写进路径并配 lint。 |
| 封禁 99% 注释；只留指向外部约束的 URL，或工具链指令。 | 人格 + `harden-environment` 第 5 步。 |
| Agent 会借 Markdown、规则、skill 写借口，对小修正 overfit；旧 rules 会污染后续上下文。 | 不为单个 bug 新建规则或 skill；文档只在用户要求或现有唯一来源失真时更新；只保留两个按需技能。 |
| 验证是最重要的技能：给 Agent 手和眼，让它跑真实应用、看 trace、heap snapshot。 | 新增 `verify-first` 技能。 |
| feature map、自定义 CLI（确定性部分写成代码，只把判断留给 Agent）、可持续维护的 verification skill。 | `verify-first` 第 4 步。 |
| 用验证 artifacts 做 review（视频、截图、diagram、formal verification）。 | `verify-first` 第 5 步；人格要求报告实际跑过的检查或产物。 |
| 运行时验证 → 属性测试 → 形式化验证（TLA+、Lean）；早期不要过早形式化。 | `harden-environment` 第 6 步、`verify-first` 第 2 步。 |
| 瓶颈是表达意图；用 in your own words 复述、grill me 确认理解。 | 按需：需求清晰时自主执行；只有缺失的产品决策、凭据或不可逆操作才确认。不强制复述。 |
| 内外循环、coordinator／chief-of-staff、用 subagent 并行。 | 预设挂了 `subagent`、`subagent_fork` 与 subagent 控件；外层自动化不在通用预设范围内。 |
| review 要抽样；反复出现的问题要改环境，而不是改单个 Agent。 | 与 `harden-environment` 一致；列为使用方式，不假装是强制执行。 |
| skills 要小，随模型变强要缩小甚至删除；skill 描述也占上下文；可用 disable-model-invocation 防污染。 | 只保留两个技能、描述各一句；不设 disable-model-invocation（需让模型在合适时机发现），上下文代价可接受。 |
| skills 要用 eval 判断有没有用：用代表性任务比较有无 skill 的表现，无收益就删减；子代理造 rubric、另一家模型做 judge、hill climb。 | 尚未实现对照 eval，列为边界；改动 skill 后用真实任务对照，确认无收益即删。 |
| 自动化前先让内循环不产 slop：automating a sloppy loop just produces more slop。 | `verify-first` 第 6 步：反复失败先修环境。 |
| 编程变便宜 → 测试与形式化验证的黄金时代；领域专家比以往更重要。 | 背景论点，不落为机制；`verify-first` 的验证选项体现了这个方向。 |
| 工程师的新工作更像园艺／厨师：持续设计环境、分派任务，而不是逐行写码。 | 定位为教练：把“改进环境”当作持续目标，并在交付后给出环境改进项。 |
| 每次 review 都要问“怎么把它变成 lint、CI 失败，或从根上消灭”。 | 主动识别信号包含“review 反复指出同一件事”；`harden-environment` 从防复发扩展为主动识别。 |
| 不能为了显得勤快而扩大改动；相关性与可逆性是前提。 | 人格写入实施边界；`harden-environment` 第 3 步末尾：跨模块、加依赖、改公共接口、全局策略只提议不实施。 |
| 把验证做成 Agent 能自己运行、自己判断的基础设施（自定义 CLI、feature map、持续维护的 verification skill）。 | `environment_audit`／`environment_scaffold`／`verify_environment` 三件套 + `.dsh/verify.json` 清单；Stop 提醒默认不自动执行。 |
| 早期不要过度形式化；先用最便宜的确定性检查。 | 基线只用已有工具与零依赖兜底脚本（语法检查 + 可发现测试），不预设必须装完整个工具链。 |
| 把不变式变成可执行检查（类型、lint、测试），而不是文字规则。 | scaffold 可显式请求为已声明工具补配置；默认不写，且不自动启用执行权限。 |
| 属性的覆盖与 feature map 让验证不止于单个样本。 | `verify-first` 附 `references/property-tests.md`（fast-check／Hypothesis 示例）与 `references/feature-map.md`（feature map 模板），按需加载。 |

## 边界

- 这是一个预设，不是强制策略。它不会拦截写注释、Markdown 或新规则文件；行为取决于模型是否遵循人格与按需技能。
- `environment-first-lite` 的 `allow` 是固定白名单：MCP 工具、`team_task_*`、`session_send_message` 等不在名单里的工具不会出现；需要这些能力时用完整版，或自行调整预设的白名单。
- 工具只面向本地工作区：DSH 0.4 的远程执行主机选择不在支持范围。宿主会在调用前以 `HOST_UNSUPPORTED` 拒绝三个工具，Stop 提醒也会跳过，而不会读取本机清单或把远端任务误归因到本地。
- 它不替仓库安装 lint、测试或类型系统，也不决定某个具体约束该用什么机制。仓库已有的规范优先。
- 没有添加通用 Guard：注释是否必要、Markdown 是否受用户委托，都难以可靠地机械判定；把个人偏好做成全局禁令会产生误伤。
- 未包含 Poteto 的 Pstack skill 库、eval playbook、外层循环自动化（Grokbot／Cursor Projects）、按仓库生成 feature map 的工具。这些依赖具体平台或仓库评测，通用预设不做假装。
- “封禁 99% 注释”“禁 useEffect”“需要 nuance 就禁用”是 Poteto 在 Grokbot／Dune 的具体激进实践，不是无条件要求。预设采用可迁移的部分：默认不写叙述注释，注释只为不可推导的约束或工具指令；API 需要 nuance 时先考虑重构。始终以仓库已有规范优先，旧模式只清理本次改动附近的，不为一次修复发起全仓重构。
- 教练模式仍由模型自行判断，不会因为选了预设就每次自动产出一条“环境改进”，也不要求固定小节。它也不保证跨模块重构会被正确提议；涉及公共接口与全局策略时，仍以用户决定为准。
- Stop 提醒是**有界的会话纠正**，不是不可绕过的强制安全边界。它不拦截写文件、提交或 PR，也不替换仓库自己的 CI。`enforce` 没有基线时不会归因；宿主选择 `never` 时，验证在执行前直接 `BLOCKED`（不发送批准请求），guard 不提醒也不执行。
- `environment_scaffold` 不安装依赖。没有可识别技术栈的仓库会拒绝生成；兜底脚本对 Node 做语法检查与 `node --test`，对 Python 做 `py_compile` 与 unittest discovery，不等于类型检查或完整测试。
- 没有浏览器控制工具：前端页面验收仍需要你提供截图或让带浏览器工具的预设完成。
- 当前版本没有“首轮主动发现＋缓存＋按优先级排名”的自动缺口扫描；`environment_audit` 只报告配置事实与简单缺口。人格仍会主动留意结构性问题，但这不是机械保证。
- 基线只存在当前会话内存中，跨会话或重启需要重新建立；没有把检查结果写盘为长期证据。
- Environment First Team 把协作建立在官方 Team 之上，因此继承官方限制：任务就绪、分配或完成不会启动成员，也不会结束 `wait_agent`；`write_scopes` 只是建议，不是文件锁；任务完成由成员自报。插件不会绕过这些限制，也不会自动重试、取消或派发任务。
- Team 的协调提醒是每轮一次的有界 `agent.steer`，不是验收硬门禁；它只在任务被本轮触碰或 owner 仍在运行时提醒，故意留在板上的历史任务不会反复触发。用户中止本轮或无 Team 权限时不会提醒。
- Team 预设只对新建根会话自动开启 Team；恢复的会话保留原选择，子代理继承根的状态。非 Team 预设完全不受这段插件影响。

## 验证

当前实现已通过 `npm run check`／`node --test`（122 项测试，含跨进程并发、崩溃残尾恢复、旧格式迁移、M2 写域重叠与只读角色汇报测试）以及 `npm run test:host`、`npm run test:m2-host`（可重复的真实隔离 DSH Host 跨进程重启验收测试，需本机已构建 `@deepseek-ai/dsh` CLI 并可通过 `DSH_CLI_ENTRY` 指定路径）、实际 `npm pack --dry-run` 文件清单核对，以及 DSH `0.4.0-alpha.1` 隔离 Host 验证：在临时 `web` profile 中启动真实 Host，`agentPresets/list` 注册 `environment-first` 且无 broken 诊断；创建绑定该预设的 Agent 后确认三个工具与内置工具均已注册，并通过真实 `ctx.tools.execute`、`ctx.approval.request()` 与本地 `ctx.shell` 跑通 audit、scaffold 只读计划、baseline／compare 和逐条批准；Stop 的 advisory 与 enforce 路径也经真实 `agent/turn-stopping`、`agent.steer` 触发，enforce 中的检查再次经过宿主批准。确定性测试覆盖了：approval 拒绝／缺失／异常时零执行、单次授权不能复用于第二条命令、批准期间修改清单不改变已批准命令、缺失前置依赖不下载也不执行、schema 1 只读兼容、未知 schema 拒绝、重复 ID 拒绝、超时与缺失退出码为 `BLOCKED`、零测试为 `SKIPPED`、语法覆盖与行为覆盖分离、基线 `new`／`existing`／`resolved`／`unknown`、截断输出不归因、scaffold 默认零写入、预览失效、重复应用零差异、旧配置不覆盖、重复检查 ID、既有兜底脚本识别、空快速检查不回退、guard 默认不执行，以及生成脚本的 Node 覆盖标记。另有确定性复发实验（`tests/recurrence.test.js`）：fixture 的既有检查看不见隐藏缺陷，加入最小回归测试后失败、修复后通过、保留保护并重新引入相同缺陷时再次失败，修复后加入无关文档改动不会误报；以及 DSH 0.4 非本地执行主机下 Stop 提醒跳过本地读取的测试。减负与审批适配另有测试覆盖：`never` 策略下 verify／scaffold／guard 零批准请求、零执行，audit 报告有效策略，advisory 不因 `BLOCKED` 提醒。预设结构另有静态测试（`tests/preset.test.js`）：三个预设共享同一份 Persona、Lite 不含 todo／子代理行、`allow` 白名单精确为 19 个工具、Team 预设带完整工具集与 Team 运行时行。Team 另有确定性测试（`tests/team.test.js`）：自动开启只在无保存选择的新根启动会话发生、尊重显式选择／恢复／子代理来源、只读取子会话自有事件、开启失败会传播；协调提醒只提醒本轮触碰或 owner 仍在运行的任务、忽略中止／子代理／关闭的 Team 与历史任务、每轮一次且能容忍任务板读取失败；协议文本与 `verify-first` 技能包含团队验证闭环（基线、检查项、成员证据格式、Lead 集成 compare、unknown 与 BLOCKED 语义）；协议与 `harden-environment` 技能还包含环境单一维护者、任务依赖串行化与跨成员稳定诊断复发强化，且阈值明确排除审批拒绝、`BLOCKED`、超时与环境漂移。真实隔离 Host 中另已确认：`environment-first-team` 与原有两预设均注册成功；以该预设创建新根 Agent 后 Team 被开启并写入 `team/mode`，首次请求同时看到官方 Team 工具与 Environment First 工具，系统提示同时含官方 `team:policy` 与 `team:environment-first`。同一 Host 还跑通一次真实协作闭环：Lead 用官方 `team_task_create` 建任务，`agent/turn-stopping` 触发一次协调提醒（同一轮再次触发不重复），子成员通过官方 `team_task_update` claim，Lead 用 `send_message` 通知，成员用 `team_task_update` complete，Lead 用 `team_task_get` 读回完成状态。自动测试... (line truncated to 2000 chars)

**尚未验证**：真实 Web UI 的批准点击交互（上述 Host 验证由宿主侧 approval answerer 返回 `allowed-once`，未走浏览器面板）、真实模型多轮会话中的预设与 Stop 行为、Environment First Team 在真实模型多轮会话中的自动开启、协作提醒与成员互聊体验、Environment First Lite 在真实 Host 中的 `tool-registry-native` allow 覆盖与工具体验、GUI 中插件描述与图标渲染、真实仓库上的完整 Node／Python 工具链。此前的 1.0.0 会话验证不能替代这些检查。只有完成这些验证后，才能把 README 的能力声明更新为“已在真实会话验证”。
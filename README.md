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
- 按需技能 `harden-environment`：当某条规则只活在记忆里、边界对编译器不可见、不变式无法被检查、同类错误重现，或 review 反复指出同一件事时，把缺口变成最小、可验证的保障。
- 按需技能 `verify-first`：在声称改动可用之前，用真实运行与可展示的产物给出验证证据。
- 两个技能只有一行描述常驻技能目录，正文只在 Agent 调用 `skill` 工具时进入上下文。
- 运行时插件（bundle 自带，纯 JavaScript、无第三方依赖）提供三个工作区工具与一个 Stop 提醒：

| 工具／机制 | 作用 |
|---|---|
| `environment_audit` | 只读体检：技术栈、已有检查、清单 schema 与有效性、guard 模式、CI，以及当前宿主是否具备 shell／approval 能力；不写文件、不跑检查 |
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
- **版本与宿主**：`package.json` 的 `version` 遵循 SemVer，变更见 [CHANGELOG.md](CHANGELOG.md)。当前版本为 `3.0.0-beta.1`，`engines.dsh` 为 `^0.4.0-alpha.1`，不再声明支持 `0.3.x`；此前冻结的 `2.0.0-beta.1` 只对应 `0.3.0-rc.2`。该版本已通过自动检查、真实打包与 DSH `0.4.0-alpha.1` 隔离 Host 的预设／工具／approval／基线／Stop 冒烟；真实 Web UI 批准交互、真实模型会话与 GUI 验收仍未完成，因此不进入 RC 或正式版。维护者的升级与索引发布步骤见工作区的 `RELEASING.md` 与 `STORE-READINESS.md`。

## 定位：环境改造工程教练

两个目标，优先级明确：**先交付用户要求的东西**；在此之上，让仓库今后更容易做对、更难做错。环境是持续目标，不是取消交付的理由。

教练模式体现在三处：

- **主动发现**：工作中留意只靠记忆的规则、编译器看不见的边界、没有检查能观察的不变式、每次 review 都重复的约定。不是每个任务都必须找出一个缺口，没有值得改的就停。
- **有限实施**：只有与当前任务直接相关、局部、可逆，并能用现有机制验证的改进才在同次完成；跨模块重构、新增依赖、全局 lint 或 CI 策略、公共接口调整默认只提出方案。
- **教练式输出**：发现真实缺口时，在交付结果后附一条简短的「环境改进」——缺口、最小改造、验证方式，并标明已实施还是建议。没有则不写。

## 可信执行与安全模型

这一版先把“谁允许执行”与“检查是否通过”分开：

- **清单位于仓库，授权不在清单里**。仓库里的 `.dsh/verify.json` 可以被模型或提交者修改，因此它只描述检查，不构成执行许可。清单里的任何布尔值、`guard.enabled` 或工具参数都不是用户同意证明。
- **每条命令逐次申请宿主批准**。运行时插件通过 DSH `0.4.0-alpha.1` 的 `ctx.approval.request()` 请求 `allowed-once`。没有 approval 服务、用户拒绝、取消、审计失败或请求异常都得到 `BLOCKED`，不会退回“先跑再看看”。
- **批准只绑定那一次运行**。生成命令、工作目录、超时与副作用会写入批准理由；批准后执行的检查对象是批准前捕获的不可变快照，不会在等待批准时重新读取被修改的清单。宿主没有持久授权存储，本插件也不伪造一个。
- **当前 `never` 策略会直接拒绝**。这是宿主的正常行为，插件不会改策略、不会重试绕过，也不会把拒绝包装成通过。
- **scaffold 的写入单独授权**。`dryRun:false` 只是意图；没有宿主批准不会写文件。旧计划在预览后遇到目标文件或清单变化会被拒绝并要求重新规划。
- **guard 默认不是强制边界**。新清单默认 `guard.mode:"off"`；旧 schema 1 的 `guard.enabled:true` 也只读降级为 `advisory`。`enforce` 是显式配置的有界本回合纠正，不拦截提交或 PR，也不替代 CI。
- **CI 不受 DSH 批准链约束**。生成 CI 文件需要独立写入批准，但一旦提交，工作流由 CI 主机在 push／pull request 时自行运行，不会逐条要求 DSH approval。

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
| 瓶颈是表达意图；用 in your own words 复述、grill me 确认理解。 | 人格：大或模糊的任务前，用自己的话复述目标、范围与约束并确认。 |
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
- 工具只面向本地工作区：DSH 0.4 的远程执行主机选择不在支持范围。宿主会在调用前以 `HOST_UNSUPPORTED` 拒绝三个工具，Stop 提醒也会跳过，而不会读取本机清单或把远端任务误归因到本地。
- 它不替仓库安装 lint、测试或类型系统，也不决定某个具体约束该用什么机制。仓库已有的规范优先。
- 没有添加通用 Guard：注释是否必要、Markdown 是否受用户委托，都难以可靠地机械判定；把个人偏好做成全局禁令会产生误伤。
- 未包含 Poteto 的 Pstack skill 库、eval playbook、外层循环自动化（Grokbot／Cursor Projects）、按仓库生成 feature map 的工具。这些依赖具体平台或仓库评测，通用预设不做假装。
- “封禁 99% 注释”“禁 useEffect”“需要 nuance 就禁用”是 Poteto 在 Grokbot／Dune 的具体激进实践，不是无条件要求。预设采用可迁移的部分：默认不写叙述注释，注释只为不可推导的约束或工具指令；API 需要 nuance 时先考虑重构。始终以仓库已有规范优先，旧模式只清理本次改动附近的，不为一次修复发起全仓重构。
- 教练模式仍由模型自行判断，不会因为选了预设就每次自动产出一条“环境改进”。它也不保证跨模块重构会被正确提议；涉及公共接口与全局策略时，仍以用户决定为准。
- Stop 提醒是**有界的会话纠正**，不是不可绕过的强制安全边界。它不拦截写文件、提交或 PR，也不替换仓库自己的 CI。`enforce` 没有基线时不会归因；宿主选择 `never` 时，每条检查都会因批准被拒绝而 `BLOCKED`。
- `environment_scaffold` 不安装依赖。没有可识别技术栈的仓库会拒绝生成；兜底脚本对 Node 做语法检查与 `node --test`，对 Python 做 `py_compile` 与 unittest discovery，不等于类型检查或完整测试。
- 没有浏览器控制工具：前端页面验收仍需要你提供截图或让带浏览器工具的预设完成。
- 当前版本没有“首轮主动发现＋缓存＋按优先级排名”的自动缺口扫描；`environment_audit` 只报告配置事实与简单缺口。人格仍会主动留意结构性问题，但这不是机械保证。
- 基线只存在当前会话内存中，跨会话或重启需要重新建立；没有把检查结果写盘为长期证据。

## 验证

当前实现已通过 `npm run check`／`node --test`、实际 `npm pack --dry-run` 文件清单核对，以及 DSH `0.4.0-alpha.1` 隔离 Host 验证：在临时 `web` profile 中启动真实 Host，`agentPresets/list` 注册 `environment-first` 且无 broken 诊断；创建绑定该预设的 Agent 后确认三个工具与内置工具均已注册，并通过真实 `ctx.tools.execute`、`ctx.approval.request()` 与本地 `ctx.shell` 跑通 audit、scaffold 只读计划、baseline／compare 和逐条批准；Stop 的 advisory 与 enforce 路径也经真实 `agent/turn-stopping`、`agent.steer` 触发，enforce 中的检查再次经过宿主批准。确定性测试覆盖了：approval 拒绝／缺失／异常时零执行、单次授权不能复用于第二条命令、批准期间修改清单不改变已批准命令、缺失前置依赖不下载也不执行、schema 1 只读兼容、未知 schema 拒绝、重复 ID 拒绝、超时与缺失退出码为 `BLOCKED`、零测试为 `SKIPPED`、语法覆盖与行为覆盖分离、基线 `new`／`existing`／`resolved`／`unknown`、截断输出不归因、scaffold 默认零写入、预览失效、重复应用零差异、旧配置不覆盖、重复检查 ID、既有兜底脚本识别、空快速检查不回退、guard 默认不执行，以及生成脚本的 Node 覆盖标记。另有确定性复发实验（`tests/recurrence.test.js`）：fixture 的既有检查看不见隐藏缺陷，加入最小回归测试后失败、修复后通过、保留保护并重新引入相同缺陷时再次失败，修复后加入无关文档改动不会误报；以及 DSH 0.4 非本地执行主机下 Stop 提醒跳过本地读取的测试。自动测试使用模拟宿主，证明控制流与仓库检查能拦住复发，不替代真实宿主或模型验证。

**尚未验证**：真实 Web UI 的批准点击交互（上述 Host 验证由宿主侧 approval answerer 返回 `allowed-once`，未走浏览器面板）、真实模型多轮会话中的预设与 Stop 行为、GUI 中插件描述与图标渲染、真实仓库上的完整 Node／Python 工具链。此前的 1.0.0 会话验证不能替代这些检查。只有完成这些验证后，才能把 README 的能力声明更新为“已在真实会话验证”。

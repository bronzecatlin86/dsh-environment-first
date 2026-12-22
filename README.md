# Environment First

依据 Lauren Tan（Poteto）关于高质量 AI 代码的系列公开分享设计的 DeepSeek Harness Agent 预设。核心不是继续给模型加提示词，而是投资 Agent 的环境：把工程判断固化进代码库的确定性约束，把 prose 留到最后一层。定位是**环境改造工程教练**：主动发现结构性改进机会，但不擅自扩大实施范围。对不熟悉工程的新手，它还提供一条可运行的验证闭环：体检 → 生成基线 → 跑检查 → 检查不过不放行。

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
- 运行时插件（bundle 自带，纯 JavaScript、无第三方依赖）提供三个工作区工具与一个 Stop 门禁：

| 工具／机制 | 作用 |
|---|---|
| `environment_audit` | 只读体检：识别技术栈（Node／TypeScript、Python、Go、Rust）、已有检查（typecheck、lint、test、build、CI）、缺口与清单状态 |
| `environment_scaffold` | 写出 `.dsh/verify.json` 检查清单、缺失的基线配置（见下）、Node／Python 兜底检查脚本（语法检查 + 可发现时跑测试）、`.github/workflows/dsh-verify.yml`；不覆盖任何已存在文件 |
| `verify_environment` | 统一运行清单里的检查（或从项目文件推断），逐条给出 PASS/FAIL、原因、耗时与有界输出尾部 |
| Stop 门禁 | 每轮结束时从 `.dsh/verify.json` 重跑快速检查；失败则把失败摘要交给 Agent 让它继续修，最多 2 次后放行 |

基线配置只在工具已由项目声明、且配置文件缺失时补写：

| 检测到的声明 | 补写的文件 |
|---|---|
| `typescript`（package.json） | `tsconfig.json`：`strict`、`noEmit`、`moduleResolution: Bundler` |
| `eslint`（package.json） | `eslint.config.mjs`（ESLint ≥ 9）或 `.eslintrc.cjs`（ESLint < 9），内含 `no-restricted-imports` 边界规则模板 |
| `vitest`（package.json） | `vitest.config.ts`（测试匹配与忽略目录） |
| `ruff`／`mypy`／`pytest`（pyproject、requirements、setup.cfg） | `ruff.toml`（含边界规则模板）、`mypy.ini`、`pytest.ini` |

它不会安装依赖；生成的配置不会覆盖已有文件；ESLint 基线只打开 JS/MJS/CJS 文件与边界规则模板，TypeScript 的 lint 规则仍需要 `typescript-eslint`。严格 `tsconfig` 可能立即暴露既有类型错误，这是要处理或报告的结果，而不是回退理由。

这个 bundle 的运行时插件只读写当前工作区（`.dsh/`、生成的配置与 CI 工作流），不保存长期状态，也不修改默认预设。安装后在新建会话的预设列表中选择 **Environment First** 即可。终端与网页等操作仍通过 DSH 的常规工具按你的实际使用执行。

## 安装与版本

- **从插件商店（索引）安装**：在 Plugins 页开启 **Custom plugin indexes**，进入 **Discover**，添加索引源后安装 **Environment First**。DSH 没有中心化商店，索引由发布者自行托管。
- **本地开发安装**：在 Plugins 页安装 bundle，或由 Agent 调用 `plugin_manager` 的 `install_bundle` 传入本目录路径。当前机器的 `web` profile 用 `link:` 指向本目录，改动文件后新建任务即生效。
- **版本**：`package.json` 的 `version` 遵循 SemVer，发布标签为 `vX.Y.Z`；变更见 [CHANGELOG.md](CHANGELOG.md)。维护者的升级与索引发布步骤见工作区的 `RELEASING.md` 与 `STORE-READINESS.md`。

## 定位：环境改造工程教练

两个目标，优先级明确：**先交付用户要求的东西**；在此之上，让仓库今后更容易做对、更难做错。环境是持续目标，不是取消交付的理由。

教练模式体现在三处：

- **主动发现**：工作中留意只靠记忆的规则、编译器看不见的边界、没有检查能观察的不变式、每次 review 都重复的约定。不是每个任务都必须找出一个缺口，没有值得改的就停。
- **有限实施**：只有与当前任务直接相关、局部、可逆，并能用现有机制验证的改进才在同次完成；跨模块重构、新增依赖、全局 lint 或 CI 策略、公共接口调整默认只提出方案。
- **教练式输出**：发现真实缺口时，在交付结果后附一条简短的「环境改进」——缺口、最小改造、验证方式，并标明已实施还是建议。没有则不写。

### 验证闭环与门禁

`environment_scaffold` 写出的 `.dsh/verify.json` 同时是门禁开关：

```json
{
  "schema": 1,
  "generatedBy": "environment-first",
  "stacks": ["node"],
  "checks": [{ "id": "typecheck", "command": "npx tsc --noEmit", "required": true }],
  "guard": { "enabled": true, "checks": ["typecheck"], "maxContinuations": 2 }
}
```

- `guard.checks` 默认挑选不含 `test`／`build` 的快速检查（如 typecheck、lint、baseline）；`guard.enabled: false` 可关闭门禁，`maxContinuations` 控制连续「拉回」次数。
- 门禁只在仓库里出现 `.dsh/verify.json` 时生效；其他仓库不受影响。
- 门禁由预设内的运行时插件监听 `agent/turn-stopping` 触发，通过 `agent.steer` 把失败摘要送回 Agent；它不修改你的检查，也不会静默把失败当通过。

| 改进类型 | 默认处理 |
|---|---|
| 与本次改动直接相关、局部、可逆、沿用现有机制 | 同次完成，并用检查证明 |
| 需要跨模块重构、新增依赖、改公共接口或全局策略 | 只提出方案，附证据与影响，等用户决定 |
| 与当前任务无关，只是“顺手很便宜” | 不碰 |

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
| skills 要用 eval 判断有没有用：用代表性任务比较有无 skill 的表现，无收益就删减；子代理造 rubric、另一家模型做 judge、hill climb。 | 未实现自动 eval 流程（列为边界）；改动 skill 后用真实任务对照，确认无收益即删。 |
| 自动化前先让内循环不产 slop：automating a sloppy loop just produces more slop。 | `verify-first` 第 6 步：反复失败先修环境。 |
| 编程变便宜 → 测试与形式化验证的黄金时代；领域专家比以往更重要。 | 背景论点，不落为机制；`verify-first` 的验证选项体现了这个方向。 |
| 工程师的新工作更像园艺／厨师：持续设计环境、分派任务，而不是逐行写码。 | 定位为教练：把“改进环境”当作持续目标，并在交付后给出环境改进项。 |
| 每次 review 都要问“怎么把它变成 lint、CI 失败，或从根上消灭”。 | 主动识别信号包含“review 反复指出同一件事”；`harden-environment` 从防复发扩展为主动识别。 |
| 不能为了显得勤快而扩大改动；相关性与可逆性是前提。 | 人格写入实施边界；`harden-environment` 第 3 步末尾：跨模块、加依赖、改公共接口、全局策略只提议不实施。 |
| 把验证做成 Agent 能自己运行、自己判断的基础设施（自定义 CLI、feature map、持续维护的 verification skill）。 | `environment_audit`／`environment_scaffold`／`verify_environment` 三件套 + `.dsh/verify.json` 清单；Stop 门禁保证“检查不过不许宣称完成”。 |
| 早期不要过度形式化；先用最便宜的确定性检查。 | 基线只用已有工具与零依赖兜底脚本（语法检查 + 可发现测试），不预设必须装完整个工具链。 |
| 把不变式变成可执行检查（类型、lint、测试），而不是文字规则。 | `environment_scaffold` 会为项目已声明的工具补齐严格 tsconfig、ESLint/Biome 配置与边界规则模板、Vitest 配置、ruff/mypy/pytest 配置，并把对应检查写进清单与门禁。 |
| 属性的覆盖与 feature map 让验证不止于单个样本。 | `verify-first` 附 `references/property-tests.md`（fast-check／Hypothesis 示例）与 `references/feature-map.md`（feature map 模板），按需加载。 |

## 边界

- 这是一个预设，不是强制策略。它不会拦截写注释、Markdown 或新规则文件；行为取决于模型是否遵循人格与按需技能。
- 它不替仓库安装 lint、测试或类型系统，也不决定某个具体约束该用什么机制。仓库已有的规范优先。
- 没有添加 Guard 插件：注释是否必要、Markdown 是否受用户委托，都难以可靠地机械判定；把个人偏好做成全局禁令会产生误伤。等出现频繁、可机械判定且仓库自身无法覆盖的失败，再考虑限定作用域的 Guard。
- 未包含 Poteto 的 Pstack skill 库、eval playbook、外层循环自动化（Grokbot／Cursor Projects）、按仓库生成 feature map 的工具。这些依赖具体平台或仓库评测，通用预设不做假装。
- “封禁 99% 注释”“禁 useEffect”“需要 nuance 就禁用”是 Poteto 在 Grokbot／Dune 的具体激进实践，不是无条件要求。预设采用可迁移的部分：默认不写叙述注释，注释只为不可推导的约束或工具指令；API 需要 nuance 时先考虑重构。始终以仓库已有规范优先，旧模式只清理本次改动附近的，不为一次修复发起全仓重构。
- 教练模式仍由模型自行判断，不会因为选了预设就每次自动产出一条“环境改进”。它也不保证跨模块重构会被正确提议；涉及公共接口与全局策略时，仍以用户决定为准。
- 门禁是“有限提醒”，不是不可绕过的强制：它只重跑 `guard.checks` 里的快速检查，最多连续 2 次把 Agent 拉回，之后放行；它不拦截写文件、提交或 PR，也不替换仓库自己的 CI。
- `environment_scaffold` 不会安装依赖（`npx tsc`、`eslint`、`ruff` 等仍需项目里已有对应工具或依赖）；没有可识别技术栈的仓库会拒绝生成，只报告原因；兜底脚本对 Node 只做语法检查与 `node --test`，对 Python 只做 `py_compile` 与 unittest discovery，不等于类型检查或完整测试。
- 没有浏览器控制工具：前端页面验收仍需要你提供截图或让带浏览器工具的预设完成。
- 生成的配置适配的是“项目已声明该工具”的情况：不安装依赖、不推断版本大于 ESLint 9 的差异；严格 `tsconfig` 与 ESLint／ruff 规则可能让既有代码立刻报错，这属于交给你的待修清单，而不是自动通过的保证。属性测试与 feature map 提供参考模板，不自动写测试或维护文档。

## 验证

安装与激活结果以 Plugin Manager 为准。技能正文在 `skills/harden-environment/SKILL.md` 与 `skills/verify-first/SKILL.md`，其目录项会出现在 Agent 的技能目录中；只有调用技能工具时才会加载正文。

已在本机验证：bundle 的 `install_bundle`／`set_plugin` 返回 `application: applied`；`--dump-config` 显示预设含 17 个插件行与 `scaffold` 行；用隔离 Host 启动无报错；用临时仓库验证了 Node／Python 的检测、脚手架生成（不覆盖）、兜底脚本的通过／失败、CLI 清单输出；用模拟 Shell 验证了三个工具的注册与执行、`agent/turn-stopping` 门禁在失败时连续 steer 2 次后停止。**尚未验证**：在真实 DSH 会话中选择该预设后 Agent 是否实际看到并调用这三个工具、门禁在真实模型回合中的表现、GUI 中插件描述与图标渲染。

补充验证（配置生成）：TypeScript + ESLint 9 + Vitest 的仓库生成了 `tsconfig.json`、`eslint.config.mjs`、`vitest.config.ts`，清单包含 typecheck／lint／test；ESLint 8 仓库生成 `.eslintrc.cjs`；声明了 ruff／mypy／pytest 的 Python 仓库生成了三份配置与三项检查；已有 `ruff.toml` 的内容保持不变；生成的 JSON／TOML／INI 均可被解析。仍未在真实仓库上跑过生成后的 ESLint、ruff、mypy、Vitest 本身。

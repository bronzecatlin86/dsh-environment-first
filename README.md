[English](README.en.md) | 中文

# Environment First

给用 DeepSeek Harness（下称 dsh）写代码的人：产出一份 `.dsh/verify.json` 检查清单和能分清“旧错”与“新错”的验证报告，让 Agent 改完代码拿证据说话。

思路来自 [Lauren Tan（Poteto）的公开分享](#设计出处)：少往提示词里塞规则，多把规则变成类型、lint 和测试。

`v3.1.0-beta.8` · Beta（开发中，源码已公开，未上架索引） · 已在 dsh `0.4.0-alpha.1` 验证核心路径，真实浏览器与多轮模型验收未完成 · [变更记录](CHANGELOG.md)

[它是什么](#它是什么) · [装上以后有什么](#装上以后有什么) · [怎么安装](#怎么安装) · [要花钱吗](#要花钱吗) · [数据在哪、权限到哪](#数据在哪权限到哪) · [已知限制](#已知限制) · [常见问题](#常见问题) · [设计出处](#设计出处) · [开发与许可](#开发与许可)

## 它是什么

这是一套 dsh 组合包（bundle）和 Agent 预设。作者是那种被同一类事烦过很多次的人：Agent 这次记住了规矩，下个会话又把坏代码写回来；或者嘴上说“测过了”，其实一条命令没跑。

它把 Poteto 的想法做成了工具：**先交付你要的东西，再把反复出错的地方变成检查。**

分工很简单：**你决定做什么、批不批准运行；Agent 改代码、跑命令、交证据。** 没批准运行的命令绝不执行，跑不通的检查绝不报成通过。

它不会动你的默认预设，只有你新建任务时主动选了它才生效。

## 装上以后有什么

### 先选预设：3 个常用预设

新建任务 → 顶部预设标签（默认是「标准模式」）→ 在「自定义」分组里选。任务开始后不能换预设，想换就新建任务。

| 预设（界面名称） | 解答的问题 | 产出 |
|---|---|---|
| **Environment First** | 日常写代码，想要验证闭环，还要待办和子代理 | 改好的代码 + 实际跑过的检查结果 |
| **Environment First Lite** | 只想要核心工具和技能，不要待办和子代理（19 个工具白名单，MCP 也不在其中） | 同上，工具面更干净 |
| **Environment First Team** | 多人（多 Agent）并行写代码，怕有人没验证就交差 | 共享任务板 + 机器验证凭证 + 团队对比报告 |

三个预设共享同一份人格、3 个验证工具和 2 个按需技能：

- **固化环境**（`harden-environment`）：同一类错误第二次出现时，把它变成测试、lint 或类型约束，并证明“改前失败、改后通过”。
- **先验证再说**（`verify-first`）：说“做好了”之前先跑真实程序，留下能复查的输出或截图。

技能正文平时不占上下文，模型需要时才加载。

### 三个验证工具：把“我觉得好了”变成“命令跑过了”

**先看清楚仓库，再决定补什么。**

| 工具 | 解答的问题 | 产出 |
|---|---|---|
| 体检（`environment_audit`） | 这个仓库现在有什么检查、缺什么、审批开没开？ | 一份只读体检报告（不写文件、不跑命令） |
| 预览基线（`environment_scaffold`） | 想补检查配置，又怕它乱写文件、装依赖？ | 先给零写入的计划预览；你点头批准后才写配置清单 |
| 跑检查（`verify_environment`） | 这次改动到底过没过？报错是本来就有的还是我引入的？ | `PASS` / `FAIL` / `SKIPPED` / `BLOCKED` 报告和基线对比 |

它从不替你安装依赖，也从不覆盖已有文件。清单写在仓库的 `.dsh/verify.json` 里，但清单本身不是通行证——跑每条检查命令前都会单独弹审批给你确认。

> **不打命令也行**，直接复制这段话发给选好预设的 Agent：

```text
先帮我体检这个仓库，预览一套最小验证配置（先别写文件、别装依赖、别开 CI）。
我确认计划后再生成清单，然后先存基线；修完这个 bug 后用 compare 跑检查，
告诉我哪些是这次新引入的问题、哪些是仓库原有的，并把跑过的命令和结果贴出来。
如果同一类错误在仓库里已经出现不止一次，评估能不能变成一条测试或 lint 规则；跨模块改动只提建议，不要顺手改。
```

### 一次真实的验证报告长什么样

![verify_environment 的 FAIL 与修复后 PASS 报告](docs/images/verify-report.png)

上面是在一个临时演示仓库里实际调用 `verify_environment` 得到的输出（完整逐字文本见 [docs/sample-report.txt](docs/sample-report.txt)，演示仓库未安装 `tsc`，第一条检查用 `node --check` 代替）：

- 修改前：`Verify: FAIL`，2 条检查里 1 过 1 败，失败项给出真实断言差异（`actual: 'expired'`，`expected: 'expired:refreshed'`）。
- 修复后：`Verify: PASS`，并显示 `resolved: 1`——意思是修掉的是基线里已有的那个问题，不是靠删测试混过去的。
- 如果跑出 `BLOCKED`：代表命令根本没跑成（比如你没批准、审批策略是 `never`，或者本地没装依赖）。`BLOCKED` 永远不算通过。

### 团队协作：成员说做完了，得有凭证

**只有选了 Environment First Team 才有这一节的能力**，而且默认不强制，由你决定是否纳管任务。

| 工具 | 解答的问题 | 产出 |
|---|---|---|
| 验收账本（`team_acceptance`） | 怎么防止队友没跑检查就把任务标记为完成？ | 任务验收记录；拿到真实 PASS 凭证（或由 Lead 确认文档证据）后才允许 `complete` |
| 派单推进（`team_orchestrate`） | 不想一步步手动催进度，想让就绪任务自动派出去？ | 后台并行派单与状态管理 |

这里的分工是：**你定标准、点审批；Lead（带队的主 Agent）拆任务、建基线、逐任务跑验证签发凭证并做整体对比；成员（子 Agent）各自干活交证据。** 成员分三种角色：`builder`（写代码，默认）、`scout`（查代码）和 `critic`（做评审）；`scout`/`critic` 是只读角色。由于宿主把派生子会话的审批策略固定为 `never`，经 `team_orchestrate` 派出的 `builder` 不自己调用 `verify_environment`（子会话内会被 `BLOCKED`），而是本地自测后向 Lead 汇报、由 Lead 验证并收口 `complete`；`critic` 报告分「可直接观察的问题」与「待证实的猜想」，由 Lead 实跑确认后签署。派单、查状态、重试和取消都在「派单推进」这一个工具里完成。

所有参数名、凭证失效条件和角色权限细节都放在 [docs/verification-and-team.md](docs/verification-and-team.md)，用的时候再查。

## 怎么安装

### 先看版本

- **只支持 dsh `^0.4.0-alpha.1`**，不支持 `0.3.x`（`0.3.0-rc.2` 请用旧版 `2.0.0-beta.1`）。
- 已在 dsh `0.4.0-alpha.1` 的 Linux 隔离环境验证核心路径；macOS/Windows 与桌面版未实测。远程执行主机不支持。
- 菜单名：当前版本叫 **自定义插件索引**（英文 **Custom plugin indexes**，在 **插件 / Plugins → 实验性插件 / Experimental plugins** 下），开启后出现 **发现 / Discover** 标签页；旧资料里叫“插件市场”。

### 方式一：插件页 UI（现在就能用）

源码已公开在 [GitHub](https://github.com/bronzecatlin86/dsh-environment-first)，但包**尚未上架**（`private: true`，没有公开 npm 包或索引地址），所以现在走本地安装：

1. 打开 **插件（Plugins）** 页，选择安装本地组合包，选中 `environment-first-preset/` 文件夹（里面有 `package.json` 的那一层）。
2. 装好后**新建任务**，在预设菜单「自定义」分组选 **Environment First**。

> 将来正式发行后会开放索引安装：在 Plugins 页开启「自定义插件索引」→ 添加发布者的索引 URL → 在「发现」里安装。没有官方镜像站，第三方索引可能滞后或被篡改，届时请只加可信来源。

### 方式二：CLI（本地开发或离线包）

在本仓库根目录运行（`web` 换成你实际使用的 profile 名）：

```sh
# 直接链接本地目录（改源码立即对之后的新会话生效）
dsh plugin --profile web add ./environment-first-preset

# 或者用离线包：先打包，再把生成的 .tgz 文件路径传给 add
cd environment-first-preset && npm pack --pack-destination /tmp && cd ..
dsh plugin --profile web add /tmp/local-dsh-environment-first-3.1.0-beta.6.tgz
```

装完重启对应的 dsh 进程。bundle 本身零第三方依赖，拷进断网机器也能装；但它要检查的项目如果缺本地依赖，插件不会联网去装。

### 怎么确认装好了

1. **插件页**显示 `@local/dsh-environment-first` 已启用、版本 `3.1.0-beta.6`，没有「加载失败」。
2. **新建任务**的预设菜单「自定义」里出现 Environment First 系列选项。
3. 对它说一句「跑一下 `environment_audit`」，能收到一份仓库体检报告。

### 卸载与数据去哪了

- 停用或卸载：在 **插件（Plugins）** 页禁用或移除 `@local/dsh-environment-first`（CLI 则是 `dsh plugin --profile <name> remove @local/dsh-environment-first`）。
- **卸载不会删你仓库里的文件**。它写进你仓库的 `.dsh/verify.json`、兜底检查脚本、你批准生成的工具配置和 CI 文件，以及团队账本 `.dsh/team-ledger/`，都会留在原地。不需要哪些就手动删哪些（它们留在仓库里也能当普通检查脚本继续用）。

## 要花钱吗

**插件本身免费，不带密钥，也没有账号系统。** 这是社区/个人作品，不是 DeepSeek 官方插件。要花钱的是你自己的模型额度。

| 用什么 | 需要你提供什么 | 不接会怎样 |
|---|---|---|
| 跑 Agent 的模型（及 Team 子代理的模型） | 你在 dsh 里配好的模型服务/API 凭证，按你的账户计费 | 插件本身还能在仓库里跑命令，但没有模型来读代码和改代码 |
| 3 个验证工具、2 个技能、账本与编排 | 什么都不用提供（纯本地运行） | 直接可用；但项目依赖的编译器/测试工具（如 `tsc`、`ruff`）必须本地已装好，缺了会报 `BLOCKED` |
| 可选的 CI 配置 | 你自己的 Git 远端与 CI 账号（默认不生成） | 不生成 CI 完全不影响本地检查；生成并提交后，CI 按平台自己的规则运行和计费 |

第一次用建议先让它做只读体检（`environment_audit`）和预览，确认顺手再批准写文件——**跑命令会消耗模型对话轮次，每条检查还可能弹审批框**。

## 数据在哪、权限到哪

**数据都在哪**

- **仓库配置与产物**：`.dsh/verify.json`、你批准生成的脚本/配置，都在你的项目目录里，可以正常用 git 管理。
- **团队账本**：在工作区的 `.dsh/team-ledger/<会话哈希>.jsonl`，文件权限 `0600`（目录 `0700`），只存验收标准、尝试编号和凭证。崩溃残尾会自动备份自愈；账本损坏时宁可拒绝完成任务也不放行。
- **验证证据日志**：运行检查时把脱敏后的输出写到 `.dsh/evidence/<哈希>.log`（`0600`，最多 128 KiB、保留最近 100 份），凭证里的 `evidenceRef` 就是这个文件的 sha256。脱敏覆盖常见密码/token/密钥格式，但属于尽力而为——自定义编码的秘密仍可能留在日志里，分享日志前请自查。
- **基线（修改前的检查结果快照）**：只存在当前进程内存里，重启 dsh 或换新会话后要重新建。
- **密钥与网络**：插件不会主动读取你的密钥配置或把密钥发给外部服务器；但检查命令本身的输出如果包含密钥，会以尽力脱敏后的形式写进上述本地证据日志（不落未脱敏原文）。除了 dsh 配置的模型服务，插件不连外部服务器、不发遥测。

**安全承诺与边界（都可核对代码）**

- **清单不是授权**：仓库里的 `.dsh/verify.json` 谁都能改，所以它不能替你做主。每条检查命令都用宿主 `ctx.approval.request()` 申请单次批准；批准的是批准那一刻的命令快照，批前改文件没用。
- **批不了就不跑**：你点了拒绝、审批服务不可用、或会话审批策略为 `never` 时，直接返回 `BLOCKED`，绝不先跑再说。
- **参数格式校验不是身份认证**：索引里的标题、图标、描述和工具参数都是第三方内容。dsh 只校验格式，不替插件背书——只装你信任的 bundle 和索引源。
- **工具守卫不是安全沙箱**：Team 的写域限制只拦正常文件工具；有 shell 权限且存心绕过的模型理论上能用命令直接改文件。所以审批弹窗该看还是要看。

## 已知限制

1. **Beta 验证范围**：已通过隔离 Host 自动测试（跨进程重启、无凭证拦截、崩溃恢复）；真实浏览器审批点击、真实模型多轮 Team 会话和真实项目端到端验收未完成。
2. **它是教练，不是警察**：人格和技能靠模型遵循，不会机械拦截你写注释或建 Markdown；没发现值得改的缺口时也不会硬凑一条建议。
3. **不装依赖、不管远程机器**：缺依赖只报 `BLOCKED`；非本地执行主机会被拒绝。
4. **基线不跨重启**：重启后必须重新建基线才能做 `compare`。
5. **Team 要手动叫醒**：继承官方 Team 机制——任务派出去不会自动唤醒成员，需要 Lead 发消息叫它；`write_scopes` 也不是文件锁。
6. **没有浏览器工具**：前端页面好不好看，得靠你贴截图或换带浏览器的预设来看。

## 常见问题

**能一键把 lint、测试、CI 全配好吗？**
不能一键全自动，也不会替你装依赖。但可以先把要补的配置列成预览给你看，你批准后再写，已有文件不覆盖。

**没有 `tsc`、没有浏览器工具，能用吗？**
能。没有的工具会如实报 `BLOCKED` 或跳过；自带零依赖兜底脚本会做 Node 语法检查和基础测试、Python 语法编译检查。页面视觉效果则需要你提供截图。

**Team 能完全锁住成员不越界吗？**
不能防住存心用 shell 绕过的模型。但能挡住正常文件工具在越界目录写入、挡住没有真实 PASS 凭证就点“完成”的行为。

**会自动替换默认预设或拦截 git commit 吗？**
都不会。默认预设不变；收尾提醒默认关闭，开了也只是提醒，提交拦截请交给 CI。

**菜单里找不到预设？**
先确认是**新建任务**（旧会话不会换预设），并检查 Plugins 页里 `preset-environment-first` 是否启用。CLI 装的还要确认 profile 名字（比如 `web`）和你打开的窗口是同一个。

## 设计出处

这套预设把 [Lauren Tan（Poteto）](https://github.com/poteto) 在 5 场公开分享里的主张落地成了工具与人格（项目早期整理笔记用的标题与部分正式单集名略有出入，下面已分别标注）：

1. **Syntax 播客**：笔记记作《Poteto's secret to quality AI Code》，对应官方单集 [#1064《Stop writing markdown for your AI》](https://syntax.fm/1064)（嘉宾 Lauren Tan，已核对官方 RSS 简介）。
2. **AI Engineer 演讲**：[《All Code Is Slop (Except Mine)》](https://www.youtube.com/watch?v=O_zcc6Xl12g)（已核对 YouTube 原视频标题）。
3. **《Lauren Tan Reveals How 30+ AI Agents Ship PRs While You Sleep》**：原标题未能在公开检索中精确定位到唯一视频，[点此按原标题检索](https://www.youtube.com/results?search_query=Lauren+Tan+Reveals+How+30%2B+AI+Agents+Ship+PRs+While+You+Sleep)。
4. **《Why Bots are Hot》**：[点此按原标题检索](https://www.youtube.com/results?search_query=%22Why+Bots+are+Hot%22+Lauren+Tan)；同主题的 Latent Space 访谈原视频为 [《Why AI Agents Are Turning Into Bots — Lauren Tan & Matt Palmer》](https://www.youtube.com/watch?v=wyM8cSv85hk)。
5. **《SpaceX Engineer, Lauren Tan (Masterclass)》**：[点此按原标题检索](https://www.youtube.com/results?search_query=SpaceX+Engineer+Lauren+Tan+Masterclass)。

想交叉核对 Poteto 的原始访谈、演讲和原帖清单，可查社区整理的一手[信源台账](https://poteto.fyi/sources)。

核心取舍只有三条：

- **顺序**：先代码结构、类型和 API，再测试和运行时验证，最后才是文字规则（`AGENTS.md` / skill）。
- **记忆**：代码库和检查命令比记忆文件更可靠——同一次错别犯两遍，第二遍就把它写成检查。
- **克制**：Poteto 在特定项目里“禁掉 99% 注释、禁用 `useEffect`”的激进做法不照搬；仓库已有的规矩优先，跟当前任务无关的大重构只提建议不动手。

## 开发与许可

- **跑测试**：在本目录执行 `npm run check`（语法检查 + `node --test`）。Host 冒烟测试需要本机已构建的 `@deepseek-ai/dsh` CLI（`npm run test:host`、`npm run test:m2-host`）。
- **反馈问题**：到 [Issues](https://github.com/bronzecatlin86/dsh-environment-first/issues) 提交现象、用到的预设和 `verify_environment` 原始输出。
- **详细文档与参数**：[docs/verification-and-team.md](docs/verification-and-team.md)；版本变更见 [CHANGELOG.md](CHANGELOG.md)。
- **许可证**：[MIT](LICENSE)。
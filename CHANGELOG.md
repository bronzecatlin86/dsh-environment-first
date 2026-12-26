# Changelog

本文件记录 Environment First bundle 的变更。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本遵循语义化版本。

## [Unreleased]

## [3.1.0-beta.9] - 2026-12-26

### Added — 成员常驻池与受控自主协作（M1–M3）

以下四个开关全部默认关闭，只由 Lead 通过 `team_orchestrate(action:"set_pool_config", …)` 显式开启并持久化到根账本；关闭任一开关只停止该类**新**行为，不粗暴撤销在途租约或丢弃未决事务（未对账预占继续由对账器推进收口）。官方 Team 板始终是唯一任务状态源，成员池只是可从账本重建的索引。

- **M1a 逻辑成员名册 + 调度基线**（`lib/member-pool.js`、`lib/pool-metrics.js`）：账本 `state.pool` 维护可重建的成员池名册（稳定编号如 `builder-1`、角色、1–3 个 `domainTags` 软标签、任务/会话履历）；`team_acceptance(action:"plan")` 新增可选 `domainTags`。派单优先选同 role 的空闲逻辑成员（`domainTags` 亲和排序，匹配不到允许跨标签；critic 永不复用，已交报告但任务仍 `in_progress` 的成员不算空闲）；默认 `reuseSession=false` 时每次仍新开执行会话。统一容量闸门 `canSpawnMore` 同时检查池活跃成员软上限 6 与宿主槽位。`team_orchestrate(action:"status")` 额外报告成员池与调度基线指标（任务等待时间、执行会话启动数、Lead 人工干预计数、验收积压、成员忙闲数；**复用率本身不是成功指标**）。
- **M1b 同会话上下文复用**（`reuseSession`，默认关闭）：仅当成员空闲、上次执行会话仍存活且 `idle`、无未关闭 turn/未响应 `tool/call` 且无未终态租约时，才向该旧会话发送新简报；任一条件不满足即退回新开执行会话（逻辑成员身份延续）。复用会话的写入由不可变三态 `turnLease` 控制：`turn/start` 先 `pending`，仅首个恰为一条且匹配 `authorizedBriefMessageId`/`[brief-id:…]` 的 `user/message` 批次（且 `turn/start.seq > authorizedAfterSeq`）进入 `authorized`，混合批次或不匹配永久 `denied`；写守卫按 `execution.callId → turn` 校验当前唯一未终态租约三元组与 `writeScopes`，旧 turn/旧 epoch/旧 dispatchKey 的迟到写一律拒绝。复用会话报告首行必须为 `[report taskId=… dispatchKey=… epoch=…]`，缺 tag 或不匹配不写 `lastSummary`、不触发 done/auto。送达幂等：`sendMessage` 超时先 `readEvents` 核对 `dispatchKey`/`brief-id` 是否已进会话日志，已送达绝不重发，未送达才回退新会话。真实宿主事件契约仍待 P0-reuse 探针，开关保持默认关闭。
- **M2a 受控认领与公共准入**（`pullClaim`，默认关闭）（`lib/orchestrate-tool.js`、`lib/orchestrator.js`）：成员可用 `team_orchestrate(action:"claim", taskId, expectedRevision)` 接受邀请，或用 `decline:true` + `note` 婉拒（仅记录为该成员的不匹配参考，不改官方板、不写租约、不惩罚）。`claim`/`decline` 仅限非根成员且强制 `exec.agent.session.id` 本人，critic 任务不可认领；`pullClaim=false` 时拒绝并提示走正常 `advance`。认领在根级串行临界区以 `pool_reservation` 状态机（`reserving → committed/rolled_back/reconciling/frozen/awaiting-replan`）先持久化预占、再写 `member_role`、再以 Lead 身份对官方板 `reassign` CAS；仅明确的 revision/状态冲突才回滚 `member_role` 并 `rolled_back`，普通抛错/超时/无法辨识一律按结果未知标 `reconciling` 冻结写权、绝不猜测回滚；成功后核对 `workEpoch` 与 plan 仍有效，才写正式 `dispatch_lease` 并由**独立执行会话**承接正式简报（认领/邀请会话不持租约、无写权）。`checkTaskDispatchable` 统一 `planAdvance` 与 `claim` 的准入（已 enroll、上游完成且凭证有效、写域不与未终态租约重叠、未对账预占优先拒绝）。
- **M2b 对账恢复 + 候选邀请**：新增 Lead-only `team_orchestrate(action:"reconcile")`，按**最新官方快照**分支、绝不用时间宽限猜测：官方归属仍是预占成员且 revision/workEpoch/plan/无其他租约全部确认才幂等补写正式租约并 `committed`；确认不了转 `awaiting-replan` 冻结；owner 为第三人或仍为原 owner 且 revision 未推进时保持冻结交 Lead；回滚释放仅当官方 `reassign` CAS 成功、revision 推进且紧接 `getTask` 复读一致（三重一致）才 `rolled_back`。`pullClaim` 开启时，`advance` 会对本次未派出的就绪任务向**最多 2 个**空闲匹配成员发候选邀请（同 task+member 去重不再重复，60s 窗口以 `expiresAt` 记录，`advance` 派单优先；邀请不写板、不建租约、不授写权）。
- **M3a 受控横向协调**（`peerCoord`，默认关闭）（`lib/peer-coord.js`、`lib/roles.js`）：开启时 builder 可向**同一根树内另一 builder** 发 `send_message`，首行必须匹配 `^[coord:(contract|order|conflict|blocker)] task=<任务 id>`（任务 id 须为官方板/账本已知），同一会话 10 秒内 ≤2 条、单 turn ≤3 条（仅成功消息消耗额度，turn 边界重置 per-turn 次数但 10s 窗口继续生效）；消息不赋予任何权限/依赖/验收/写域，写守卫仍只认官方 `writeScopes` 与有效租约。关闭时 builder 仅可发给 Lead，scout/critic 维持原规则；跨树或发给非 builder 一律拒绝。
- **M3b 预算内自动扩容与无租约上下文轮换**（`autoScale`，默认关闭）：挂在现有 auto-advance 节流周期内，不新增调度器。全部条件满足才自动 +1 并派 1 个任务：该角色（builder/scout）有 ≥2 个 `pending && ready`、已 enroll、通过 `checkTaskDispatchable`、无活跃 dispatch 且未被本轮 advance 选中的任务，其中 ≥2 个 `writeScopes` 互不重叠；该角色池内空闲逻辑成员为 0；`canSpawnMore` 允许（池活跃 <6 且宿主槽位 >1）；无验收积压（无已交报告且超 5 分钟未 completed 的任务）且宿主审批策略不是 `never`。每次自动扩容后冷却 30 秒；条件不满足时只向 Lead 按不同原因各提醒一次（去重）。关闭时既不自动扩容也不轮换；开启后轮换仅对无未终态租约成员生效：上下文占比 >70%（可读取时）或累计跨领域完成任务 >8 时标 `retired`（保留领域标签与履历），下次派单开新 session 替代，持租约者不中途轮换。
- 上述开关默认全关且独立降级：关闭只停止新行为，已发邀请自然到期，`reserving/reconciling/frozen/awaiting-replan` 未决预占继续由对账器推进并持续受写守卫与准入保护。验证边界：当前会话审批策略为 `never` 时 `verify_environment` 仍返回 `BLOCKED`（零执行、零审批请求），机器验收与 M1b 真机复用探针均属**未验证**，不得宣称 PASS。

### Added

- `environment_audit`（及无清单时的 `detect`）在根目录自身没有可检测检查项时，会浅层下钻子目录（最多 3 层、最多 8 个项目目录，跳过 `node_modules`/`.dsh`/隐藏目录）发现嵌套项目（如外层仓库目录或空壳 monorepo 根目录下的插件包）。子目录检查 ID 带 `<cwd>:` 前缀、`cwd` 指向子目录，`environment_audit` 输出额外列出 `Project directories found below workspace root` 与每条检查的 `cwd`。

### Fixed

- 元认知型 Lead（角色不漂移）：Team 模式下 Lead 不再亲自读代码/跑 shell/改文件/直拉通用子代理，而是作为决策与验收中枢工作。
  - 新增 `skills/lead-orchestration`：以「触发条件 + 思考动作 + 一句核心自问 + 分支出口」组织的派活与元认知手册（区分讨论/点头/动工授权、证据时效、耦合与接口契约、反作弊验收、静态调查能力边界、U-turn 停派清理），覆盖 20+ 种用户输入形态。
  - 双层工具收权（仅根 Lead 且 Team 开启）：`tools.guard` 执行时拒绝 `bash/read/grep/glob/read_image/edit/write/apply_patch/subagent/subagent_fork/run_code` 与 `environment_scaffold(dryRun:false)` 并给出派单引导；`tools.restrict({ deny })` 同步隐藏其余工具 schema（宿主保留的 `run_code` 不可经 `restrict` 命名，由执行 guard 拦截）。`reconcileLeadPolicy` 随 Team 开关、自动开启、恢复与销毁幂等挂摘，绝不限制成员（子代理为独立平级 scope，不继承 Lead 限制）。
  - 移除模拟用户消息（`agent/pre-step` 伪 `role:'user'`）的 Planning Nudge 注入；`TEAM_PROTOCOL` 只对根 Lead 渲染，删除冲突的「Do useful work yourself when fastest」，新增 Lead 专属角色段（引用 `lead-orchestration` skill）与结构化「项目态势面板」section（仅任务 id、状态枚举、依赖/决策门、凭证计数、审批策略，绝不插入成员报告原文或任务标题）。
  - `team_acceptance` 新增只读 `action:"inspect"`：按任务返回板状态、登记标准、派单轮次、标明自述与过期轮次的成员报告、凭证有效性及当前审批策略，不读文件、不写账本，给 Lead 提供「验收观察窗」。
  - 环境维护写守卫：非根环境维护者直接修改 `.dsh/verify.json` 必须同时满足「被指定为维护者 + 持有已登记且 `in_progress`、写域精确覆盖 `.dsh/verify.json` 的任务」，`.dsh/team-ledger` 永不直写。
  - 审批阻塞可解释：审批策略为 `never` 时，`verify_environment` 保持零审批请求/零命令执行，并在阻塞原因中明确告知切换为 `ask` 进行单次授权（绝不自动降级 manual 冒充通过）。
- 修复“在空白会话里先创建了 Agent、首条消息前才切换到 Environment First Team 预设”时 Team 模式不会自动开启的问题：`team.js` 现在监听 `agent-preset/selected`，在事件发布后的微任务里检查最新预设、子属事件中是否有历史 `team/mode` 选择以及是否已到首轮，满足条件时自动开启官方 Team；seeded 会话仍在分叉创建新 Agent 时开启，resume 会话保守保持原有选择。
- 修复 `team_orchestrate` 在未配置 `modelPool` / 显式模型时直接继承 Lead 当前模型、绕过 DSH「子智能体默认模型」设置的问题：现在优先使用宿主的 `subagentModelSelection.defaultRoute()`（即设置中的默认子代理模型），未配置时才回退到 Lead 模型；`modelPool` 仍保持最高优先级。
- 子目录检查链路同步修正：`checkPrerequisites` 从检查自身 `cwd` 向上查找 `node_modules`（兼容 monorepo 依赖提升到根目录）并支持 `file` 前置条件在子目录解析；`checkFingerprint` 纳入子目录配置/脚本引用文件的哈希，子项目 `package.json` 变化会使旧基线正确失效；生成的 CI 工作流对非根目录检查写入 `working-directory`。
- 不再把仅供子代理使用的 `scout`/`critic` 角色注册为顶层 Agent 预设，避免它们出现在用户新会话预设选择器中；scout/critic 子代理改用 `environment-first-team` 组合，并由 `team.js` 在 `agent/created` 中依据根账本持久化的 `member_role` 施加 agent 作用域 `tools.restrict`（仅 7 个只读工具）与对应角色 persona（首次请求及冷恢复均生效），运行时 `tools.guard` 继续作为第二层防线。

### Verification

- `npm run check`：302 项测试全部通过（语法检查、导入检查与 `node --test`）。
- `npm pack --dry-run` 文件清单核对通过（45 个文件，含运行模块与文档）。
- `npm run test:host`（真实 DSH 隔离 Host 冒烟）、`npm run test:routing-host` 与 `npm run test:real-approval-host` 通过。
- 已知失败（HEAD `1caa442` 上已存在，本版仅升版本号未改行为）：`npm run test:m2-host` 的 `orchestration-host` role-p1 断言 `toolsClean` 失败——探针按「工具列表不含 `bash`」统计只读成员，Lead 收权后 Lead 工具列表也不含 `bash` 且含 `verify_environment`/`team_orchestrate`，被误计入只读列表；实际 4 份 scout 工具列表均为只读白名单，`hackedFileExists:false`、`leadReceivedReport:true`。
- 未验证：真实 LLM 多轮 Team 会话、Web GUI 人工审批点击与 GUI；正式版与 RC 门禁仍未满足。

## [3.1.0-beta.8] - 2026-12-25

### Fixed

- 修复证据日志文件头的 `# command:` / `# checkId:` 未脱敏，导致检查命令中内联的密钥（如 `Authorization: Bearer ...`）以明文写入 `.dsh/evidence/*.log` 的问题；文件头与正文统一经过 `redactSecrets`。
- 修复本地截断时文件头 `truncatedLocally` 与实际不一致的问题：先生成最终正文并确定截断状态，再生成与实际一致的文件头。
- 修复 `verify_environment` 的 `BLOCKED`／`SKIPPED` 等非决定性结果写入 `task_verify_outcome` 后清零连续失败计数、抹掉 Attack the Premise 触发信号的问题；现在只有真实 PASS／可比无新增回归，或带诊断签名的真实 FAIL 才更新失败 streak。
- 加强脱敏覆盖：支持引号内含空格的密码值（如 `password = "my secret passphrase"`）以及大写复合凭证变量（如 `NPM_TOKEN=...`），并保持普通 `token` 变量名不被误伤。
- 证据日志写入改为「同目录临时文件 + 原子 rename」；已存在但内容不匹配哈希的残留/损坏文件会被重写修复，保证 `evidenceRef` 恒等于落盘文件字节的 sha256。
- 官方任务板修改 `subject`／`description` 现在会推进任务 `workEpoch` 并使旧凭证失效（账本事件观察、对账、`team_acceptance` status 以及 `complete` 守卫的 live 检查全路径生效，不再等下一轮事件才拦）。
- 修复 Stop 守卫在已有活跃派单的任务上跨回合反复 steer（DSH 中 `steer` 进入 next-step 会开启新 turn，可形成自激提醒循环）：改为按任务状态签名去重，同一未变化状态只提醒一次；状态变化或新汇报才再次提醒。
- 账本完整性：`applyLedgerEvent` 先校验事件再更新 `seq`/`appliedEventIds`；非法或未知事件被拒绝时不消耗序号/幂等键；`commitBatch` 任一事件无效则整批拒绝不写 JSONL；冷加载发现非法事件时标记账本为 unhealthy（fail-closed）。
- 幂等重复 `team_acceptance(action:"plan")`（同一 criteria/scopes/任务标题描述、`workEpoch` 不变）现在保留 `lastSummary`、`lastSummaryEpoch`、`failureStreak`，不再静默抹掉 builder 汇报与 Attack the Premise 计数。
- 凭证 `definitionFingerprint` 匹配改为 fail-closed：当前定义缺失（检查被移除/未知）或候选凭证缺少指纹时不再放行旧 PASS。
- `forbidSharedPool` 现在只跳过共享凭证池写入，仍会写入任务专属 explicit 凭证（原实现会连带丢弃任务凭证；目前无调用方传此标记）。
- 任务标题/描述变更判定改用完整规范化文本的 sha256 指纹（显示用 `subjectSnapshot`/`descriptionSnapshot` 仍截断存储），超过 4000 字符的描述尾部修改也会推进 `workEpoch` 并使旧凭证失效；旧条目仍兼容截断快照比较。
- 证据日志截断改为按 UTF-8 字符边界切分，不再切出半个多字节字符；文件头的 `command`/`checkId` 字段先限长再脱敏，超大输入也能保持头部有界。
- 修复 `redactSecrets` 的 URL/大写环境变量正则在大段单行输出上的灾难性回溯（100 万字符输入约 150ms，原先会卡死）；限定 scheme/变量名前缀长度。

### Verification

- `npm run check`：161 项测试全部通过；`npm run test:host`、`npm run test:m2-host`（orchestration + routing）与 `npm run test:real-approval-host` 全部通过。
- `npm pack --dry-run` 文件清单核对通过（41 个文件，含运行模块与文档）。
- 从干净 clone 复验 `npm run check`、`npm pack --dry-run` 与宿主测试后创建注释标签。
- 未验证：真实 LLM 多轮 Team 会话、Web GUI 人工审批点击与 GUI；正式版与 RC 门禁仍未满足。

## [3.1.0-beta.7] - 2026-12-25

### Added

- **可回读证据日志与内容寻址凭证**（`lib/evidence.js`）：每次真实执行的检查将脱敏后输出落盘至 `.dsh/evidence/<hash>.log`（`0600` 文件 / `0700` 目录，上限 128 KiB，超出保留首尾并在文件头标记截断，最多保留最近 100 份）。`evidenceRef` 定义为该落盘文件精确字节的 sha256，可用 `sha256sum` 直接复核。脱敏统一施加于返回给模型的摘要、`extractDiagnostics`（防密钥随 recurrence 写进账本）与落盘文件；`workspaceFingerprint` 精确忽略 `.dsh/evidence` 子目录，写日志不触发验证前后快照漂移。
- **同因连续失败触发 Attack the Premise**（`lib/orchestrator.js` + `task_verify_outcome` 账本事件）：同一机器任务连续 2 次验证 FAIL 且失败签名（排序后的 `checkId:diagnosticId` 哈希，精确匹配、允许同 epoch 内连续失败）相同时，账本置 `premiseChallenge`；后续 `advance`/`retry` 派单简报自动注入 Attack the Premise 指令（先写探针验证共同假设再改代码）。签名变化或 PASS 自动清零。不将自然语言自述设为验收硬门禁。
- **Critic 报告实证分级**（`cordis.patch.yml` critic persona、`orchestrator.js` 简报、`team_acceptance(plan)`）：critic 固定输出 `## Observed`（带 `file:line`、触发路径、复现建议，明确未做运行时复现）与 `## Hypotheses`（不阻塞验收）；`role:"critic"` 拒绝 `mode:"machine"` 登记并指引使用 `mode:"manual"` 由 Lead 实跑确认后 `team_acceptance(verify)` 签署收口。只读工具白名单保持不变。
- **项目级真机验证参考**（`skills/verify-first/references/app-verification.md`）：按需参考（不自动建文件、不改 scaffold），提供 Launch / Doctor / Drive / Evidence / Cleanup / Helpers 六段模板、每功能 feature 文件结构、首跑自证门槛（含清理后证据存活）、`doc drift` / `harness gap` / `product gap` 三分流维护纪律（product gap 绝不改产品代码凑绿）以及通过 `environment_scaffold` 将驱动脚本作为 `kind:"custom"` 检查接入 `verify_environment`（fresh approval）的路径。

### Fixed

- 修正 `TEAM_PROTOCOL` 与 `verify-first` 技能中「非编排协作者可自调 `verify_environment`」的不准确表述：所有委派子会话（含普通 `subagent`）均受宿主 `approvalPolicy: "never"` 约束，统一改为具备宿主审批能力的会话验证、其余协作者汇报证据。
- 修复经 `team_orchestrate` 派生的 builder 在真实 DSH 宿主下无法完成机器验收的断链：DSH 委派创建子会话时固定写入 `approval/policy: "never"`（`captureDelegatedPolicyOverrides`），而既有 Host probe 全部 monkey-patch 了 `ctx.approval.request`（及 `overrideOf`）掩盖了该行为。改为「builder 本地沙箱自测 + `send_message` 汇报并保持 `in_progress`，Lead 在自身开放 turn 内逐任务调用 `verify_environment({ taskId, checkIds })`（点名任务相关检查使快照哈希与单任务 `writeScopes` 对齐）并由 Lead `complete` 收口」。保留每条检查一次独立审批，不引入自管授权票据、不放宽宿主审批策略。
- 修复账本 `explicit` 凭证的 `workspaceHash` 过期时遮蔽共享凭证池（`checkPool`）中同检查、正确快照与定义的更新 PASS：改为合并候选并按定义过滤、取最新 `seq`。
- 官方板任务 `completed` 同步到 `board_seen` 时自动将未收尾的活跃 `dispatch` 标记为 `done`，避免 Lead 代收口后残留租约占用 `activeScopes` 阻塞后续重叠任务推进。
- Team Stop 守卫识别「builder 已汇报待 Lead 验证」与「凭证已 VALID 但任务仍 `in_progress`」，提醒 Lead 执行 `verify_environment` / `complete`，而不是去唤醒已交付的 builder。

### Changed

- `team_orchestrate` 的 `set_auto` 在机器任务汇报后等待 Lead 验证（或已有有效凭证待 complete）时，以新停机原因 `lead-verification-required` 只通知 Lead 一次并停止后台派单，由 Lead 验收后自行决定是否重新开启。
- 精简 `TEAM_PROTOCOL` 中与工具 schema 重复的参数说明并更新分工描述；`verify-first` 技能同步 Lead 代验闭环。

### Verification

- `npm run check`：146 项测试全部通过；`npm run test:host`、`npm run test:m2-host`、`npm run test:real-approval-host` 全部通过。
- 新增 `npm run test:real-approval-host`（`tests/real-approval-host.mjs`）：不替换 `ctx.approval.request`/`overrideOf`，仅经正式 `ctx.on('approval/request', ...)` answerer 授权 Lead 请求，用 mock LLM 驱动真实 agent loop（保证 turnOpen）验证子代理 `never` 拦截零审批弹窗、Lead 两个不同 `writeScopes` 任务各自产生 `asked/decided('allowed-once')`、写 marker 证明真实执行、凭证签发、`complete` 放行与 dispatch 收尾 `done`。已通过。
- 未验证：真实 LLM 多轮长链路与 Web GUI 审批点击交互。

## [3.1.0-beta.6] - 2026-12-25

### Fixed

- beta.5 缺陷收口：auto-advance 增加 `dispose()` 并在插件卸载时清理 timer/状态；后台自动推进在派发前跳过 ready 的 manual 任务并交给 Lead（不再刚派单即 `manual-acceptance-required` 停机）；`turn/end` 时通过 `extractLatestReportText` 补录 assistant 最终文本摘要；`cooldownBaseMs` 随派单租约持久化并在 route_health 重载事件中生效；复用成员不再消耗 route cursor/half-open，派单失败不残留 `halfOpenStart`；完成守卫与人工签署统一使用官方板 live `effectiveScopes`；M3 复发统计仅使用有效任务引用并在创建提案前按 subject 去重；npm 包加入 `docs/` 与 `CONTRIBUTING.md`。

### Verification

- `npm run check`：135 项测试全部通过；`npm run test:host` 与 `npm run test:m2-host`（orchestration + routing Host）通过；`npm pack --dry-run` 39 个文件，包含 `docs/` 与 `CONTRIBUTING.md`。
- 顾问已确认 beta.5 缺陷清单：8 项成立并已修复，auto-advance 配置不持久化保留为设计选择并在文档明确。
- 未验证：后台 `set_auto` 真实 LLM 多轮长跑、三臂 A/B 评测、真实 Web UI 审批与 GUI；正式版门禁仍未满足。

## [3.1.0-beta.5] - 2026-12-25

### Added

- M2.5b 可选后台自动推进（默认关闭）：`team_orchestrate(action:"set_auto", enabled:true, wallClockMs?, maxAttempts?)` 开启后台去抖自动推进（400ms 合并多次成员回合/任务事件）。后台推进**只派 `pending` 且 `ready` 的已纳管任务**，绝不重派 `in_progress` 任务，也不自动建任务；遇以下停机条件立即停止并仅向 Lead 发送一次 steer 通知：`manual-acceptance-required`（有 manual 判据待 Lead 签署）、`max-attempts-reached`（默认单任务 2 次）、`budget-exhausted`（默认 30 分钟墙钟预算）、`delivery-reconciliation-needed`。`set_auto(enabled:false)` 或 `cancel` 可随时停止。
- M3 自我演进复发自动提案：`lib/recurrence.js` 从真实 `verify_environment` FAIL 结果中提取稳定 `checkId + diagnosticId`（排除超时、BLOCKED、SKIPPED；compare 模式仅统计可比的新增诊断 `new`，排除基线既有问题）按**独立任务数**累计（同一任务重试只算一次）。当同一诊断在 ≥2 个不同任务中出现且尚未提案时，自动在官方板 `createTask` 一张去重的“环境固化提案”任务并持久化标记（绝不自动改 CI，交由 maintainer 用 `harden-environment` 技能评审落地）。

### Verification

- `npm run check`：133 项测试全部通过（新增后台推进去抖/停机/单次通知单测与跨任务复发去重提案单测）。
- `npm run test:host`（M1 跨进程回归）与 `npm run test:m2-host`（角色隔离、四崩溃点恢复、429 模型冷却故障转移）全部通过。
- 冻结前在 `environment-first-preset/` 实跑 `npm run test:host`（M1 跨进程重启与坏账本 fail-closed）与 `npm run test:m2-host`（角色双层只读隔离、四个派单崩溃点跨进程恢复、429 模型冷却故障转移）全部通过；真实模型 `example-provider/example-model` 基础闭环在 `3.1.0-beta.4` 上已连续多次验证通过。
- 未验证缺口：后台 `set_auto` 在真实 LLM 下的多轮长跑、三臂同预算 A/B 对照评测、真实 Web UI 审批点击与 GUI；正式版与公开上架门禁仍未满足。


## [3.1.0-beta.4] - 2026-12-25

### Added

- M2.5a 最小异构模型路由（开发中）：`team_orchestrate(advance)` 新增可选 `modelPool`（持久化到根账本）与 `cooldownBaseMs` 参数。按角色能力亲和度（builder 偏好 `coding`、scout 偏好 `fast`、critic 偏好 `review/reasoning`）与 `costTier` 选择模型作为子代理 `agentOptions` 传入。429/5xx/overloaded 错误触发指数退避冷却（默认 30s 起、封顶 8 倍）与半开探测恢复；`ETIMEDOUT`/普通超时只记录 `lastTimeoutAt` 不冷却线路。冷却健康状态持久化到账本重启不丢；模型池为空或省略时保持原有单模型行为。已补充路由单测（4 项）与真实隔离 Host 429 故障转移测试（`test:routing-host`，验证 `p-fail` 返回 429 冷却后下一任务自动切到 `p-ok`）；`npm run check` 131 项、`test:host`、`test:m2-host` 全部通过，并在真实模型 `example-provider/example-model` 下用 `modelPool` 跑通完整闭环（模型池持久化成功、首轮 `workEpoch=1` 凭证精确落账、任务全部完成）。
### Changed

- M2.1 协议收口：`team_acceptance(plan)` 支持按任务指定 `role`（builder/scout/critic）并持久化，`team_orchestrate(advance)` 在混合 DAG 中自动按任务角色派生，无需 Lead 分批调用；交接摘要改为结构化解析 `send_message` 参数与 `assistant/message` 文本块（成员向 Lead 汇报时即时记录 `lastSummary`，任务完成时兜底捕获），下游自动接力；统一 `effectiveScopes` 与 `isExternalOwnerChange`（编排器自身的派单分配不再误触发 workEpoch 递增），写守卫/重叠检测/验证快照统一采用官方板实时 `writeScopes`。

### Verification

- 新增 `tests/m2-1-hardening.test.js`（127 项单测通过）；新增 `tests/llm-smoke.mjs`（`npm run smoke:llm`，使用真实模型 `example-provider/example-model` 在隔离 Host 与独立临时工作区闭环验证：基线 → 建 scout+builder DAG → 纳管指定 role → 自动派 scout → scout 汇报 → Lead manual 验收 → 派 builder（携带上游摘要与 dispatchKey）→ builder 真实 verify PASS 并 complete → Lead compare 集成验证）。连续 5 次真实模型运行全部一次通过（零人工纠偏），且修复后首轮派单 `workEpoch` 稳定为 1。

## [3.1.0-beta.3] - 2026-12-25

### Added

- M2 非阻塞编排（开发中，`Unreleased`）：新增 `team_orchestrate` 工具（`advance` / `status` / `retry` / `cancel`）。`advance` 只推进已通过 `team_acceptance(plan)` 纳管的任务并立即返回（绝不长阻塞 Lead 模型循环），未纳管任务列入 skipped 并提示先登记。派生使用 `ctx.subagents.startActivation`（`delivery:'caller'` 不向 Lead 模型发唤醒通知），遵循 `reassign` → 持久化 `dispatch_intent` → 投递 → `dispatch_ack` 顺序并带唯一 `dispatchKey`。跨进程重启对账发现上一进程的休眠成员不可用时，作废旧 lease 并开启新 workEpoch 派生新成员会话，绝不向失效句柄盲投。`retry` 先撤销旧 lease、中断旧成员并推进 epoch 后，**使用全新成员会话派单**以隔离旧上下文副作用；无法确认旧成员停止时标记 `reconciliation_required` 防止同一写域并发接管。
- 角色隔离与显式凭证（M2）：新增只读预设 `environment-first-scout` 与 `environment-first-critic`（原生 `tool-registry-native` `allow` 仅开放 `read/glob/grep/read_image/environment_audit/send_message/list_agents`，并挂载官方 `tool-subagent-control` 让只读成员能通过 `send_message` 向 Lead 汇报；只读成员不直接完成官方任务，由 Lead 验收后完成），并在全局 `tools.guard` 中叠加按角色 `sessionId` 的运行时白名单拦截（角色映射落盘持久化，跨 Host 冷恢复后仍有效）。`verify_environment` 新增 `taskIds`（Lead 批量合并验证）与 `dispatchKey`（编排成员必填）参数：成员验证必须同时匹配宿主 `sessionId`、活跃租约、`attempt` 与 `workEpoch`；缺失/过期租约（含验证中途被 retry/cancel 撤销）一律拒绝执行或拒绝入账，且不污染共享凭证池。写守卫增加执行租约校验：租约被取消的持有者或与他人重叠租约冲突的写入被拒绝。
- M2 收口修复：`planAdvance` 使用规范化前缀匹配检测 `src` 与 `src/a.js` 这类写域重叠；`team_orchestrate` 死成员恢复改为对未确认 `intent` 撤销旧 lease、推进 `workEpoch` 并派生新成员接管（旧 key 失效）；补 `startActivation` 后崩溃 failpoint；工作区根目录统一优先读取 `ctx.workingDirectory.get(session)`；工具描述明确 `role` 作用于本次 advance 选中的所有任务。
- 上游摘要接力与失败上下文自动注入：任务完成时捕获执行报告摘要（`lastSummary`），下游 `advance` 派单自动拼接 `blockedBy` 已完成上游任务的摘要（单条 ≤4000 字符、总预算 ≤16000 字符）并标明 epoch/时间与“仅为交接摘要非凭证”声明；同时附带最近两次 `priorAttempts` 失败上下文。
- 只读角色汇报通道：scout/critic 预设挂载官方 `tool-subagent-control` 并开放 `send_message`、`list_agents`，但角色 guard 限制只读成员**只能向 Lead 发消息**（禁止 peer 私聊），派单指令明确要求只读角色向 Lead 汇报、由 Lead 验收完成官方任务。

### Fixed

- 写域重叠检查升级为规范化路径前缀匹配（如 `src` 与 `src/a.js` 视为重叠），防止并发 builder 交叉写同一目录。
- 工作区根路径解析统一优先读取 `ctx.workingDirectory.get(session)`；`ledgerStore.ensure` 增加 `loadedFromDisk` 修复先无路径初始化后带路径不加载磁盘的问题。

### Verification

- `npm run check`：124 项测试全部通过（含新增上游接力预算/内容测试、只读角色 Lead-only 通信限制测试、写域规范化重叠测试），模块导入完整性检查通过。
- `npm run test:host`（M1 跨进程重启与坏账本 fail-closed）与 `npm run test:m2-host`（角色首次请求工具列表与 bash 强执拦截、冷恢复后只读保持、四崩溃点 `after_start`/`after_reassign`/`after_intent`/`after_send` 跨进程恢复、旧/缺失 `dispatchKey` 零审批拒绝与正确凭证签发、验证中途撤销租约零入账）均在真实 DSH `0.4.0-alpha.1` 隔离 Host（仅官方 `dsh-base` + EFT，零第三方插件）通过。

## [3.1.0-beta.2] - 2026-12-25

### Added

- Team 可信验收账本（M1）：新增 `lib/ledger.js`、`lib/acceptance.js`、`lib/acceptance-tool.js` 与 `team_acceptance` 工具（plan/verify/retry/status/set_maintainer），在官方 Team 板之外只持久化判据、`workEpoch` 与验证凭证，不存第二套任务状态。机器凭证只能由 `verify_environment(taskId)` 的真实 `PASS` 或可比 `no-new-regression` 结果写入；人工验收凭证仅 Lead 可签；全部绑定检查定义指纹与工作区全文件流式哈希快照。
- 硬门禁与边界守卫：`tools.guard` 同步拦截无有效凭证的 `team_task_update(action:"complete")`、非 `in_progress` 任务写域外写入、非维护者写 `.dsh/verify.json` 或应用 `environment_scaffold`、以及文件工具直接写入 `.dsh/team-ledger`；`agent/turn-stopping` 协调提醒补充纳管任务完成但凭证已过期的检查。

### Fixed

- M1 硬化收口（依据交叉评审逐条修复）：凭证精确绑定当前检查定义指纹（`definitionFingerprint`），同槽位后续 FAIL 撤销旧 PASS；验证结果按开始序号 `capturedSeq` 排序，早启动晚完成的旧 PASS 不会覆盖新启动验证的 FAIL；验证开始/结束双重核对 `workEpoch` 与官方任务 `owner/status/writeScopes/subject/description` 及检查定义，中途变更一律拒发凭证。
- 账本升级与崩溃恢复：旧版 `.json` 账本自动迁移纳管判据并开启新 `workEpoch`（不复用旧凭证）后归档为 `.json.migrated.bak`；append-only JSONL 重放对进程崩溃产生的末尾残缺行做备份（`.partial-tail.bak`）并物理截断自愈，首行或中间行损坏一律 fail-closed；事件带 `eventId` 幂等去重。
- 失败关闭（fail-closed）：账本损坏、追加写盘失败或 guard 内部异常时，纳管任务 `complete` 拒绝放行而非退化回“未纳管”；快照使用无时间戳缓存的全文件流式哈希（>1MB 文件不再跳过，`capped` 超限时拒签）。
- `cordis.patch.yml` 启用官方 `agent-preset-registry`（仅 `disabled: false`，不改 `default` 配置，避免覆盖 profile 默认预设），确保最小非 web profile 下预设可激活。

### Verification

- 新增 `tests/ledger-boundaries.test.js`（旧格式迁移、崩溃残尾自愈、跨进程并发追加、乱序完成不覆盖、验证期间 revision/内容变更拒发凭证），全量 `npm run check` 117 项测试通过。
- 新增可重复的真实 Host 测试入口 `npm run test:host`（`tests/host-smoke.mjs`，在临时目录创建隔离 `DSH_HOME`，仅加载官方 `dsh-base` + EFT，零第三方插件）：跨三个独立 Host 进程验证①自动开启 Team、无凭证 complete 被拒、真实 `verify_environment` PASS 后 complete 放行；②`ctx.agents.resume` 重启同一根会话后任务板与有效机器凭证恢复、未签 manual 任务继续被拒；③账本首行损坏后新 Host 中 `team_acceptance` 拒绝写入并 fail-closed。

## [3.1.0-beta.1] - 2026-12-25

### Added

- 新增 `environment-first-team` 预设（界面名称 **Environment First Team**）：完整 Environment First 工具集接入官方 DSH Agent Teams 共享任务板与常驻子代理。预设行 `@local/dsh-environment-first/team`（`team.js`）在无保存选择的新建根会话首次请求前自动开启 Team（写 `team/mode`），注册 `team:environment-first` 协议段，并在 Lead 收尾时给出每轮一次的协调提醒；提醒只读官方任务板与成员状态，不运行命令、不请求批准，不新增并行任务板，也不提供自动唤醒桥或 `team_dispatch`／`team_wait` 工具。
- `package.json` 增加 `./team` 导出、`team.js` 打包项与语法检查；新增 `tests/team.test.js` 覆盖自动开启、协议段与协调提醒；`tests/preset.test.js` 更新为三个预设共享同一份 Persona 并检查 Team 预设结构。
- 团队验证闭环（P0）：`TEAM_PROTOCOL` 与 `verify-first` 技能新增团队工作流——Lead 并行写入前建立自己的基线并共享检查项／已知失败／环境约束，任务验收标准点名检查项，成员报告实际检查与 `PASS`／`FAIL`／`SKIPPED`／`BLOCKED`、稳定诊断和证据，相关写入结束后 Lead 用自己的基线做 `compare` 集成验证；`unknown` 与 `BLOCKED` 仍按原语义披露。对应测试覆盖协议与技能文本。
- 团队环境维护与复发强化（P1/P2）：Team 协议指定可轮换的环境维护者（默认 Lead）统一整合共享验证配置，其他成员只做 audit／预览／建议，并用官方任务依赖串行化环境变更；清单变化后重建验证依据。`harden-environment` 增加 Team 分支：同一稳定诊断跨任务／成员重复出现时评估固化为共享测试、lint、schema 或 CI 检查；一次性错误、审批拒绝、`BLOCKED`、超时与环境漂移不生成规则。相关协议与技能文本测试已覆盖。
- 文档：README 与使用说明补充 Team 预设的机制、用法和边界；在 DSH `0.4.0-alpha.1` 真实隔离 Host 中确认三预设均注册、Team 自动开启写入 `team/mode`，首次请求同时带官方 Team 工具与 Environment First 工具，并跑通“建任务 → 协调提醒一次 → 子成员 claim → Lead send_message → 成员 complete → Lead 读回”的真实协作闭环；提醒也能发现本轮完成任务新解除阻塞的下游任务。

### Changed

- 减负：常驻 Persona 由约 475 词精简到约 240 词，只保留工程判断原则、自主执行边界与验证真实性；移除“大任务先复述并确认”的强制要求，收尾不再要求固定的“环境改进”小节，工具调用细节与基线流程继续由工具描述和按需技能承担。
- 宿主 approval 策略为 `never` 时，`verify_environment`、`environment_scaffold` 与 Stop guard 在执行前读取 `overrideOf`／`config.policy`（并兼容 `effectivePolicy`），直接返回 `BLOCKED`／拒绝且不发送注定被拒绝的批准请求（结果带 `approvalRequested:false`，与会话覆盖后的实际拒绝区分）；`environment_audit` 报告当前有效策略。
- Stop guard 的 `advisory` 只对显式 `FAIL` 提醒；`BLOCKED`（权限不足、缺依赖、取消）不再触发纠正提醒。
- 新增 `environment-first-lite` 预设（界面名称 Environment First Lite）：与完整版共享同一份 Persona、三个环境工具与两个按需技能，用第一方 `@deepseek-ai/dsh-tool-registry-native` 的 `allow` 固定为 19 个工具；不含待办、子代理、子代理控制及继承的团队／会话工具，不引入任何第三方插件依赖。完整版保留。

## [3.0.0-beta.1] - 2026-12-25

### Added

- 迁移到 DSH `0.4.0-alpha.1`：更新预设对宿主工具注册、`ctx.tools.execute`、`ctx.approval.request()`、`ctx.shell`、`ctx.workingDirectory`、`agent/turn-stopping` 与 `agent.steer` 的兼容验证；在真实隔离 Host 中确认 `environment-first` 预设注册、三个插件工具与内置工具注册、逐条 approval、baseline／compare 和 Stop advisory／enforce 路径可用。
- 新增 DSH 0.4 非本地执行主机下 Stop 提醒跳过本地清单读取的回归测试与边界说明。

### Changed

- **宿主兼容性（破坏性）**：`engines.dsh` 由 `^0.3.0-rc.2` 改为 `^0.4.0-alpha.1`，不再声明支持 `0.3.x`；旧 `2.0.0-beta.1` 冻结标签仍只对应 DSH `0.3.0-rc.2`。
- Stop 提醒在 Session 选中非本地执行主机时直接跳过，避免把远端任务与本地工作区清单混用；三个工具保持本地限定，由宿主在调用前拒绝非本地目标。
- 插件图标替换为最终版 432×432 PNG（Q 版 Poteto + 验证徽章）：`./icon` 导出与打包清单由 `icon.svg` 改为 `icon.png`，旧 SVG 移除。

## [2.0.0-beta.1] - 2026-12-22

### Added

- `lib/manifest.js`：schema 2 归一化、旧 schema 1 只读兼容、未知 schema 拒绝、重复检查 ID 与越界路径校验、检查定义／依赖文件指纹。
- `lib/report.js`：`PASS`／`FAIL`／`SKIPPED`／`BLOCKED` 汇总、稳定诊断标识、覆盖信息解析、基线创建与 `new`／`existing`／`resolved`／`unknown` 比较。
- `lib/guard.js`：`off`／`advisory`／`enforce` 控制器；默认不执行，enforce 只运行显式选中的快速检查，并受预算、并发与最大纠正次数约束。
- `tests/` 与 `node --test`：模拟宿主、临时仓库 fixture 和 65 项行为测试，覆盖授权、执行边界、脚手架、验证语义与 Stop 提醒。
- 确定性复发实验（`tests/recurrence.test.js`）：fixture 的既有检查看不见隐藏缺陷；加入最小回归测试后失败、修复后通过、保留保护并重新引入缺陷时再次失败，修复后加无关改动不会误报。这是确定性实验，不是模型多次会话评测。
- Beta 发布前验证：`npm run check` 65 项通过；实际 `npm pack` 文件清单包含全部新增 `lib/` 模块；本机 `web` profile 以临时端口启动隔离 Host，无启动错误。

### Changed

- **破坏性**：`environment_scaffold` 改为 `planScaffold()` + `applyScaffold()`，默认 `dryRun:true`、`scope:"local"`、`includeCi:false`、`tooling:"none"`、`enableGuard:false`；参数由 `include_ci` 改为 camelCase，并新增 `scope`、`tooling`、`enableGuard`、`planId`。默认调用零写入；应用须宿主批准。
- **破坏性**：清单写入 schema 2。检查增加 `kind`、`cwd`、`timeoutMs`、`cost`、`scope`、`prerequisites`、`source`；guard 增加 `mode` 与 `budgetMs`。旧 schema 1 只读兼容，不自动迁移，不继承执行授权。
- **破坏性**：`verify_environment` 的结果与参数更新为 `PASS`／`FAIL`／`SKIPPED`／`BLOCKED`，支持 `mode:"baseline"|"current"|"compare"`、`checkIds`、`baselineId`；旧 `checks` 参数保留为别名。
- 所有检查命令改为逐条申请宿主 `ctx.approval.request()`；批准仅为 `allowed-once`，没有持久授权。缺失或拒绝批准、超时、缺失前置依赖与执行异常均为 `BLOCKED`。
- 检测到的 Node 工具改用本地 `node_modules` 路径，移除隐式下载的 `npx` 用法；依赖未安装时给出 `BLOCKED` 或显式前置条件，不自动安装。
- 新清单默认关闭 guard；旧清单的 guard 降级为 `advisory`。快速检查列表为空时保持为空，不再回退到全部检查。
- 修复混合 Node/Python 项目重复的 `baseline` 检查 ID（改为 `node-syntax`／`python-syntax`）；识别已有兜底脚本但标记为需要审查，不盲目信任。
- 脚手架只生成计划中的配置；已有配置不覆盖，预览后目标状态变化会使 `planId` 失效。CI 与项目工具配置为独立选项。
- 文档、人格与按需技能更新：不再把 Stop 提醒描述成无条件自动执行或强制安全边界；明确当前能力尚未在真实 DSH 会话验证。
- 插件图标改为 ☝️🤓 风格的 Q 版 Poteto：深棕长发、圆金框眼镜、笑眼和两颗大门牙，右手抬起食指，衣领处保留绿色验证徽章；浅蓝圆角底让图标在浅色和深色卡片上保持同样清晰。

### Security

- 项目清单不再包含执行授权；工具参数、清单内容和 `guard.enabled` 都不能替代宿主批准。
- 每条命令独立授权，批准期间清单变化不会执行新内容；没有 approval 服务时在宿主能力检查中明确报告，执行结果为 `BLOCKED`。
- scaffold 的 `dryRun:false` 仍需宿主批准；拒绝、取消或缺失授权时零写入。
- v1 清单只读兼容且不继承执行授权；未知 schema 禁止执行。

### Known limitations

- 真实 DSH 会话中的工具注册、审批 UI、Stop 提醒、基线生命周期与 GUI 展示尚未验证。
- 基线仅保存在当前会话内存中，不写盘；没有跨会话证据存储。
- 尚未实现事件驱动的首轮主动缺口探测与缓存；`environment_audit` 仍只做有限配置探测与清单报告。
- 未实现真实模型多次会话的对照评测，也没有证明“由于本次改造，后续普通 Agent 会被拦住”的复发证据。

## [1.0.0] - 2026-12-22

首个打包基线。

> 历史记录：下文的自动 Stop 门禁与 `environment_scaffold` 默认写入行为已被 `2.0.0-beta.1` 中的安全模型取代。

### Added

- Agent 预设 `environment-first`（显示名 **Environment First**）：环境改造工程教练人格，17 个插件行，包含文件、搜索、终端、网页、后台任务、提问、待办与子代理工具。
- 运行时插件（`index.js` + `lib/detect.js`、`lib/run.js`、`lib/scaffold.js`）：
  - `environment_audit`：识别 Node/TypeScript、Python、Go、Rust 技术栈、已有检查与缺口。
  - `environment_scaffold`：生成 `.dsh/verify.json`、Node/Python 兜底检查脚本、`.github/workflows/dsh-verify.yml`，并补写项目已声明工具的缺失配置（严格 `tsconfig.json`、ESLint 8/9 配置、`vitest.config.ts`、`ruff.toml`、`mypy.ini`、`pytest.ini`）；不覆盖已存在文件。
  - `verify_environment`：按清单或推断运行检查，输出 PASS/FAIL、耗时与有界输出尾部。
  - Stop 门禁：仓库存在 `.dsh/verify.json` 且 `guard.enabled !== false` 时，重跑快速检查；失败时经 `agent.steer` 最多拉回 2 次。
- 技能 `harden-environment` 与 `verify-first`，以及 `verify-first` 的 `references/property-tests.md`、`references/feature-map.md`。
- 中英文 locale、图标、README（含安装渠道与版本说明）。
- 版本管理：git 仓库、`CHANGELOG.md`、`RELEASING.md` 发布流程。
- 包元数据：`keywords`、`scripts.check`，`CHANGELOG.md` 纳入打包清单。

### Security

- `environment_scaffold` 不安装依赖、不覆盖既有文件；门禁只运行清单中的命令，命令失败如实上报。

### Known limitations

- `environment_audit` 之外的真实会话行为尚未验证；属性测试与 feature map 仅提供参考模板，不自动生成测试或文档。
- 生成严格 `tsconfig` 与 lint 规则后，既有代码可能出现大量报错，需要人工处理## [Unreleased]

### Added

- M2.5b 可选后台自动推进（默认关闭）：`team_orchestrate(action:"set_auto", enabled:true, wallClockMs?, maxAttempts?)` 开启后台去抖自动推进（400ms 合并多次成员回合/任务事件）。后台推进**只派 `pending` 且 `ready` 的已纳管任务**，绝不重派 `in_progress` 任务，也不自动建任务；遇以下停机条件立即停止并仅向 Lead 发送一次 steer 通知：`manual-acceptance-required`（有 manual 判据待 Lead 签署）、`max-attempts-reached`（默认单任务 2 次）、`budget-exhausted`（默认 30 分钟墙钟预算）、`delivery-reconciliation-needed`。`set_auto(enabled:false)` 或 `cancel` 可随时停止。
- M3 自我演进复发自动提案：`lib/recurrence.js` 从真实 `verify_environment` FAIL 结果中提取稳定 `checkId + diagnosticId`（排除超时、BLOCKED、SKIPPED；compare 模式仅统计可比的新增诊断 `new`，排除基线既有问题）按**独立任务数**累计（同一任务重试只算一次）。当同一诊断在 ≥2 个不同任务中出现且尚未提案时，自动在官方板 `createTask` 一张去重的“环境固化提案”任务并持久化标记（绝不自动改 CI，交由 maintainer 用 `harden-environment` 技能评审落地）。

### Verification

- `npm run check`：133 项测试全部通过（新增后台推进去抖/停机/单次通知单测与跨任务复发去重提案单测）。
- `npm run test:host`（M1 跨进程回归）与 `npm run test:m2-host`（角色隔离、四崩溃点恢复、429 模型冷却故障转移）全部通过。
- 三臂真实 LLM A/B 评测与真实 GUI 验收本轮未执行，仍为已知验证缺口。

## [3.1.0-beta.4] - 2026-12-25

### Added

- M2.5a 最小异构模型路由（开发中）：`team_orchestrate(advance)` 新增可选 `modelPool`（持久化到根账本）与 `cooldownBaseMs` 参数。按角色能力亲和度（builder 偏好 `coding`、scout 偏好 `fast`、critic 偏好 `review/reasoning`）与 `costTier` 选择模型作为子代理 `agentOptions` 传入。429/5xx/overloaded 错误触发指数退避冷却（默认 30s 起、封顶 8 倍）与半开探测恢复；`ETIMEDOUT`/普通超时只记录 `lastTimeoutAt` 不冷却线路。冷却健康状态持久化到账本重启不丢；模型池为空或省略时保持原有单模型行为。已补充路由单测（4 项）与真实隔离 Host 429 故障转移测试（`test:routing-host`，验证 `p-fail` 返回 429 冷却后下一任务自动切到 `p-ok`）；`npm run check` 131 项、`test:host`、`test:m2-host` 全部通过，并在真实模型 `example-provider/example-model` 下用 `modelPool` 跑通完整闭环（模型池持久化成功、首轮 `workEpoch=1` 凭证精确落账、任务全部完成）。
### Changed

- M2.1 协议收口：`team_acceptance(plan)` 支持按任务指定 `role`（builder/scout/critic）并持久化，`team_orchestrate(advance)` 在混合 DAG 中自动按任务角色派生，无需 Lead 分批调用；交接摘要改为结构化解析 `send_message` 参数与 `assistant/message` 文本块（成员向 Lead 汇报时即时记录 `lastSummary`，任务完成时兜底捕获），下游自动接力；统一 `effectiveScopes` 与 `isExternalOwnerChange`（编排器自身的派单分配不再误触发 workEpoch 递增），写守卫/重叠检测/验证快照统一采用官方板实时 `writeScopes`。

### Verification

- 新增 `tests/m2-1-hardening.test.js`（127 项单测通过）；新增 `tests/llm-smoke.mjs`（`npm run smoke:llm`，使用真实模型 `example-provider/example-model` 在隔离 Host 与独立临时工作区闭环验证：基线 → 建 scout+builder DAG → 纳管指定 role → 自动派 scout → scout 汇报 → Lead manual 验收 → 派 builder（携带上游摘要与 dispatchKey）→ builder 真实 verify PASS 并 complete → Lead compare 集成验证）。连续 5 次真实模型运行全部一次通过（零人工纠偏），且修复后首轮派单 `workEpoch` 稳定为 1。

## [3.1.0-beta.3] - 2026-12-25

### Added

- M2 非阻塞编排（开发中，`Unreleased`）：新增 `team_orchestrate` 工具（`advance` / `status` / `retry` / `cancel`）。`advance` 只推进已通过 `team_acceptance(plan)` 纳管的任务并立即返回（绝不长阻塞 Lead 模型循环），未纳管任务列入 skipped 并提示先登记。派生使用 `ctx.subagents.startActivation`（`delivery:'caller'` 不向 Lead 模型发唤醒通知），遵循 `reassign` → 持久化 `dispatch_intent` → 投递 → `dispatch_ack` 顺序并带唯一 `dispatchKey`。跨进程重启对账发现上一进程的休眠成员不可用时，作废旧 lease 并开启新 workEpoch 派生新成员会话，绝不向失效句柄盲投。`retry` 先撤销旧 lease、中断旧成员并推进 epoch 后，**使用全新成员会话派单**以隔离旧上下文副作用；无法确认旧成员停止时标记 `reconciliation_required` 防止同一写域并发接管。
- 角色隔离与显式凭证（M2）：新增只读预设 `environment-first-scout` 与 `environment-first-critic`（原生 `tool-registry-native` `allow` 仅开放 `read/glob/grep/read_image/environment_audit/send_message/list_agents`，并挂载官方 `tool-subagent-control` 让只读成员能通过 `send_message` 向 Lead 汇报；只读成员不直接完成官方任务，由 Lead 验收后完成），并在全局 `tools.guard` 中叠加按角色 `sessionId` 的运行时白名单拦截（角色映射落盘持久化，跨 Host 冷恢复后仍有效）。`verify_environment` 新增 `taskIds`（Lead 批量合并验证）与 `dispatchKey`（编排成员必填）参数：成员验证必须同时匹配宿主 `sessionId`、活跃租约、`attempt` 与 `workEpoch`；缺失/过期租约（含验证中途被 retry/cancel 撤销）一律拒绝执行或拒绝入账，且不污染共享凭证池。写守卫增加执行租约校验：租约被取消的持有者或与他人重叠租约冲突的写入被拒绝。
- M2 收口修复：`planAdvance` 使用规范化前缀匹配检测 `src` 与 `src/a.js` 这类写域重叠；`team_orchestrate` 死成员恢复改为对未确认 `intent` 撤销旧 lease、推进 `workEpoch` 并派生新成员接管（旧 key 失效）；补 `startActivation` 后崩溃 failpoint；工作区根目录统一优先读取 `ctx.workingDirectory.get(session)`；工具描述明确 `role` 作用于本次 advance 选中的所有任务。
- 上游摘要接力与失败上下文自动注入：任务完成时捕获执行报告摘要（`lastSummary`），下游 `advance` 派单自动拼接 `blockedBy` 已完成上游任务的摘要（单条 ≤4000 字符、总预算 ≤16000 字符）并标明 epoch/时间与“仅为交接摘要非凭证”声明；同时附带最近两次 `priorAttempts` 失败上下文。
- 只读角色汇报通道：scout/critic 预设挂载官方 `tool-subagent-control` 并开放 `send_message`、`list_agents`，但角色 guard 限制只读成员**只能向 Lead 发消息**（禁止 peer 私聊），派单指令明确要求只读角色向 Lead 汇报、由 Lead 验收完成官方任务。

### Fixed

- 写域重叠检查升级为规范化路径前缀匹配（如 `src` 与 `src/a.js` 视为重叠），防止并发 builder 交叉写同一目录。
- 工作区根路径解析统一优先读取 `ctx.workingDirectory.get(session)`；`ledgerStore.ensure` 增加 `loadedFromDisk` 修复先无路径初始化后带路径不加载磁盘的问题。

### Verification

- `npm run check`：124 项测试全部通过（含新增上游接力预算/内容测试、只读角色 Lead-only 通信限制测试、写域规范化重叠测试），模块导入完整性检查通过。
- `npm run test:host`（M1 跨进程重启与坏账本 fail-closed）与 `npm run test:m2-host`（角色首次请求工具列表与 bash 强执拦截、冷恢复后只读保持、四崩溃点 `after_start`/`after_reassign`/`after_intent`/`after_send` 跨进程恢复、旧/缺失 `dispatchKey` 零审批拒绝与正确凭证签发、验证中途撤销租约零入账）均在真实 DSH `0.4.0-alpha.1` 隔离 Host（仅官方 `dsh-base` + EFT，零第三方插件）通过。

## [3.1.0-beta.2] - 2026-12-25

### Added

- Team 可信验收账本（M1）：新增 `lib/ledger.js`、`lib/acceptance.js`、`lib/acceptance-tool.js` 与 `team_acceptance` 工具（plan/verify/retry/status/set_maintainer），在官方 Team 板之外只持久化判据、`workEpoch` 与验证凭证，不存第二套任务状态。机器凭证只能由 `verify_environment(taskId)` 的真实 `PASS` 或可比 `no-new-regression` 结果写入；人工验收凭证仅 Lead 可签；全部绑定检查定义指纹与工作区全文件流式哈希快照。
- 硬门禁与边界守卫：`tools.guard` 同步拦截无有效凭证的 `team_task_update(action:"complete")`、非 `in_progress` 任务写域外写入、非维护者写 `.dsh/verify.json` 或应用 `environment_scaffold`、以及文件工具直接写入 `.dsh/team-ledger`；`agent/turn-stopping` 协调提醒补充纳管任务完成但凭证已过期的检查。

### Fixed

- M1 硬化收口（依据交叉评审逐条修复）：凭证精确绑定当前检查定义指纹（`definitionFingerprint`），同槽位后续 FAIL 撤销旧 PASS；验证结果按开始序号 `capturedSeq` 排序，早启动晚完成的旧 PASS 不会覆盖新启动验证的 FAIL；验证开始/结束双重核对 `workEpoch` 与官方任务 `owner/status/writeScopes/subject/description` 及检查定义，中途变更一律拒发凭证。
- 账本升级与崩溃恢复：旧版 `.json` 账本自动迁移纳管判据并开启新 `workEpoch`（不复用旧凭证）后归档为 `.json.migrated.bak`；append-only JSONL 重放对进程崩溃产生的末尾残缺行做备份（`.partial-tail.bak`）并物理截断自愈，首行或中间行损坏一律 fail-closed；事件带 `eventId` 幂等去重。
- 失败关闭（fail-closed）：账本损坏、追加写盘失败或 guard 内部异常时，纳管任务 `complete` 拒绝放行而非退化回“未纳管”；快照使用无时间戳缓存的全文件流式哈希（>1MB 文件不再跳过，`capped` 超限时拒签）。
- `cordis.patch.yml` 启用官方 `agent-preset-registry`（仅 `disabled: false`，不改 `default` 配置，避免覆盖 profile 默认预设），确保最小非 web profile 下预设可激活。

### Verification

- 新增 `tests/ledger-boundaries.test.js`（旧格式迁移、崩溃残尾自愈、跨进程并发追加、乱序完成不覆盖、验证期间 revision/内容变更拒发凭证），全量 `npm run check` 117 项测试通过。
- 新增可重复的真实 Host 测试入口 `npm run test:host`（`tests/host-smoke.mjs`，在临时目录创建隔离 `DSH_HOME`，仅加载官方 `dsh-base` + EFT，零第三方插件）：跨三个独立 Host 进程验证①自动开启 Team、无凭证 complete 被拒、真实 `verify_environment` PASS 后 complete 放行；②`ctx.agents.resume` 重启同一根会话后任务板与有效机器凭证恢复、未签 manual 任务继续被拒；③账本首行损坏后新 Host 中 `team_acceptance` 拒绝写入并 fail-closed。

## [3.1.0-beta.1] - 2026-12-25

### Added

- 新增 `environment-first-team` 预设（界面名称 **Environment First Team**）：完整 Environment First 工具集接入官方 DSH Agent Teams 共享任务板与常驻子代理。预设行 `@local/dsh-environment-first/team`（`team.js`）在无保存选择的新建根会话首次请求前自动开启 Team（写 `team/mode`），注册 `team:environment-first` 协议段，并在 Lead 收尾时给出每轮一次的协调提醒；提醒只读官方任务板与成员状态，不运行命令、不请求批准，不新增并行任务板，也不提供自动唤醒桥或 `team_dispatch`／`team_wait` 工具。
- `package.json` 增加 `./team` 导出、`team.js` 打包项与语法检查；新增 `tests/team.test.js` 覆盖自动开启、协议段与协调提醒；`tests/preset.test.js` 更新为三个预设共享同一份 Persona 并检查 Team 预设结构。
- 团队验证闭环（P0）：`TEAM_PROTOCOL` 与 `verify-first` 技能新增团队工作流——Lead 并行写入前建立自己的基线并共享检查项／已知失败／环境约束，任务验收标准点名检查项，成员报告实际检查与 `PASS`／`FAIL`／`SKIPPED`／`BLOCKED`、稳定诊断和证据，相关写入结束后 Lead 用自己的基线做 `compare` 集成验证；`unknown` 与 `BLOCKED` 仍按原语义披露。对应测试覆盖协议与技能文本。
- 团队环境维护与复发强化（P1/P2）：Team 协议指定可轮换的环境维护者（默认 Lead）统一整合共享验证配置，其他成员只做 audit／预览／建议，并用官方任务依赖串行化环境变更；清单变化后重建验证依据。`harden-environment` 增加 Team 分支：同一稳定诊断跨任务／成员重复出现时评估固化为共享测试、lint、schema 或 CI 检查；一次性错误、审批拒绝、`BLOCKED`、超时与环境漂移不生成规则。相关协议与技能文本测试已覆盖。
- 文档：README 与使用说明补充 Team 预设的机制、用法和边界；在 DSH `0.4.0-alpha.1` 真实隔离 Host 中确认三预设均注册、Team 自动开启写入 `team/mode`，首次请求同时带官方 Team 工具与 Environment First 工具，并跑通“建任务 → 协调提醒一次 → 子成员 claim → Lead send_message → 成员 complete → Lead 读回”的真实协作闭环；提醒也能发现本轮完成任务新解除阻塞的下游任务。

### Changed

- 减负：常驻 Persona 由约 475 词精简到约 240 词，只保留工程判断原则、自主执行边界与验证真实性；移除“大任务先复述并确认”的强制要求，收尾不再要求固定的“环境改进”小节，工具调用细节与基线流程继续由工具描述和按需技能承担。
- 宿主 approval 策略为 `never` 时，`verify_environment`、`environment_scaffold` 与 Stop guard 在执行前读取 `overrideOf`／`config.policy`（并兼容 `effectivePolicy`），直接返回 `BLOCKED`／拒绝且不发送注定被拒绝的批准请求（结果带 `approvalRequested:false`，与会话覆盖后的实际拒绝区分）；`environment_audit` 报告当前有效策略。
- Stop guard 的 `advisory` 只对显式 `FAIL` 提醒；`BLOCKED`（权限不足、缺依赖、取消）不再触发纠正提醒。
- 新增 `environment-first-lite` 预设（界面名称 Environment First Lite）：与完整版共享同一份 Persona、三个环境工具与两个按需技能，用第一方 `@deepseek-ai/dsh-tool-registry-native` 的 `allow` 固定为 19 个工具；不含待办、子代理、子代理控制及继承的团队／会话工具，不引入任何第三方插件依赖。完整版保留。

## [3.0.0-beta.1] - 2026-12-25

### Added

- 迁移到 DSH `0.4.0-alpha.1`：更新预设对宿主工具注册、`ctx.tools.execute`、`ctx.approval.request()`、`ctx.shell`、`ctx.workingDirectory`、`agent/turn-stopping` 与 `agent.steer` 的兼容验证；在真实隔离 Host 中确认 `environment-first` 预设注册、三个插件工具与内置工具注册、逐条 approval、baseline／compare 和 Stop advisory／enforce 路径可用。
- 新增 DSH 0.4 非本地执行主机下 Stop 提醒跳过本地清单读取的回归测试与边界说明。

### Changed

- **宿主兼容性（破坏性）**：`engines.dsh` 由 `^0.3.0-rc.2` 改为 `^0.4.0-alpha.1`，不再声明支持 `0.3.x`；旧 `2.0.0-beta.1` 冻结标签仍只对应 DSH `0.3.0-rc.2`。
- Stop 提醒在 Session 选中非本地执行主机时直接跳过，避免把远端任务与本地工作区清单混用；三个工具保持本地限定，由宿主在调用前拒绝非本地目标。
- 插件图标替换为最终版 432×432 PNG（Q 版 Poteto + 验证徽章）：`./icon` 导出与打包清单由 `icon.svg` 改为 `icon.png`，旧 SVG 移除。

## [2.0.0-beta.1] - 2026-12-22

### Added

- `lib/manifest.js`：schema 2 归一化、旧 schema 1 只读兼容、未知 schema 拒绝、重复检查 ID 与越界路径校验、检查定义／依赖文件指纹。
- `lib/report.js`：`PASS`／`FAIL`／`SKIPPED`／`BLOCKED` 汇总、稳定诊断标识、覆盖信息解析、基线创建与 `new`／`existing`／`resolved`／`unknown` 比较。
- `lib/guard.js`：`off`／`advisory`／`enforce` 控制器；默认不执行，enforce 只运行显式选中的快速检查，并受预算、并发与最大纠正次数约束。
- `tests/` 与 `node --test`：模拟宿主、临时仓库 fixture 和 65 项行为测试，覆盖授权、执行边界、脚手架、验证语义与 Stop 提醒。
- 确定性复发实验（`tests/recurrence.test.js`）：fixture 的既有检查看不见隐藏缺陷；加入最小回归测试后失败、修复后通过、保留保护并重新引入缺陷时再次失败，修复后加无关改动不会误报。这是确定性实验，不是模型多次会话评测。
- Beta 发布前验证：`npm run check` 65 项通过；实际 `npm pack` 文件清单包含全部新增 `lib/` 模块；本机 `web` profile 以临时端口启动隔离 Host，无启动错误。

### Changed

- **破坏性**：`environment_scaffold` 改为 `planScaffold()` + `applyScaffold()`，默认 `dryRun:true`、`scope:"local"`、`includeCi:false`、`tooling:"none"`、`enableGuard:false`；参数由 `include_ci` 改为 camelCase，并新增 `scope`、`tooling`、`enableGuard`、`planId`。默认调用零写入；应用须宿主批准。
- **破坏性**：清单写入 schema 2。检查增加 `kind`、`cwd`、`timeoutMs`、`cost`、`scope`、`prerequisites`、`source`；guard 增加 `mode` 与 `budgetMs`。旧 schema 1 只读兼容，不自动迁移，不继承执行授权。
- **破坏性**：`verify_environment` 的结果与参数更新为 `PASS`／`FAIL`／`SKIPPED`／`BLOCKED`，支持 `mode:"baseline"|"current"|"compare"`、`checkIds`、`baselineId`；旧 `checks` 参数保留为别名。
- 所有检查命令改为逐条申请宿主 `ctx.approval.request()`；批准仅为 `allowed-once`，没有持久授权。缺失或拒绝批准、超时、缺失前置依赖与执行异常均为 `BLOCKED`。
- 检测到的 Node 工具改用本地 `node_modules` 路径，移除隐式下载的 `npx` 用法；依赖未安装时给出 `BLOCKED` 或显式前置条件，不自动安装。
- 新清单默认关闭 guard；旧清单的 guard 降级为 `advisory`。快速检查列表为空时保持为空，不再回退到全部检查。
- 修复混合 Node/Python 项目重复的 `baseline` 检查 ID（改为 `node-syntax`／`python-syntax`）；识别已有兜底脚本但标记为需要审查，不盲目信任。
- 脚手架只生成计划中的配置；已有配置不覆盖，预览后目标状态变化会使 `planId` 失效。CI 与项目工具配置为独立选项。
- 文档、人格与按需技能更新：不再把 Stop 提醒描述成无条件自动执行或强制安全边界；明确当前能力尚未在真实 DSH 会话验证。
- 插件图标改为 ☝️🤓 风格的 Q 版 Poteto：深棕长发、圆金框眼镜、笑眼和两颗大门牙，右手抬起食指，衣领处保留绿色验证徽章；浅蓝圆角底让图标在浅色和深色卡片上保持同样清晰。

### Security

- 项目清单不再包含执行授权；工具参数、清单内容和 `guard.enabled` 都不能替代宿主批准。
- 每条命令独立授权，批准期间清单变化不会执行新内容；没有 approval 服务时在宿主能力检查中明确报告，执行结果为 `BLOCKED`。
- scaffold 的 `dryRun:false` 仍需宿主批准；拒绝、取消或缺失授权时零写入。
- v1 清单只读兼容且不继承执行授权；未知 schema 禁止执行。

### Known limitations

- 真实 DSH 会话中的工具注册、审批 UI、Stop 提醒、基线生命周期与 GUI 展示尚未验证。
- 基线仅保存在当前会话内存中，不写盘；没有跨会话证据存储。
- 尚未实现事件驱动的首轮主动缺口探测与缓存；`environment_audit` 仍只做有限配置探测与清单报告。
- 未实现真实模型多次会话的对照评测，也没有证明“由于本次改造，后续普通 Agent 会被拦住”的复发证据。

## [1.0.0] - 2026-12-22

首个打包基线。

> 历史记录：下文的自动 Stop 门禁与 `environment_scaffold` 默认写入行为已被 `2.0.0-beta.1` 中的安全模型取代。

### Added

- Agent 预设 `environment-first`（显示名 **Environment First**）：环境改造工程教练人格，17 个插件行，包含文件、搜索、终端、网页、后台任务、提问、待办与子代理工具。
- 运行时插件（`index.js` + `lib/detect.js`、`lib/run.js`、`lib/scaffold.js`）：
  - `environment_audit`：识别 Node/TypeScript、Python、Go、Rust 技术栈、已有检查与缺口。
  - `environment_scaffold`：生成 `.dsh/verify.json`、Node/Python 兜底检查脚本、`.github/workflows/dsh-verify.yml`，并补写项目已声明工具的缺失配置（严格 `tsconfig.json`、ESLint 8/9 配置、`vitest.config.ts`、`ruff.toml`、`mypy.ini`、`pytest.ini`）；不覆盖已存在文件。
  - `verify_environment`：按清单或推断运行检查，输出 PASS/FAIL、耗时与有界输出尾部。
  - Stop 门禁：仓库存在 `.dsh/verify.json` 且 `guard.enabled !== false` 时，重跑快速检查；失败时经 `agent.steer` 最多拉回 2 次。
- 技能 `harden-environment` 与 `verify-first`，以及 `verify-first` 的 `references/property-tests.md`、`references/feature-map.md`。
- 中英文 locale、图标、README（含安装渠道与版本说明）。
- 版本管理：git 仓库、`CHANGELOG.md`、`RELEASING.md` 发布流程。
- 包元数据：`keywords`、`scripts.check`，`CHANGELOG.md` 纳入打包清单。

### Security

- `environment_scaffold` 不安装依赖、不覆盖既有文件；门禁只运行清单中的命令，命令失败如实上报。

### Known limitations

- `environment_audit` 之外的真实会话行为尚未验证；属性测试与 feature map 仅提供参考模板，不自动生成测试或文档。
- 生成严格 `tsconfig` 与 lint 规则后，既有代码可能出现大量报错，需要人工处理。

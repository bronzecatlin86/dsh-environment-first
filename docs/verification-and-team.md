# 验证与团队参数细节

这份文档承接 [README.md](../README.md) 移出的参数与状态语义细节。日常上手不需要背这些参数：直接用自然语言告诉 Agent 你的目标，Agent 会自己填。

## 1. 验证清单 `.dsh/verify.json`（schema 2）

`environment_scaffold` 生成 schema 2 清单。示例：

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

- schema 1 旧清单只读兼容，不会自动改写，也不继承任何执行授权；未知 schema 拒绝执行。
- 重复 `id`、越界路径或无效结构会被拒绝。
- 子目录项目发现：当工作区根目录自身没有可检测的检查命令时（例如仓库外层目录、或根 `package.json` 没有脚本/依赖的空壳 monorepo），`detect` 会下钻最多 3 层子目录（上限 8 个项目目录，跳过 `node_modules`、`.git`、`.dsh`、构建目录与隐藏目录）查找 `package.json` / `pyproject.toml` / `go.mod` / `Cargo.toml` 等项目标志。发现子项目时检查 `id` 为 `<相对目录>:<原id>`、`cwd` 为相对子目录，例如 `environment-first-preset:test`。`prerequisites` 中的 `node-module` 会从检查 `cwd` 逐级向上查找到工作区根目录，因此根目录统一安装的依赖同样有效。

## 2. `environment_scaffold` 参数

| 参数 | 默认值 | 含义 |
|---|---|---|
| `dryRun` | `true` | `true` 只返回计划；`false` 申请宿主写入批准后才落盘 |
| `scope` | `"local"` | `local` 只写 `.dsh/` 下内容；`project` 才允许改项目级配置 |
| `includeCi` | `false` | 是否生成 GitHub Actions 工作流 `.github/workflows/dsh-verify.yml` |
| `tooling` | `"none"` | 设为 `"declared"`（需同时 `scope:"project"`）才为已声明依赖补配置 |
| `enableGuard` | `false` | 新建清单是否把 guard 设为 `advisory`（仍不是执行授权） |
| `planId` | 无 | 预览返回的计划 ID；应用时核对，文件已变动则拒绝并要求重新预览 |

计划输出包含 `create` / `skip` / `conflict` / `requiresApproval` 分类。已有文件一律不覆盖。

`scope:"project"` 且 `tooling:"declared"` 时可补写的配置：

| 项目声明 | 可补写的文件 |
|---|---|
| `typescript`（package.json） | `tsconfig.json`（`strict`、`noEmit`、`moduleResolution: Bundler`） |
| `eslint`（package.json） | `eslint.config.mjs`（ESLint ≥ 9）或 `.eslintrc.cjs`（ESLint < 9），含边界规则模板 |
| `vitest`（package.json） | `vitest.config.ts` |
| `ruff` / `mypy` / `pytest` | `ruff.toml` / `mypy.ini` / `pytest.ini` |

注意：不安装依赖。ESLint 基线只覆盖 JS/MJS/CJS 与边界模板；TS lint 规则仍需项目自行安装 `typescript-eslint`。严格 `tsconfig` 可能暴露既有类型错误，这属于检查结果而非插件故障。

## 3. `verify_environment` 与状态语义

| 参数 | 默认值 | 含义 |
|---|---|---|
| `mode` | `"current"` | `current` 当前检查；`baseline` 保存会话内基线；`compare` 与基线比较 |
| `checkIds` | 全部可用检查 | 只跑指定 ID（`checks` 是兼容别名） |
| `baselineId` | 最近基线 | 指定对比的基线 |
| `taskId` / `taskIds` | 无 | 关联已纳管的 Team 任务并尝试签发机器凭证（`taskIds` 批量仅 Lead 可用） |
| `dispatchKey` | 无 | 经 `team_orchestrate` 派单的成员验证时必填，必须匹配当前活跃租约 |

结果状态：

- `PASS`：命令实际运行并返回退出码 0（且测试类检查观察到非零测试数）。
- `FAIL`：命令运行并返回非零退出码。
- `SKIPPED`：测试类命令退出码为 0 但观察到 0 个测试（只报告语法/编译覆盖，不算行为验证）。
- `BLOCKED`：未获批准、策略为 `never`、缺前置依赖、超时或执行设施异常；命令未正常完成或根本没跑。

基线 `compare` 的输出桶：`new`（新增问题）、`existing`（基线已有）、`resolved`（已修复）、`unknown`（不可比）。出现检查定义或依赖文件指纹变化、环境漂移、超时、`BLOCKED` 或输出截断时归入 `unknown`，不归因给本次任务。

兜底脚本（零第三方依赖时）：Node 做语法检查与 `node --test`，Python 做 `py_compile` 与 unittest discovery，输出带 `ENV_FIRST_RESULT` 覆盖标记。Node 检查使用本地 `node_modules` 路径，不使用 `npx`，绝不隐式下载。

## 4. Stop guard（收尾提醒）

`guard.mode` 三种模式：

- `off`（新清单默认）：不自动执行。
- `advisory`：仅在已有显式 `FAIL` 时提醒一次；`BLOCKED` 不触发提醒。
- `enforce`：要求已有基线，只运行 `guard.checks` 显式选中的 `cost:"quick"` 检查（空列表保持为空，不回退跑全部）；每条命令仍需逐条宿主批准；受 `budgetMs`、`maxContinuations` 与并发互斥约束。没有基线时不做归因。

它通过 `agent.steer` 做本回合纠正，不拦截文件写入、git commit 或 PR，也不替代 CI。

## 5. Team 验收账本 `team_acceptance`

只对 **Environment First Team** 生效。任务生命周期状态（归属、进行中、完成）只存在官方 Team 板上；账本只记录判据、`workEpoch`（工作纪元，即该任务第几次有效尝试；重试或改派时递增）与验证凭证。

| `action` | 作用 | 关键参数 |
|---|---|---|
| `plan` | 把官方板上的任务纳入验收账本 | `taskId`、`criteria`、`checkIds`、`writeScopes`、`mode`（`machine` 或 `manual`）、可选 `role` |
| `verify` | 人工任务签署证据（仅 Lead）或查询机器任务状态 | `taskId`、`criterionId`、`evidence` |
| `retry` | 重置该任务的尝试并推进 `workEpoch`（仅 Lead） | `taskId`、`note` |
| `status` | 查看账本健康度、维护者与各纳管任务凭证状态 | 无 |
| `set_maintainer` | 指定环境维护者（仅 Lead，默认是 Lead） | 成员 ID |

补充机制（自 3.1.0-beta.7 起）：

- **证据日志落盘**：每次真实执行的检查把脱敏后输出写入 `.dsh/evidence/<hash>.log`（文件 `0600`、目录 `0700`；最大 128 KiB，超出保留首尾并在文件头标注截断与宿主截断状态；最多保留最近 100 份）。`evidenceRef` 恒等于**该落盘文件精确字节的 sha256**（可用 `sha256sum` 直接复核），不再代表未脱敏原始字节流。脱敏覆盖复合凭证键赋值、Bearer 头、已知密钥前缀与 URL 密码（裸 `token` 变量名不抹），并同步作用于返回摘要和诊断提取（防止密钥随 recurrence 落进账本）；脱敏为尽力而为，文件头已注明。`workspaceFingerprint` 精确忽略 `.dsh/evidence` 目录，写日志不影响写域快照哈希。
- **连续同签名失败前提挑战**：机器任务连续 2 次 `verify_environment` 失败（允许同一 `workEpoch` 内）且失败签名（排序后的 `checkId:diagnosticId`）完全相同时，账本记录 `failureStreak.premiseChallenge: true`；后续 `advance`/`retry` 派单简报自动注入 Attack the Premise 指令（先写探针直接检验共同假设）。签名变化或 PASS 清零。此项为流程纪律提示，不作文字硬门禁。
- **Critic 任务约束**：`role:"critic"` 仅允许 `mode:"manual"` 登记（传 `machine` 会被拒绝并提示改法）。critic 报告固定为 `## Observed`（`file:line` + 触发路径 + 复现命令建议，不冒称已运行复现）与 `## Hypotheses`（永不阻塞验收）；Lead 实跑确认后再 `team_acceptance(verify)` 签署收口。

机器凭证签发条件与失效规则：

- 只能由 `verify_environment` 真实运行得到 `PASS`，或 `compare` 可比且无 `new`、无 `unknown` 后写入。
- 凭证绑定：当前检查定义指纹（`definitionFingerprint`）、`workEpoch`、验证开始序号与全工作区文件流式哈希快照（超过大小上限则拒签，不做抽样猜测）。
- 失效触发：验证后代码或检查定义变化、验证期间发生 `retry` / `reopen` / 改派或任务描述变更、同检查同快照下更新的 `FAIL`（撤销旧 `PASS`）。早启动晚完成的旧结果不会覆盖新结果。
- 同一检查在同快照下可被多个纳管任务复用，减少重复审批弹窗。
- 人工凭证：只能由 Lead 用 `verify` 签署并绑定当前快照；worker 自签会被拒。
- Fail-closed：账本中间行损坏、无法读取或追加写盘失败时，拒绝一切纳管修改和 `complete` 放行。末尾残缺行（进程崩溃）会备份为 `.partial-tail.bak` 后截断自愈；旧版 `.json` 账本自动迁移为 JSONL 并开启新 `workEpoch`，原文件归档为 `.migrated.bak`。

## 6. 非阻塞编排 `team_orchestrate`

只处理已通过 `team_acceptance(action:"plan")` 纳管的任务；未纳管任务在 `skipped` 中列出并提示先登记。

| `action` | 行为 |
|---|---|
| `advance` | 把当前就绪任务派给成员并立即返回（不等待完成）；可选 `taskIds`、`role`、`maxParallel`（默认 3，受宿主预算上限约束）。角色优先级：`plan` 时为单个任务持久化的 `role` > 本次 `advance` 传入的 `role` > 默认 `builder`（混合 DAG 无需分批调用） |
| `status` | 报告任务、凭证与租约派单状态 |
| `retry` | 撤销旧租约、中断旧成员、推进 `workEpoch`，用全新会话重新派单；若无法确认旧成员已停止则标记 `reconciliation_required`，防止并发接管同一写域 |
| `cancel` | 撤销租约并中断当前成员回合 |
| `set_auto` | 可选后台自动派单（默认关闭，只派单不代验）：`enabled:true` 按去抖后的 `advance` 推进 ready 且已纳管的任务；遇 manual 任务、**机器任务汇报后等待 Lead 验证（`lead-verification-required`）**、达到 maxAttempts、墙钟预算耗尽或 delivery_unknown/reconciliation_required 时立即关闭并只通知 Lead 一次。Lead 完成验收后可自行决定是否重新开启。**开关状态只保存在当前 Host 进程，重启后自动关闭。** |
| `set_pool_config` | 切换四个成员池开关（仅 Lead）：`reuseSession`、`pullClaim`、`peerCoord`、`autoScale`，默认全 `false`，写入根账本；语义见第 8 节 |
| `claim` | 成员-only：`pullClaim` 开启时按 `expectedRevision` 接受候选任务，或 `decline:true` + `note` 婉拒（不改官方板）；强制使用调用者本人 session |
| `reconcile` | 仅 Lead：按最新官方快照对账未决认领预占（补签 / `awaiting-replan` / 保持冻结 / 三重一致回滚），可带 `taskId` 处理单个任务 |

管理动作（`advance`/`reconcile`/`retry`/`cancel`/`set_auto`/`set_pool_config`）仅限根 Lead；成员只能调用 `status` 与 `claim`。

三种角色：

| `role` | 用途 | 工具与权限 |
|---|---|---|
| `builder`（默认） | 实现与修复 | 完整预设工具面；受 `writeScopes`、维护者与租约守卫约束 |
| `scout` | 代码库调研 | 使用 `environment-first-team` 子代理组合，并在 `agent/created` 中施加 agent 作用域 `tools.restrict`：只开放 `read`/`glob`/`grep`/`read_image`/`environment_audit`/`send_message`/`list_agents`，并注入只读调研 persona；只能向 Lead 发消息 |
| `critic` | 只读评审 | 同上组合与工具限制，注入 critic persona（Observed/Hypotheses 两段报告）；侧重找回归、边界与安全风险 |

只读隔离由宿主 agent 作用域 `tools.restrict`（在 `agent/created` 中按根账本 `member_role` 施加，冷恢复后重新施加）和运行时 `tools.guard`（按会话角色持久化映射，Host 冷恢复后仍有效）双层执行；只读角色不再注册为独立预设，因此不会出现在新任务预设选择器中。只读成员不直接 `complete` 官方任务，由 Lead 验收后完成。

派单模型选择顺序：本次 `modelPool`/持久路由池的路由 > DSH 设置里的「子智能体默认模型」（`subagent-model-selection-settings.defaultModel`）> Lead 当前模型。也就是说，没有专门为团队配置模型池时，子成员会跟随你在 DSH 子代理设置中选择的默认模型；需要按角色/任务区分模型时再用 `modelPool`。

Lead 角色边界与元认知（Team 开启时）：根 Lead 不直接持有 `bash`/`read`/`grep`/`edit` 等现场操作工具（guard 执行拒绝 + `restrict` 隐藏双层），只通过官方任务板 + `team_orchestrate` 派 scout/builder 干活；关闭 Team 后立即恢复。Lead 每次用户回合加载 `lead-orchestration` skill 执行认知动作（区分讨论/授权、证据时效、接口契约与最小切口、反作弊验收），并通过 `systemPrompt.section` 里的角色锚定段和「项目态势面板」保持跨轮与压缩后的连续性（面板只投影结构化任务状态与依赖，不含成员报告原文）。Lead 查看报告与凭证使用 `team_acceptance(action:"inspect", taskId)`（只读、不写账本、不读任意文件）。

上下文接力与租约：每次派单带唯一 `dispatchKey` 和 `attempt`。成员通过 `send_message` 向 Lead 汇报时即解析消息记录 `lastSummary`（任务完成时再从会话文本兜底捕获），下游派单自动携带上游已完成任务的摘要（单条 ≤ 4000 字符，总计 ≤ 16000 字符，标明 `workEpoch` 并声明「仅为交接摘要非凭证」）及最近失败上下文。写域与外部改派判断统一以官方任务板实时 `writeScopes` 和成员归属为准，编排器自身的派单分配不会误触发 `workEpoch` 递增。

**编排任务的验证与收口（Lead 代验）**：DSH 宿主在委派创建子代理时会将子会话审批策略钉为 `approvalPolicy: "never"`（安全设计），因此经 `team_orchestrate` 派生的 builder 调用 `verify_environment` 必在发审批前被 BLOCKED。闭环改为：**builder 在写域内改码并可用 `bash` 在自身沙箱内跑本地开发检查 → `send_message` 向 Lead 汇报并保持官方任务 `in_progress`（不自签、不 `complete`）→ Lead 在自己的开放 turn 内对每个任务单独调用 `verify_environment({ taskId, checkIds })`（点名该任务相关检查，单任务快照与该任务 `writeScopes` 哈希一致；每条检查仍需一次新审批）→ 凭证 VALID 后由 Lead 调用 `team_task_update(action:"complete", task_id)`**（官方板允许 Lead 完成成员的 `in_progress` 任务）。账本观察到官方任务 `completed` 时自动将活跃 dispatch 收尾为 `done` 并释放租约占用。注意：验证命令若依赖 `writeScopes` 之外的代码文件，该文件不在写域哈希内（清单/依赖定义由 `definitionFingerprint` 覆盖），任务需配全相关 `checkIds`。非编排的普通协作者（非 `team_orchestrate` 派单成员）调用 `verify_environment` 仍需匹配租约规则，且同样受其自身会话审批策略约束。

跨进程恢复：重启后账本、凭证池、角色映射与租约记录从 `.dsh/team-ledger` 恢复；不可用的旧成员句柄会作废租约并开启新 `workEpoch` 派新会话，不盲目向旧句柄投递。

## 7. 团队写域与维护者守卫细节

- `.dsh/team-ledger` 禁止文件工具直接写入（防止正常路径误写；shell 写入取决于宿主 bash 审批策略）。
- `.dsh/verify.json` 的修改与非 dryRun 的 `environment_scaffold` 只允许环境维护者执行。
- 对纳管任务，非 Lead 成员只有在任务处于 `in_progress` 且路径落在 `writeScopes` 内时才能通过文件工具写入；路径前缀规范化匹配（`src` 与 `src/a.js` 视为重叠，并行 `advance` 会拒绝重叠派单）。Lead 自身豁免成员写域限制以做集成，但仍受账本与维护者约束。
- 环境维护者默认是 Lead，可用 `team_acceptance(action:"set_maintainer")` 轮换。共享验证配置变更通过官方任务依赖串行化，变更后重建基线。

## 8. 成员常驻池与受控自主协作（M1–M3）

Team 成员不再只是一次性执行会话：账本维护一个**逻辑成员**名册，**执行会话**只是成员干活时的上下文容器。官方 Team 板始终是唯一任务状态源；成员池只是可从账本 `state.pool`（`members`/`reservations`/`declines`/`invites`/`config`）重建的索引，不替代任何任务生命周期状态。

- **逻辑成员（Member）**：稳定编号（如 `builder-1`）、角色（builder/scout；critic 永远一次性、不入池）、1–3 个 `domainTags` 领域软标签与任务/会话履历。`team_acceptance(action:"plan")` 可给任务加 `domainTags`；派单优先选同 role 的空闲成员，按领域标签交集数排序，匹配不到允许跨标签（标签是亲和提示，不是权限）。
- **执行会话（Session）**：`reuseSession=false`（默认）时每个任务都为选中的逻辑成员新开执行会话，成员身份与领域履历延续。已交报告但任务仍 `in_progress` 的成员不算空闲。统一容量闸门 `canSpawnMore` 同时要求池活跃成员未达软上限 6 且宿主有空余子代理槽位。
- **四开关互不强绑、默认全关**：`reuseSession`、`pullClaim`、`peerCoord`、`autoScale`，由 Lead 用 `team_orchestrate(action:"set_pool_config", …)` 显式开启并持久化到根账本；`status` 报告成员池与调度基线（任务等待、会话启动数、Lead 干预、验收积压、忙闲计数），复用率不作为成功指标。
- **独立降级语义**：关闭某开关只停止发起该类**新**行为——不再复用旧会话派新活、不再发新邀请/接受新 `claim`、不再放行新 peer 消息、不再自动扩容成员；但**绝不**粗暴作废在途正式租约或丢弃未决事务。已发邀请自然到期；`reserving`/`reconciling`/`frozen`/`awaiting-replan` 的预占继续由对账器推进，期间持续占写域并受写守卫和准入保护。

**同会话复用（`reuseSession`）**：仅当成员空闲、上次执行会话存活且 `idle`、没有未关闭 turn 或未响应 `tool/call`、且该会话没有未终态租约时，才把新简报发进旧会话；否则对该逻辑成员开新会话。复用会话的写权由不可变三态 `turnLease` 控制（`pending` → 仅当本 turn 第一个 `user/message` 批次恰为一条且匹配简报的 `authorizedBriefMessageId`/`[brief-id:…]`、且 `turn/start.seq > authorizedAfterSeq` 才 `authorized`；混合批次或不匹配永久 `denied`，`pending`/`denied` 均拒写）。写守卫按 `execution.callId → turn` 校验当前唯一未终态租约的 `taskId/dispatchKey/workEpoch` 与 `writeScopes`，旧 turn 的迟到写即使同一文件也拒绝。复用会话要求报告首行 `[report taskId=… dispatchKey=… epoch=…]`，缺 tag 或不匹配不写 `lastSummary`、不触发收尾。发送超时先 `readEvents` 核对简报是否已进会话日志，已送达绝不重发。真实宿主事件/批次契约仍待 P0-reuse 探针，因此默认关闭。

**受控认领（`pullClaim`）**：`advance` 优先派单；开启 `pullClaim` 后，对本次未派出的就绪任务会向最多 2 个空闲匹配成员发**候选邀请**（同一 task+member 只邀请一次、60 秒 `expiresAt` 窗口、不写板/不建租约/不授写权，过期后失效）。收到邀请的成员可调用 `team_orchestrate(action:"claim", taskId, expectedRevision)` 接受，或 `decline:true` + `note` 婉拒（只记录为不匹配参考，不改官方板、不写租约、不惩罚；不回应则窗口到期自动回到普通 `advance`）。`claim`/`decline` 仅限非根成员并强制使用调用者自己的 `session.id`，critic 任务不可认领；`pullClaim=false` 时拒绝。认领与 `planAdvance` 共用准入 `checkTaskDispatchable`（已 enroll、上游完成且凭证有效、写域不与未终态租约重叠、未对账预占优先拒绝）与根级串行事务：先持久化 `pool_reservation` 预占（无写权）→ 写 `member_role` → 以 Lead 身份做官方 `reassign` CAS。明确的 revision/状态冲突才回滚成员角色并 `rolled_back`；普通抛错/超时按结果未知标 `reconciling` 并冻结写权；成功但 `workEpoch`/plan 已变则 `awaiting-replan`；确认后写正式 `dispatch_lease` 并由独立执行会话承接正式简报——邀请/认领会话本身永不持租约。

**对账（Lead-only `reconcile`）**：`team_orchestrate(action:"reconcile")` 以**最新官方快照**判定未对账预占，从不用时间宽限猜测。官方归属仍为预占成员且 revision、`workEpoch`、plan 与其他租约全部确认 → 幂等补写正式租约并 `committed`；确认不了 → `awaiting-replan`；owner 是第三人或仍为原 owner 且 revision 未推进 → 保持冻结交 Lead。回滚释放归属仅当官方 `reassign` CAS 成功、revision 推进、且紧接 `getTask` 复读与之一致（三重一致）→ `rolled_back`；任一不满足继续冻结。已 `completed`/`deleted` 才收尾。

**横向协调（`peerCoord`）**：关闭时 builder 的 `send_message` 只能发给 Lead（scout/critic 保持只读规则）。开启时 builder 可发给同一根树内的另一个 builder，但首行必须是 `[coord:(contract|order|conflict|blocker)] task=<官方板/账本已知任务 id>`，且同一会话 10 秒内最多 2 条、单 turn 最多 3 条，超限提示汇总给 Lead。消息不改变权限、依赖或验收：写守卫仍只认 `writeScopes` 与有效租约，消息里写「允许改某文件」也不会放行。

**自动扩容与轮换（`autoScale`）**：挂在现有 auto-advance 节流周期内，不新增调度器。同一角色同时满足——≥2 个 `pending && ready`、已 enroll、通过准入、无活跃 dispatch 且未被本轮 advance 选中的任务，且其中至少 2 个写域互不重叠；该角色池内无空闲逻辑成员；`canSpawnMore` 允许（活跃 <6 且宿主槽位 >1）；无验收积压（无已交报告且超过 5 分钟未 completed 的任务）；宿主审批策略不是 `never`——才自动新增 1 个该角色成员并派 1 个任务，随后冷却 30 秒。条件不满足时按不同原因各提醒 Lead 一次（去重）。关闭 `autoScale` 时既不自动扩容也不轮换；开启后轮换只对无未终态租约成员生效：可读取上下文占比时 >70%、或累计跨领域完成任务 >8 → 标 `retired`（保留标签与履历），下次派单开新会话，持租约者不中途轮换。

**诚实边界**：四个开关默认全关、由 Lead 显式启用；自动扩容与轮换在当前会话审批策略为 `never` 时被明确禁止，`verify_environment` 仍返回 `BLOCKED`（零执行、零审批请求），所有机器验收与 M1b 真实宿主复用探针属于未验证状态，不能宣称 PASS。实现细节以 `lib/member-pool.js`、`lib/dispatch.js`、`lib/peer-coord.js`、`lib/pool-metrics.js` 及对应单测为准。

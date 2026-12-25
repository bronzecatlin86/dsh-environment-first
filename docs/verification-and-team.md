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

三种角色：

| `role` | 用途 | 工具与权限 |
|---|---|---|
| `builder`（默认） | 实现与修复 | 完整预设工具面；受 `writeScopes`、维护者与租约守卫约束 |
| `scout` | 代码库调研 | 使用 `environment-first-team` 子代理组合，并在 `agent/created` 中施加 agent 作用域 `tools.restrict`：只开放 `read`/`glob`/`grep`/`read_image`/`environment_audit`/`send_message`/`list_agents`，并注入只读调研 persona；只能向 Lead 发消息 |
| `critic` | 只读评审 | 同上组合与工具限制，注入 critic persona（Observed/Hypotheses 两段报告）；侧重找回归、边界与安全风险 |

只读隔离由宿主 agent 作用域 `tools.restrict`（在 `agent/created` 中按根账本 `member_role` 施加，冷恢复后重新施加）和运行时 `tools.guard`（按会话角色持久化映射，Host 冷恢复后仍有效）双层执行；只读角色不再注册为独立预设，因此不会出现在新任务预设选择器中。只读成员不直接 `complete` 官方任务，由 Lead 验收后完成。

上下文接力与租约：每次派单带唯一 `dispatchKey` 和 `attempt`。成员通过 `send_message` 向 Lead 汇报时即解析消息记录 `lastSummary`（任务完成时再从会话文本兜底捕获），下游派单自动携带上游已完成任务的摘要（单条 ≤ 4000 字符，总计 ≤ 16000 字符，标明 `workEpoch` 并声明「仅为交接摘要非凭证」）及最近失败上下文。写域与外部改派判断统一以官方任务板实时 `writeScopes` 和成员归属为准，编排器自身的派单分配不会误触发 `workEpoch` 递增。

**编排任务的验证与收口（Lead 代验）**：DSH 宿主在委派创建子代理时会将子会话审批策略钉为 `approvalPolicy: "never"`（安全设计），因此经 `team_orchestrate` 派生的 builder 调用 `verify_environment` 必在发审批前被 BLOCKED。闭环改为：**builder 在写域内改码并可用 `bash` 在自身沙箱内跑本地开发检查 → `send_message` 向 Lead 汇报并保持官方任务 `in_progress`（不自签、不 `complete`）→ Lead 在自己的开放 turn 内对每个任务单独调用 `verify_environment({ taskId, checkIds })`（点名该任务相关检查，单任务快照与该任务 `writeScopes` 哈希一致；每条检查仍需一次新审批）→ 凭证 VALID 后由 Lead 调用 `team_task_update(action:"complete", task_id)`**（官方板允许 Lead 完成成员的 `in_progress` 任务）。账本观察到官方任务 `completed` 时自动将活跃 dispatch 收尾为 `done` 并释放租约占用。注意：验证命令若依赖 `writeScopes` 之外的代码文件，该文件不在写域哈希内（清单/依赖定义由 `definitionFingerprint` 覆盖），任务需配全相关 `checkIds`。非编排的普通协作者（非 `team_orchestrate` 派单成员）调用 `verify_environment` 仍需匹配租约规则，且同样受其自身会话审批策略约束。

跨进程恢复：重启后账本、凭证池、角色映射与租约记录从 `.dsh/team-ledger` 恢复；不可用的旧成员句柄会作废租约并开启新 `workEpoch` 派新会话，不盲目向旧句柄投递。

## 7. 团队写域与维护者守卫细节

- `.dsh/team-ledger` 禁止文件工具直接写入（防止正常路径误写；shell 写入取决于宿主 bash 审批策略）。
- `.dsh/verify.json` 的修改与非 dryRun 的 `environment_scaffold` 只允许环境维护者执行。
- 对纳管任务，非 Lead 成员只有在任务处于 `in_progress` 且路径落在 `writeScopes` 内时才能通过文件工具写入；路径前缀规范化匹配（`src` 与 `src/a.js` 视为重叠，并行 `advance` 会拒绝重叠派单）。Lead 自身豁免成员写域限制以做集成，但仍受账本与维护者约束。
- 环境维护者默认是 Lead，可用 `team_acceptance(action:"set_maintainer")` 轮换。共享验证配置变更通过官方任务依赖串行化，变更后重建基线。

# Changelog

本文件记录 Environment First bundle 的变更。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本遵循语义化版本。

## [Unreleased]

### Changed

- 修正 README 中“bundle 没有运行时代码”的过时描述，补充安装渠道与版本说明。
- 修正发布流程：先升版本号，再更新 CHANGELOG，统一提交后打标签。
- 加入 `keywords` 与 `scripts.check`，把 `CHANGELOG.md` 纳入打包清单。

## [1.0.0] - 2026-12-22

首个打包基线。

### Added

- Agent 预设 `environment-first`（显示名 **Environment First**）：环境改造工程教练人格，17 个插件行，包含文件、搜索、终端、网页、后台任务、提问、待办与子代理工具。
- 运行时插件（`index.js` + `lib/detect.js`、`lib/run.js`、`lib/scaffold.js`）：
  - `environment_audit`：识别 Node/TypeScript、Python、Go、Rust 技术栈、已有检查与缺口。
  - `environment_scaffold`：生成 `.dsh/verify.json`、Node/Python 兜底检查脚本、`.github/workflows/dsh-verify.yml`，并补写项目已声明工具的缺失配置（严格 `tsconfig.json`、ESLint 8/9 配置、`vitest.config.ts`、`ruff.toml`、`mypy.ini`、`pytest.ini`）；不覆盖已存在文件。
  - `verify_environment`：按清单或推断运行检查，输出 PASS/FAIL、耗时与有界输出尾部。
  - Stop 门禁：仓库存在 `.dsh/verify.json` 且 `guard.enabled !== false` 时，重跑快速检查；失败时经 `agent.steer` 最多拉回 2 次。
- 技能 `harden-environment` 与 `verify-first`，以及 `verify-first` 的 `references/property-tests.md`、`references/feature-map.md`。
- 中英文 locale、图标、README。
- 版本管理：git 仓库、`CHANGELOG.md`、`RELEASING.md` 发布流程。

### Security

- `environment_scaffold` 不安装依赖、不覆盖既有文件；门禁只运行清单中的命令，命令失败如实上报。

### Known limitations

- `environment_audit` 之外的真实会话行为尚未验证；属性测试与 feature map 仅提供参考模板，不自动生成测试或文档。
- 生成严格 `tsconfig` 与 lint 规则后，既有代码可能出现大量报错，需要人工处理。

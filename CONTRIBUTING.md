# Contributing to Environment First

感谢你改进 Environment First。本文件面向 bundle 维护者与本地贡献者；普通使用说明见 [README.md](README.md)。

## 本地开发与检查

- 运行目录：所有打包与测试命令都在包含 `package.json` 的包目录下执行；公开仓库里它就是仓库根目录，本地工作区里是 `environment-first-preset/`。不要在缺少包 manifest 的目录执行 `npm pack`。
- 自动检查：运行 `npm run check`（语法检查、模块导入检查与 `node --test`）。
- Host 冒烟测试：`npm run test:host` 与 `npm run test:m2-host` 需要本机已构建 `@deepseek-ai/dsh` CLI；如 CLI 入口不在默认位置，用环境变量 `DSH_CLI_ENTRY=/path/to/cli.js` 指定。
- 模型冒烟（可选，需模型凭证）：`npm run smoke:llm`。模型冒烟结果不能替代宿主与浏览器验收。

## 修改预设与代码时保持同步

- 完整版与 Lite 共享人格文本：修改 `cordis.patch.yml` 里的 `prefix` 时两边同步修改，`node --test` 有结构测试校验。
- 改动 `package.json` 版本号时，同步更新 `CHANGELOG.md`、`README.md` 与 `README.en.md` 顶部的版本状态行。
- README 只保留给读者的问题、产出与安装说明；参数表、角色权限与凭证失效细节放在 `docs/verification-and-team.md`。

## 发布前维护者核对清单（与本 README 相关的硬步骤）

1. 建立公开 Git 仓库并开启 GitHub Issues 开关，配置 `git remote add origin <https 仓库地址>`。
2. 在 `package.json` 填入 `repository`、`homepage`、`author`，将 `private` 改为 `false`，补 `"license": "MIT"`，并在 `files` 中加入 `"README.en.md"`、`"LICENSE"`、`"CONTRIBUTING.md"`、`"docs"`。
3. 将 `README.md` 与 `README.en.md` 中「反馈问题 / Feedback」上方的 HTML 注释占位替换为指向真实 Issues URL 的 Markdown 链接（形如 `https://github.com/<owner>/<repo>/issues`），并删除该 HTML 注释。
4. 从干净 worktree 检出提交后重跑 `npm run check`、`npm pack --dry-run`（核对 `README.en.md`、`LICENSE`、`docs/` 都在包内）与 Host 冒烟；按维护者本地发布流程（`RELEASING.md`，不随公开仓库发布）的同一窗口流程切版、打不可移动注释标签。
5. 正式发行时把托管好的索引 URL 写入 README 的安装一节，替换「将来正式发行后」引用块。

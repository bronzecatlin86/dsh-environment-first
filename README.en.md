English | [中文](README.md)

# Environment First

For people coding with DeepSeek Harness: produces check manifests and verification reports that tell new regressions apart from pre-existing failures.

Based on [Lauren Tan (Poteto)'s public talks](#design-sources): put judgment into types, lint, and tests rather than piling more rules into prompts.

`v3.1.0-beta.8` · Beta (in development) · Core paths verified on dsh `0.4.0-alpha.1` · [Changelog](CHANGELOG.md)

[What it is](#what-it-is) · [What you get](#what-you-get) · [Install](#install) · [Does it cost money](#does-it-cost-money) · [Where data lives and how far permissions reach](#where-data-lives-and-how-far-permissions-reach) · [Known limitations](#known-limitations) · [FAQ](#faq) · [Design sources](#design-sources) · [Development and license](#development-and-license)

## What it is

A DeepSeek Harness (dsh) bundle plus a family of agent presets. It was built by someone tired of the same loop: the agent remembers a rule in one chat, reintroduces the bad pattern in the next, or claims "tested" without running a single command.

It turns Poteto's ideas into tooling: **deliver what you asked for first, then turn recurring mistakes into executable checks.**

The division of labor is simple: **you decide what to build and approve what runs; the agent edits code, runs commands, and shows evidence.** Unapproved commands never run, and blocked checks are never reported as passing.

It never changes your default preset. It only applies to new tasks where you pick it explicitly.

## What you get

### Choose a preset: 3 everyday options

New task → top preset tab (defaults to "Standard") → Custom group. You cannot switch presets mid-task; start a new task instead.

| Preset (UI name) | Question it answers | What you get |
|---|---|---|
| **Environment First** | Everyday coding with a verification loop, todos, and subagents | Code changes plus results from checks that actually ran |
| **Environment First Lite** | Just the core tools and skills, without todo or subagent ceremony | Same loop on a fixed 19-tool allowlist (no MCP or team tools) |
| **Environment First Team** | Parallel agents where "I'm done" must come with proof | Official shared task board + machine verification credentials + team comparison reports |

All three share the same persona, 3 verification tools, and 2 on-demand skills (whose bodies load only when called):

- **`harden-environment`**: when the same failure recurs, turn it into a test, lint rule, or type constraint, and prove "fails before, passes after."
- **`verify-first`**: before claiming success, run the real program and leave reproducible outputs or screenshots.

### Three verification tools: from "I think it works" to "the command ran"

**Look before you write.**

| Tool | Question it answers | Output |
|---|---|---|
| Audit (`environment_audit`) | What checks exist, what's missing, and is approval enabled? | A read-only audit report (writes nothing, runs nothing) |
| Preview setup (`environment_scaffold`) | Want baseline check configs without surprise writes or installs? | A zero-write preview plan first; files are written only after host approval |
| Run checks (`verify_environment`) | Did this change pass, and are failures new or pre-existing? | `PASS` / `FAIL` / `SKIPPED` / `BLOCKED` report with baseline comparison |

It never installs dependencies and never overwrites existing files. The manifest lives at `.dsh/verify.json`, but a manifest is not permission: every check command asks for its own host approval.

> **You don't have to type commands.** Paste this to an agent using one of the presets:

```text
Audit this repo first and preview a minimal verification setup (do not write files,
install dependencies, or enable CI yet). Once I confirm the plan, create the manifest,
save a baseline, and after fixing this bug run checks with compare. Tell me which
failures are new versus pre-existing, and show the exact commands and outputs you ran.
If a failure pattern has recurred in this repo, evaluate turning it into a test or lint
rule; only propose cross-module changes instead of applying them unasked.
```

### What a real verification report looks like

![Real FAIL and post-fix PASS reports from verify_environment](docs/images/verify-report.png)

Captured by actually calling `verify_environment` in a temporary demo repo (verbatim text in [docs/sample-report.txt](docs/sample-report.txt); the demo repo does not have `tsc` installed, so its first check uses `node --check`):

- Before the fix: `Verify: FAIL` (1 PASS, 1 FAIL) with the real assertion diff (`actual: 'expired'`, `expected: 'expired:refreshed'`).
- After the fix: `Verify: PASS` with `resolved: 1`—it fixed a pre-existing failure from the baseline rather than hiding it.
- When you see `BLOCKED`: the command did not run (approval denied, policy `never`, or missing local dependencies). `BLOCKED` is never success.

### Team verification: "done" needs a credential

**Only in the Environment First Team preset**, and opt-in per task: tasks you do not enroll behave like standard official DSH Team tasks.

| Tool | Question it answers | Output |
|---|---|---|
| Acceptance ledger (`team_acceptance`) | How do I stop teammates from marking tasks complete without running checks? | Acceptance records; tasks pass review only with real PASS credentials (or Lead-signed manual evidence) |
| Orchestration (`team_orchestrate`) | Want ready tasks dispatched in parallel without manual chasing? | Background parallel dispatch and status management (builders report local checks; Lead runs `verify_environment` and completes tasks) |

Roles: **you set criteria and approve commands; the Lead (lead agent) plans, baselines, and runs integration comparisons; workers (subagents) implement and submit evidence.** Members come in three roles: `builder` (writes code, default), `scout` (explores code), and `critic` (reviews changes); the latter two are strictly read-only and report only to the Lead. Dispatch, status, retry, and cancel all live on the Orchestration tool.

Full parameter lists, credential invalidation rules, and role permissions live in [docs/verification-and-team.md](docs/verification-and-team.md).

## Install

### Check your version first

- **Requires dsh `^0.4.0-alpha.1`**. `0.3.x` is not supported (use `2.0.0-beta.1` on `0.3.0-rc.2`).
- Core paths verified on Linux with isolated dsh `0.4.0-alpha.1` Hosts; macOS, Windows, and desktop builds are untested. Remote execution hosts are not supported.
- Menu naming: on current dsh it is **Custom plugin indexes** (中文：**自定义插件索引**) under **Plugins → Experimental plugins**, which adds a **Discover** tab. Older docs call this "plugin market".

### Option A: Plugins UI (works today)

The package is **not publicly published** (`private: true`, no public npm package or hosted index yet), so install it locally:

1. Open **Plugins**, choose to install a local bundle, and select the `environment-first-preset/` directory (the folder containing `package.json`).
2. Start a **new task** and pick **Environment First** under Custom presets.

> Once published, index installation will be: Plugins → turn on **Custom plugin indexes** → add the publisher's index URL → install from **Discover**. There is no official mirror index; only add indexes from publishers you trust.

### Option B: CLI (local development or offline tarball)

From this repository's root (`web` is the default profile name; substitute yours):

```sh
# Link the local checkout (edits apply to new sessions immediately)
dsh plugin --profile web add ./environment-first-preset

# Or pack an offline tarball and install it
cd environment-first-preset && npm pack --pack-destination /tmp && cd ..
# Pass the .tgz path printed by npm pack in the previous step
dsh plugin --profile web add <path-to-generated.tgz>
```

Restart the matching dsh process afterwards. The bundle itself has zero third-party dependencies and installs offline; checks for your project still need the project's own local toolchain pre-installed.

### How to tell it worked

1. **Plugins** shows `@local/dsh-environment-first` enabled at the version declared in [package.json](package.json), with no load-failed entries.
2. The preset menu of a **new task** lists the Environment First presets under Custom.
3. Say "run `environment_audit`" and get back a repo health report.

### Uninstall and where your data goes

- Disable or remove: in **Plugins**, disable or remove `@local/dsh-environment-first` (or `dsh plugin --profile <name> remove @local/dsh-environment-first`).
- **Uninstalling does not delete files in your repository.** `.dsh/verify.json`, fallback scripts, approved tool configs, optional CI files, and `.dsh/team-ledger/` stay where they are. Delete any you no longer want manually—anything you keep still works as plain repo checks.

## Does it cost money?

**The plugin itself is free and ships no API keys or account system.** It is an independent community project, not an official DeepSeek plugin. You only pay for the model usage you already run through dsh.

| What you use | What you must provide | What happens without it |
|---|---|---|
| The model running the agent (and Team subagents) | Model provider / API credentials configured in dsh, billed to your account | The tools can still execute local commands, but no model reads code or makes edits |
| Compilers and test runners used by your project (e.g. `tsc`, `vitest`, `ruff`) | Pre-installed locally in your project (the plugin never installs them) | The verification tools still run, but checks that need a missing tool return `BLOCKED` without executing or downloading anything |
| Optional CI config | Your own Git remote and CI account (off by default) | Local verification works fine without it; once committed, CI runs and bills under the CI platform's rules |

Start with read-only `environment_audit` and a scaffold preview before approving writes—**model turns consume token quota, and checks trigger approval prompts**.

## Where data lives and how far permissions reach

**Where data lives**

- **Repo files**: `.dsh/verify.json`, approved scripts/configs, all inside your project directory and normal to commit.
- **Team ledger**: `.dsh/team-ledger/<session-hash>.jsonl` in the workspace (`0700` directory, `0600` file), storing criteria, attempt epochs, and verification credentials only. Crash-truncated tails are backed up and repaired; a corrupted ledger fails closed rather than letting `complete` through.
- **Verification evidence logs**: redacted check output is saved to `.dsh/evidence/<hash>.log` (`0600`, max 128 KiB, last 100 files kept); each credential's `evidenceRef` is the exact sha256 of that file. Redaction covers common password/token/key shapes on a best-effort basis—custom-encoded secrets can still slip through, so inspect logs before sharing.
- **Baselines**: kept in process memory only—rebuild after restarting dsh or switching sessions.
- **Secrets & network**: the plugin does not read your key stores or transmit secrets. However, if a check command prints secrets, its output is written to the local evidence log above in best-effort redacted form (unredacted raw output is never persisted). Apart from your configured model provider in dsh, it contacts no servers and sends no telemetry.

**Verifiable promises and limits**

- **Manifest is not consent**: anyone can edit `.dsh/verify.json`, so it never grants permission. Each command requests `allowed-once` via the host's `ctx.approval.request()` and runs the immutable command captured at approval time.
- **Fail closed**: denial, cancellation, missing approval service, or an approval policy of `never` returns `BLOCKED` without running the command.
- **Schema and parameter checks are not authentication**: index cards and tool arguments are third-party data. Only install bundles and indexes you trust.
- **Tool guards are not a security sandbox**: Team write-scope checks block normal file tools; a model deliberately using shell access could bypass them subject to your host bash approval policy. Read approval prompts before clicking allow.

## Known limitations

1. **Beta verification scope**: passes isolated Host automated tests (cross-process restarts, un-credentialed completion rejection, crash recovery). Real browser approval clicks, real multi-turn model Team sessions, and end-to-end acceptance on real projects are still incomplete.
2. **Coach, not a policeman**: persona and skills guide model behavior; they do not mechanically block comments or Markdown files, nor force an environment suggestion on every task.
3. **No dependency installation, local hosts only**: missing dependencies yield `BLOCKED`; non-local execution hosts are rejected.
4. **Baselines don't survive restarts**: rebuild a baseline before running `compare` in a new process.
5. **Official Team pull semantics**: assigning or unblocking a task does not wake a member; the Lead must message it explicitly. Official `write_scopes` are advisory.
6. **No browser tool bundled**: bring screenshots or use a preset with browser tools for visual UI acceptance.

## FAQ

**Will it set up lint, tests, and CI in one click?**
No—it won't install dependencies or configure everything automatically. Yes—it can preview the minimal config files first and write only the ones you approve, without overwriting existing files.

**Can I use it without `tsc` or browser tools installed?**
Yes. Missing tools report `BLOCKED` honestly, and built-in zero-dependency fallback scripts run Node syntax checks/basic tests or Python `py_compile`. For UI visuals, provide screenshots yourself.

**Does Team guarantee no member can ever write outside its scope?**
No—it cannot stop a model deliberately using shell commands to bypass file-tool guards. Yes—it does block out-of-scope file-tool writes and unverified `complete` calls on enrolled tasks.

**Does it replace my default preset or block git commits?**
No on both counts. Your default preset stays unchanged; Stop reminders are off by default and never block commits or PRs.

**Why can't I see the presets in the menu?**
Open a **new task** (existing sessions keep their starting preset) and check that `preset-environment-first` is active on the **Plugins** page. If installed via CLI, confirm the profile name (e.g. `web`) matches the app profile you opened.

## Design sources

The presets translate ideas from five public talks by [Lauren Tan (Poteto)](https://github.com/poteto):

1. **Syntax podcast**: [#1064 *Stop writing markdown for your AI*](https://syntax.fm/1064) (noted in our early notes as *Poteto's secret to quality AI Code*).
2. **AI Engineer talk**: [*All Code Is Slop (Except Mine)*](https://www.youtube.com/watch?v=O_zcc6Xl12g).
3. ***Lauren Tan Reveals How 30+ AI Agents Ship PRs While You Sleep***: could not be matched to a single canonical video in public search; [search by this title on YouTube](https://www.youtube.com/results?search_query=Lauren+Tan+Reveals+How+30%2B+AI+Agents+Ship+PRs+While+You+Sleep).
4. ***Why Bots are Hot***: [search by this title on YouTube](https://www.youtube.com/results?search_query=%22Why+Bots+are+Hot%22+Lauren+Tan); the related Latent Space interview on YouTube is [*Why AI Agents Are Turning Into Bots — Lauren Tan & Matt Palmer*](https://www.youtube.com/watch?v=wyM8cSv85hk).
5. ***SpaceX Engineer, Lauren Tan (Masterclass)***: [search by this title on YouTube](https://www.youtube.com/results?search_query=SpaceX+Engineer+Lauren+Tan+Masterclass).

For cross-checking original interviews, talks, and posts, see the community-maintained [primary-source ledger](https://poteto.fyi/sources).

Three takeaways drive the design:

- **Order of investment**: code structure, types, and API shapes first; tests and runtime verification second; prose rules (`AGENTS.md` / skills) last.
- **Codebase as memory**: checks and types beat memory files. When a mistake happens twice, turn it into a check.
- **Restraint**: Poteto's aggressive product-specific rules (banning ~99% of comments or banning `useEffect`) are not forced globally. Repo conventions win, and unrelated cross-module refactors are proposed rather than applied.

## Development and license

Run tests with `npm run check` inside this directory · See [CONTRIBUTING.md](CONTRIBUTING.md) for contributor setup · [docs/verification-and-team.md](docs/verification-and-team.md) (Chinese) for parameter details · [CHANGELOG.md](CHANGELOG.md) · [MIT](LICENSE) licensed.

<!-- Maintainer before release: after enabling Issues on the public repo, replace the line below with "**Feedback**: open an [issue](https://github.com/<owner>/<repo>/issues) with the preset name, raw `verify_environment` output, and reproduction steps." and delete this comment -->
**Feedback**: open an issue on this repository's Issues page with the preset name, raw `verify_environment` output, and reproduction steps.
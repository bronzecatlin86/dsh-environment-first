---
name: verify-first
description: Use before claiming a change works, or when a user-visible behavior needs evidence. Run the real application, capture an artifact, and make the verification reusable.
---

# Verify first

Verification is the most important skill for working with agents. The agent must be able to see, run, and judge its own work; that is what closes the loop and lets a human step out of it.

Role note: in strict Environment First Team mode, the **Team Lead** verifies through `verify_environment` (registered checks), `team_acceptance(action:"inspect")` (reports and credentials), and teammates' cited evidence — its direct `read`/`bash`/`edit` tools are restricted. The hands-on reproduction, application driving, and artifact capture in sections 1–2 and 4 are performed by **builders/scouts (non-Lead members)** inside their tasks; non-Team sessions follow them directly.

## 1. Reproduce first

Run the code the way a user does before touching it: start the app, open the page, call the CLI or endpoint, and observe the actual failure. If you cannot reproduce it, say so and say what you tried.

## 2. Use the strongest evidence available

Prefer, in order: a failing test or reproduction; the type checker, compiler, and linter; running the real application and interacting with it — screenshots, screen recording, traces, heap snapshots, logs; a property-based test for a range of inputs; a formal model (TLA+, Lean) for a stable, valuable invariant. Keep the cost proportional to the risk.

## 3. Capture the artifact

Save the screenshot, trace, log, or command output. In your report, name the exact command and result; state what you did not verify and why. "It should work" is not evidence.

When you need to know whether a failure predates your change, call `verify_environment` with `mode:"baseline"` before editing and `mode:"compare"` after. Baselines are session-local. A changed check definition, changed dependency/config file, environment drift, timeout, blocked check, or truncated diagnostic set is reported as `unknown`; do not attribute that failure to your change.

## Working in a Team

When several Environment First agents share a workspace through DSH Team:

- The Lead establishes its own baseline before parallel writes, records the check inventory, known existing failures, and environment constraints in the task or a message, and names the relevant check ids (or why no check applies) in each task's acceptance criteria.
- Builders dispatched by `team_orchestrate` report the task id, files changed, local checks they ran (PASS/FAIL/SKIPPED/BLOCKED, stable diagnostics, evidence paths) via `send_message`, and leave the task `in_progress`. Delegated child sessions have host approval policy `never` (including non-orchestrated `subagent` children), so calling `verify_environment` inside ANY delegated child session returns `BLOCKED`; builders run local development checks via `bash` in their sandbox instead of self-signing credentials, and only sessions with host approval capability (such as an interactive Lead) run `verify_environment`.
- Critic review tasks use `mode:"manual"`: the critic reports `## Observed` (directly visible in code: `file:line`, concrete trigger path/input, failure mechanism, and a suggested test/command; explicitly states when empty; never claims unrun runtime reproduction) and `## Hypotheses` (unproven suspicions with what test would settle them; **Hypotheses never block completion**). Free-text claims from a read-only critic are not machine proof: Observed items are confirmed by a registered check run via `verify_environment` (or a scoped builder reproduction task — never by the Lead running bash/read directly in Team mode), and manual criteria are closed only for deliverables where Lead inspection of the cited report suffices.
- Enroll machine-checkable tasks with `team_acceptance(action:"plan", taskId, criteria, checkIds, writeScopes)`. Once an orchestrated builder reports, the **Lead** runs `verify_environment({ mode:"current"|"compare", taskId:"...", checkIds })` with ONE `taskId` and that task's relevant `checkIds` per call inside its own turn (each check gets a fresh host approval) to issue credentials matching that task's `writeScopes` snapshot, then calls `team_task_update(action:"complete", task_id)` (`complete` on an enrolled task is hard-blocked without valid credentials for the current snapshot). Use `mode:"manual"` only for research/docs tasks (Lead signs with `team_acceptance(action:"verify")`). When related writes finish, the Lead also runs `verify_environment(mode:"compare")` against its own baseline and checks the combined result; task-level PASS does not replace integration verification. If no check applies, say so and cite the strongest observable evidence.
- One designated environment maintainer integrates changes to shared verification configuration: `.dsh/verify.json`, scaffold-generated tool configs, and CI. Other members audit, preview plans, and propose; in Team mode the Lead coordinates and previews rather than applying scaffold writes or editing files directly. A non-root maintainer edits `.dsh/verify.json` directly only while holding an enrolled, `in_progress` maintenance task scoped to that manifest. Serialize configuration changes with official task dependencies and re-confirm the verification basis (re-establish baseline and fresh acceptance credentials) after any shared config change.
- Baselines remain per Agent. A shared-workspace edit can invalidate another agent's baseline or PASS; re-confirm or re-baseline instead of reusing it. If the check definition, dependency/config files, environment, or comparison is no longer valid, report `unknown`. Missing or refused approval is `BLOCKED`, never a pass.

## 4. Make the check reusable

When the same check will be needed again, add it to the repository:

- use `environment_scaffold` to preview `.dsh/verify.json` and a fallback check when the repository has none. It is a plan without writes by default. Apply only when the user asks for the setup and the host approves the write; tool arguments are not consent. Then run the shared runner with `verify_environment`;
- when the repository declares TypeScript, ESLint, Vitest, ruff, mypy or pytest, `environment_scaffold` can generate missing baseline configs only with explicit `scope:"project"` and `tooling:"declared"` (strict `tsconfig.json`, `eslint.config.mjs` or `.eslintrc.cjs`, `vitest.config.ts`, `ruff.toml`, `mypy.ini`, `pytest.ini`). CI is a separate explicit opt-in;
- `environment_audit` lists what the repository can already check and which gaps remain;
- every command execution in `verify_environment` needs a fresh host approval. Missing or rejected approval, missing dependencies, and timeouts are `BLOCKED`; syntax passing with zero tests is not behavioral proof. Never try to bypass an unavailable approval or describe an advisory Stop reminder as a security boundary;
- put the deterministic steps in a small CLI or script; leave only judgment to the agent;
- for a user-facing app, keep a feature map: what each user-visible feature is, how a user reaches it, its shortcuts and selectors. When the user asks for a reusable app-level harness (Launch/Doctor/Drive/Evidence/Cleanup/Helpers plus per-feature files and maintenance rules), follow `references/app-verification.md` — never create harness files on your own initiative for small fixes;
- for a property over many inputs, adapt `references/property-tests.md`; for a user-facing feature map, start from `references/feature-map.md` (paths are relative to this skill's directory);
- keep the skill or instructions short and point at the CLI;
- add a maintainer step: re-run and update it when the feature changes, delete it when obsolete.

## 5. Review by evidence

Ask for the verification artifacts, not a walkthrough of the diff. A screenshot, a trace, a passing check, or a state machine is reviewable.

## 6. Do not automate a broken loop

If verification repeatedly catches the same failure, fix the environment with the harden-environment skill first. Automating a sloppy inner loop only produces more slop.
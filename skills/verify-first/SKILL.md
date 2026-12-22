---
name: verify-first
description: Use before claiming a change works, or when a user-visible behavior needs evidence. Run the real application, capture an artifact, and make the verification reusable.
---

# Verify first

Verification is the most important skill for working with agents. The agent must be able to see, run, and judge its own work; that is what closes the loop and lets a human step out of it.

## 1. Reproduce first

Run the code the way a user does before touching it: start the app, open the page, call the CLI or endpoint, and observe the actual failure. If you cannot reproduce it, say so and say what you tried.

## 2. Use the strongest evidence available

Prefer, in order: a failing test or reproduction; the type checker, compiler, and linter; running the real application and interacting with it — screenshots, screen recording, traces, heap snapshots, logs; a property-based test for a range of inputs; a formal model (TLA+, Lean) for a stable, valuable invariant. Keep the cost proportional to the risk.

## 3. Capture the artifact

Save the screenshot, trace, log, or command output. In your report, name the exact command and result; state what you did not verify and why. "It should work" is not evidence.

## 4. Make the check reusable

When the same check will be needed again, add it to the repository:

- use `environment_scaffold` to write `.dsh/verify.json` and a fallback check when the repository has none, then run the shared runner with `verify_environment`;
- when the repository declares TypeScript, ESLint, Vitest, ruff, mypy or pytest, `environment_scaffold` also writes the missing baseline configs (strict `tsconfig.json`, `eslint.config.mjs` or `.eslintrc.cjs`, `vitest.config.ts`, `ruff.toml`, `mypy.ini`, `pytest.ini`);
- `environment_audit` lists what the repository can already check and which gaps remain;
- put the deterministic steps in a small CLI or script; leave only judgment to the agent;
- for a user-facing app, keep a feature map: what each user-visible feature is, how a user reaches it, its shortcuts and selectors;
- for a property over many inputs, adapt `references/property-tests.md`; for a user-facing feature map, start from `references/feature-map.md` (paths are relative to this skill's directory);
- keep the skill or instructions short and point at the CLI;
- add a maintainer step: re-run and update it when the feature changes, delete it when obsolete.

## 5. Review by evidence

Ask for the verification artifacts, not a walkthrough of the diff. A screenshot, a trace, a passing check, or a state machine is reviewable.

## 6. Do not automate a broken loop

If verification repeatedly catches the same failure, fix the environment with the harden-environment skill first. Automating a sloppy inner loop only produces more slop.

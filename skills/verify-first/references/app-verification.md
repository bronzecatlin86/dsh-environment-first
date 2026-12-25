# App verification harness (Launch / Doctor / Drive / Evidence / Cleanup / Helpers)

Use this reference only when a user-facing app (web UI, desktop, CLI/TUI, API service) needs to be driven like a user — not on every task. Static checks (typecheck, lint, unit tests) belong in `.dsh/verify.json` directly and are sufficient for logic-only changes.

Do **not** create files unless the user asked for a reusable app-verification setup. `environment_scaffold` never writes these files for you. Never treat creating an app-verification harness as an automatic side effect of a small fix.

## Where files live

Keep project-owned files in the repository's existing docs/test area, defaulting to:

```text
docs/verification/
  README.md                 # Launch / Doctor / Drive / Evidence / Cleanup / Helpers
  features/
    README.md               # Feature index (one line per feature file)
    <feature-slug>.md       # One file per user-visible feature (top 3-5 to start)
  drive-<feature>.mjs       # Optional executable driver scripts (Playwright, PTY, curl, etc.)
```

Do not put generated verification prose into global rules, `AGENTS.md`, or a new skill under `.agents/`. Keep instructions short and point at the scripts.

## 1. Interview the repository before writing anything

Answer from the repo itself; ask the user only what cannot be observed:

1. **Surface**: what does a user touch (browser, desktop window, CLI/TUI, HTTP endpoint, mobile)? If several, pick the primary one for this setup and name the rest.
2. **Run**: exact local dev/start command from package scripts / Makefile / README; ports, env vars, seed data, auth, migrations. If the base checkout does not build or start cleanly, report that first — do not write a harness against a broken base.
3. **Drive**: prefer existing harnesses in the repo (Playwright, Cypress, expect/PTY helpers, `curl` tests) before generic recipes (browser via CDP, `node:child_process` PTY/tmux for CLIs, plain HTTP for APIs).
4. **Isolate**: can two instances run at once without colliding on ports, profiles, or data directories? If not, state plainly that runs must be serial and never drive an instance you did not launch.

## 2. Required sections in `docs/verification/README.md`

Write concrete commands and real selectors from this repo — no `<placeholder>` tokens left.

- **Launch**: exact command to start the app into a **usable** state (migrations applied, seed data loaded), not merely a listening port; how to tell it is ready (log line, probe response with real content) and an expected timeout. Short-lived CLIs: build once, then start one isolated process/PTY per drive.
- **Doctor**: one read-only health check answering "is this instance worth driving?" (our process PID, expected build/version, port owned by us, auth valid). Run Doctor before the first drive and after any unexpected failure or hung action.
- **Drive**: concrete harness invocations with real selectors/commands. Prefer ARIA roles/labels, `data-*` attributes, route paths, or stable prompt strings over pixel coordinates and tab order. Never call internal setters or test-only endpoints to fake user journeys.
- **Evidence**: what to capture as proof and where it is saved (e.g. `.dsh/evidence/` or an ignored artifact folder). Capture both the action and resulting observable state, and verify **side effects** (rows inserted, files written, messages sent) — a screenshot alone can hide a failed backend write. Mocks are allowed only at an external system boundary. For `--dry-run` modes, verify by observing what was skipped (network, files, git refs) rather than trusting the flag name.
- **Cleanup**: how to stop only processes this run started (kill by recorded PID/handle, never `pkill -f node` by process name) and remove scratch state. **Evidence must survive cleanup** — never delete proof artifacts during teardown.
- **Helpers**: every driver script must be executable with no hidden setup and its exact invocation shown in the README.

## 3. Per-feature files (`docs/verification/features/<slug>.md`)

Keep `features/README.md` as a simple index. Each feature file uses four H2 sections:

```markdown
# <Feature name>

## Sub-features
What user-observable sub-behaviors exist.

## How to get to it (user POV)
Exact navigation steps / routes / shortcuts / menu labels from app entry.

## Driving it with the harness
Exact commands or script invocations and expected observable end state (UI state AND side effect).

## Gotchas
Known preconditions (seed data, auth, permissions), flaky external dependencies, and dry-run caveats.
```

Never weaken a feature's journey just to make a failing app pass.

## 4. Delivery gate: prove the harness before calling it done

Run the README's own instructions end-to-end once:

1. Launch from an empty/isolated data directory.
2. Run Doctor and confirm it reports healthy for the right instance.
3. Drive **at least one** mapped feature through the real user path and capture evidence + side-effect proof.
4. Run Cleanup and **verify the evidence files still exist** afterward (a cleanup that deletes proof fails this gate).

If any step was not run, label the harness **draft — unverified** in your reply and name what is missing. If you proved it on a stand-in (local container instead of target OS), list the stand-in-specific steps that remain unverified.

## 5. Maintenance discipline (when re-checking an existing harness)

Outcomes: `clean` (no changes needed), `changed` (edits only inside `docs/verification/` or the verification driver scripts), or `blocked` (state the exact blocker).

- Check features against current source (routes, handlers, commands) and do a **live pass** driving every mapped feature at least once; Doctor first, re-run Doctor after surprises, clean residue after failed iterations.
- Classify mismatches strictly into three buckets:
  - **doc drift** — app behaves correctly, README/feature map wording or selectors are stale → fix docs inside `docs/verification/` only.
  - **harness gap** — behavior works, but the driver script cannot reach or measure it → fix driver script, then re-drive that feature live before shipping.
  - **product gap** — app behavior is genuinely broken → **do not edit product code to make the harness pass**, do not delete or relax the assertion. Report the failure with its repro evidence and create an official Team task (or report to the user) for a product fix.

## 6. Running app checks through `verify_environment`

Once a feature driver command is deterministic and exits non-zero on failure, it can be enrolled as a manifest check so it benefits from per-command host approval and task acceptance credentials:

- Ask the environment maintainer to preview adding a check to `.dsh/verify.json` via `environment_scaffold` (user approval required to apply), e.g.:
  `{ "id": "e2e-<feature>", "kind": "test", "command": "node docs/verification/drive-<feature>.mjs", "cwd": ".", "cost": "full", "required": true, "timeoutMs": 120000 }`
- `kind: "test"` observes test-count coverage markers; if the driver script is a plain script that does not print a test count, use `kind: "custom"` so exit code 0 with no test marker is not reported as `SKIPPED`.
- Every execution via `verify_environment({ taskId, checkIds: ["e2e-..."] })` still requests a **fresh host approval per check**. Missing or refused approval is `BLOCKED`, never a pass.

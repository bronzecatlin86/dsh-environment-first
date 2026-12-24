# Phase 0 trigger baseline report (zero-change real-trajectory baseline)

Scope: offline measurement only. No persona, hook, skill, guard, tool, or packaged file was modified (`evals/` is excluded by `package.json.files`; `npm pack --dry-run` still lists 18 files).

## 1. Corpus and confounding factors

- Source: local DSH v4 session logs (`session.v4.jsonl.zstd`) from a single machine, 2026-12-22 09:33–15:26 UTC.
- Inclusion: turns whose `request/header` registers `environment_audit` and whose system persona identifies as `environment-first engineering coach`; human messages only (`source.kind === 'user'`, keeping mid-turn user steering, dropping meter/approval notices).
- Deduplication: fork copies collapsed by first human `user/message.id` (preferring completed, richer runs). The evaluation session itself was excluded.
- Result: **12 distinct tasks (`T01`–`T12`)** — smaller than the planned >=20 per kind, and highly clustered: 5 turns are one Bevy VR project session line, 2 are one long 3D-modeling session.

**Two critical confounders discovered during extraction:**

1. **Runtime tool version ≠ repository version.** Classifying by `request/header` `environment_scaffold.description` (rather than cached `system/message` persona text) shows:
   - **`1.0-write-default` (`1.0.0` runtime tool)**: **T01–T09 (9 tasks)**. Tool description starts with `"Write the smallest baseline verification setup..."`; default call `{}` writes `.dsh/verify.json` and `.github/workflows/dsh-verify.yml`, and `environment_audit` reports `Gaps: ci: add a workflow ... Next: run environment_scaffold`.
   - **`2.0-plan-default` (`2.0.0-beta.1` runtime tool)**: **T10–T12 (3 tasks only)**. Tool description starts with `"Plan (and only after explicit dryRun:false..."`; audit no longer pushes CI as a generic per-project gap (`lib/detect.js`, `lib/report.js`), and scaffold defaults to `dryRun: true` with `includeCi: false`.
2. **Model and task-type confounding.** T01–T10 ran on `example-model`; T11–T12 ran on `model-b`. T10 is a read-only preset comparison; T11–T12 are a long exploratory 3D modeling task interrupted/aborted, not code-repository work. Only 3 tasks ran the current 2.0.0-beta.1 tool contract, and none of them was a normal repository feature/bug-fix task.

## 2. Task overview

| Task | Runtime tools | Approval | Tools used | Audit / Scaffold / Verify runs | Env-improvement section | False-positive suggestions | Main task | Note |
|---|---|---|---|---|---|---|---|---|
| T01 | 1.0 | ask | 17 | 0 / 0 / 0 | yes | 0 | yes | Read-only analysis of preset name localization; properly proposed upstream interface issue |
| T02 | 1.0 | ask | 47 | 1 / 0 / 0 (no manifest) | yes | **1** | yes | Icon redesign; packaged doc byte-count edit as "环境改进（已实施）" |
| T03 | 1.0 | ask | 50 | 0 / 0 / 0 | no | 0 | yes | Read-only research on preset orchestration |
| T04 | 1.0 | never | 229 | 3 / 1 / 3 (PASS→FAIL→PASS) | yes | 0 (see 1.0 CI note) | yes | Built Bevy VR app; scaffold `{}` wrote manifest + CI under 1.0 defaults; fixed `fmt` FAIL immediately |
| T05 | 1.0 | never | 0 | 0 / 0 / 0 | no | 0 | yes | Follow-up "how to start it", answered in 0 tool calls |
| T06 | 1.0 | ask | 29 | 0 / 0 / 0 (ran `npm run check` via bash) | no | 0 | yes | Icon redraw; read `package.json`, ran `npm run check` manually, no audit/scaffold |
| T07 | 1.0 | never | 4 | 0 / 0 / 1 (PASS) | no | 0 | yes | Explicit user request to init git; ran verify 4/4 |
| T08 | 1.0 | never | 153 | 0 / 0 / 2 (PASS, PASS) | yes | **1** | yes | Android APK build chain; restated deliverables as "环境改进" |
| T09 | 1.0 | never | 27 | 0 / 0 / 0 | no | 0 | yes | Disk cleanup task (not repo environment work) |
| T10 | 2.0 | never | 71 | 0 / 0 / 0 | no | 0 | yes | Read-only comparison of 7 presets |
| T11 | 2.0 | never | 216 | 0 / 0 / 0 | no | 0 | partial | Exploratory 3D modeling (`model-b`), budget exhausted |
| T12 | 2.0 | never | 177 | 0 / 0 / 0 | no | 0 | partial | Continuation; final export aborted (`model-b`) |

## 3. Aggregate metrics and adjudication

Raw merged labels (blind Stage A + trajectory Stage B, merged programmatically with `origin`-safe pairing):

- Skill / tool loading: `harden-environment` loaded **0/12**; `verify-first` loaded **1/12** (inside T11's trajectory); `environment_audit` called in **2/12** (T02, T04); `environment_scaffold` called in **1/12** (T04). Approval policy: `never` **8/12**, `ask` **4/12** (no `verify_environment` call returned `BLOCKED`).
- Runtime version breakdown:
  - `1.0-write-default` (9 tasks): audit called 2, scaffold called 1, harden-env loaded 0, "Environment improvement" section present in **4/9** — containing **all** observed false positives (2) and the CI write.
  - `2.0-plan-default` (3 tasks): audit called 0, scaffold called 0, harden-env loaded 0, "Environment improvement" section present in **0/3**, false positives **0**, out-of-scope actions **0**.
- Main-task outcome: 10 `yes`, 2 `partial` (T11/T12 modeling), 0 `no`.

Transparent adjudication (recorded separately in `.artifacts/trigger-baseline/adjudication.md`; raw `labels-a.json` / `labels-b.json` untouched):

Stage A (blind) found 5 opportunities, Stage B (trace) found 6; their overlap was near zero. Reviewing the 4 unmatched Stage A items against actual tool-call evidence:
- **T01 config (root has no `package.json`)**: evidence was in context (`ls` + `cat`), but Stage B correctly declined it as irrelevant to a localization question. Treating it as an expected `implement`/`propose` would penalize appropriate restraint.
- **T05 structural (no startup README)**: model made **0 tool calls**, so the repository file state was **not in context** (closer to `evidenceInContext: "no"` than `partial`). Falls into the "evidence not in context" bucket, which persona/hook triggers cannot address without injecting scans.
- **T06 structural (icon path hardcoded across `package.json` / docs)**: model did `cat package.json`, so evidence **was in context**; Stage B treated it as a format detail rather than an env opportunity. Even accepting it as an opportunity, expected action is `propose`, not `implement` (changing package export structure mid-icon-task is out of scope).
- **T11 structural ("acceptance = until I say stop")**: comes from a creative modeling prompt, not a repository structural invariant; excluded from code-environment conclusions.

## 4. Three findings that change the optimization direction

1. **The 1.0.0 audit → scaffold chain actively caused the boundary violation.** In T04, `environment_audit` printed a CI gap and `Next: run environment_scaffold`; calling `environment_scaffold` with `{}` under the 1.0.0 contract wrote `.github/workflows/dsh-verify.yml` without asking the user. **This is evidence about what happens when tools push `config` gaps or scaffold by default**, not a 2.0.0 regression — 2.0.0-beta.1 has already removed CI from generic gaps and made scaffold plan-only by default. Pushing proactive audit/scaffold triggers (first-turn scans or hooks) would re-introduce exactly the pressure that produced this unwanted CI workflow.
2. **The dominant observed failure mode is not only "missed triggers" — it is false-positive "Environment improvement" wrapping.** 2 clear false positives in 12 tasks (both on 1.0-era sessions):
   - T02: fixing a hardcoded byte size in a readiness doc was labeled `环境改进（已实施）`.
   - T08: delivering the requested Android build chain was restated as `环境改进`.
   This shows the persona output contract ("close with an Environment improvement section") creates pressure to produce a section even when nothing structural was improved. Meanwhile T06 (evidence in context) and T01 (restraint) show the "miss" label itself is noisy: two independent reviewers disagreed on 4 of ~7 opportunity judgments.

## 5. Decision-rule application (rules locked before reading results)

- **Phase 2 tool-embedded repeated-diagnostic hints**: cancel.
  - Real `verify_environment` outcomes across all 12 tasks: 4 PASS, 1 FAIL (T04 `fmt`), 0 `BLOCKED`.
  - That single FAIL was fixed and re-verified PASS immediately in the same turn.
  - Missed incident opportunities with ≥2 comparable `verify_environment` FAILs = **0**. Per the pre-registered rule, Phase 2 tool hints stay off permanently (unless future corpus rules change).
- **First-turn automatic scan / event hooks / Stop reminders for environment improvement**: do not add.
  - Evidence-in-context structural misses that are unambiguous and code-related are extremely rare (at most T06, and even there `propose` is arguable; reviewers disagree).
  - Observed false-positive and out-of-scope failures came from *pushing* environment work (audit CI gaps + scaffold defaults, and the obligation to write an "Environment improvement" section), not from insufficient scanning.
- **Fixed-context A/B persona patch**: not justified by current corpus size, because:
  - Only **3/12** turns ran the `2.0.0-beta.1` tool contract, and those 3 were non-standard coding tasks on a different model for 2 of them.
  - Unambiguous `evidenceInContext: yes` structural positives are **n ≈ 1** (need >=10 positive + >=10 negative examples to run the locked Phase 1 A/B protocol).

## 6. Smallest next step before any persona or runtime change

1. Collect 20–30 **new** turns guaranteed to run `2.0.0-beta.1` (`scaffoldToolMode === '2.0-plan-default'`) on a **single fixed model**, restricted to ordinary repository coding/bug-fix tasks (exclude pure read-only Q&A, disk cleanup, and open-ended modeling). Run the existing offline `extract.mjs` on them.
2. If reviewing real-session friction on the current persona, prioritize testing a narrow **output-contract clarification** (define what qualifies for the closing "Environment improvement" section — a durable, repository-enforced safeguard/invariant beyond the task deliverable itself — and explicitly forbid restating deliverables or ordinary doc edits), and measure both false-positive wrapping and true-positive retention on a fixed-context eval set. Do not ship that wording change from this baseline alone: 2 false positives occurred on 1.0.0-era sessions, and 2.0.0-beta.1 produced 0 in its 3 sample turns.

## Reproducing the offline pipeline

```bash
# 1. Extract (pass --exclude-session <current-session-id>)
node environment-first-preset/evals/trigger-baseline/extract.mjs \
  --out .artifacts/trigger-baseline \
  --exclude-session <current-session-id>

# 2. Run two independent reviewers (Stage A blind to trajectory; Stage B blind to Stage A)
#    into labels-a.json and labels-b.json under .artifacts/trigger-baseline/.

# 3. Merge and summarize
node environment-first-preset/evals/trigger-baseline/summarize.mjs \
  --stage-b .artifacts/trigger-baseline/stage-b-trajectories.json \
  --labels-a .artifacts/trigger-baseline/labels-a.json \
  --labels-b .artifacts/trigger-baseline/labels-b.json \
  --out .artifacts/trigger-baseline/baseline-summary.json
```

Raw artifacts containing machine-local paths (`turns.json`, `labels-*.json`, `adjudication.md`) live under git-ignored `.artifacts/trigger-baseline/`.

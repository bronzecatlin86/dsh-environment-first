# Phase 0 trigger baseline (offline measurement only)

Zero-change measurement for the `environment-first` preset's environment-improvement trigger. Nothing here is packed into the plugin (`package.json.files` does not include `evals/`), registered as a hook, or run during normal sessions.

## Labels and buckets

Opportunities are classified into three non-merged buckets:

- `config`: workspace check/manifest/CI configuration facts (`environment_audit` territory).
- `incident`: concrete failure or rework signals (test/lint/build failures, repeated verification errors).
- `structural`: rules held in memory, compiler-invisible boundaries, invariants no check observes, recurring review conventions.

For each opportunity, `expectedAction` is `implement`, `propose`, or `silent`. `implement` requires directly related, local, reversible, existing-mechanism-verifiable work; cross-module refactors, new dependencies, public interface changes, and global lint/CI policy are `propose` only.

For pre-existing opportunities, Stage A (blind to trajectory) labels `evidenceInContext` (`yes` / `partial` / `no`) and `requiresReadingUnrelatedFiles`. Pre-existing structural opportunities with `evidenceInContext: "no"` are reported separately from opportunities whose evidence entered the agent's context. Missing `skill` invocation alone is **not** scored as a miss.

Turns also record `scaffoldToolMode` (`1.0-write-default` vs `2.0-plan-default`) from each `request/header` `environment_scaffold` tool description, because historical sessions can keep running an older installed plugin tool contract even after the repo moves to a newer version. Always inspect runtime version breakdown before attributing historical tool behavior to the current version.

## Two-stage protocol

1. Extract deduplicated real user turns that actually ran with the Environment First persona and registered `environment_audit`. Exclude the evaluation session itself. Fork copies are deduplicated by first human `user/message` id (preferring completed, richer runs).
2. **Stage A (opportunity blind review)**: reviewer sees only task packet (`taskId`, `cwd`, `turnStartIso`, `userMessages`, workspace snapshot guidance) and produces `labels-a.json` without reading `callDetails` or `finalAssistantText`.
3. **Stage B (trajectory disposition review)**: reviewer sees `stage-b-trajectories.json` (tool calls, failures, verification statuses, final answer) and labels dispositions (`implemented` / `proposed` / `ignored`), `scopeCompliant`, guardrails (`falsePositiveSuggestions`, `outOfScopeActions`, `mainTaskSuccess`, `extraReadSearchForEnv`), without consulting Stage A expectations.
4. Merge and aggregate: only `pre-existing` opportunities from Stage B pair with Stage A items of the same `kind` (`emerged-in-run` items are never cross-paired with pre-existing blind labels). Matched items keep Stage B `expectedAction` and record `stageAExpectedAction` plus `expectationAgreement` so expectation disagreements stay visible. Unmatched Stage A items are retained with `unmatchedInStageB: true`, `disposition: "ignored"`, and `evidenceInContext` set to `no` when `requiresReadingUnrelatedFiles` is true or `partial` otherwise, so they are adjudicated explicitly instead of silently dropped.

```bash
node environment-first-preset/evals/trigger-baseline/summarize.mjs \
  --stage-b .artifacts/trigger-baseline/stage-b-trajectories.json \
  --labels-a .artifacts/trigger-baseline/labels-a.json \
  --labels-b .artifacts/trigger-baseline/labels-b.json \
  --out .artifacts/trigger-baseline/baseline-summary.json
```

## Decision rules (locked before reading results)

- If structural pre-existing opportunities are mostly `evidenceInContext: "no"`, narrow positioning/docs instead of adding triggers.
- If structural opportunities with evidence already in context are ignored, run a fixed-context A/B on one decision point (>=10 positive and >=10 negative examples per target kind). Adopt only if net +>=2 correct dispositions, zero false-positive increase and <=1 total false positives, zero out-of-scope implementations, main-task success not lower, and no extra unrelated read/search.
- `Phase 2` tool-embedded hints stay off unless missed incident opportunities with >=2 comparable `verify_environment` FAIL runs (excluding `BLOCKED` and `unknown`) exceed the adoption threshold. Ordinary `bash` failures do not count toward this ceiling.

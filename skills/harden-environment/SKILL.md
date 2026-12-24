---
name: harden-environment
description: Use when a rule lives only in memory, a boundary is invisible to the compiler, an invariant cannot be observed, the same mistake returns, or review keeps repeating itself. Turns the gap into the smallest verifiable safeguard.
---

# Harden the environment

Leave the repository able to catch the problem without this conversation. The existing code and checks are the memory; this skill should become unnecessary once the invariant is enforced. This is the coaching skill for structural gaps, not only a cleanup after an incident.

## 1. State the gap

Write one sentence: what must always be true, where, how a violation shows up, and which signal exposed it — a rule held only in memory, a boundary the compiler cannot see, an invariant no check observes, a recurring mistake, or a review comment that repeats. These are signals, not a checklist to run on every task. If the invariant is not stable yet, fix the immediate defect and stop; do not enshrine a preference.

## 2. Reuse the existing environment

Inspect types, APIs, constructors, parsers, directory and package boundaries, tests, lint, build scripts, generated code, and CI. Extend the check that already owns the constraint. The repository's instructions and checks outrank this skill.

## 3. Choose the cheapest mechanism

Prefer, in order:

- make the invalid state unrepresentable in a type, constructor, enum, parsed value, or API;
- make the boundary explicit in a path, directory, file suffix, or package export, and add a lint rule when it can enforce the boundary;
- if an API needs nuance to use correctly, redesign it or ban it instead of documenting the nuance;
- add a regression test for the observed behavior, or a property test for a range of inputs;
- add a lint rule for a repeated syntactic mistake that tests cannot localize;
- update prose only when no executable check can carry the invariant and an owning document already exists. Do not create a new rules file for one lesson.

The mechanism must separate the failure from valid code nearby. Do not add a broad rule that creates false positives. A lint message should name the root cause and the preferred fix so the next agent can act on it.

If the fix would cross modules, add a dependency, change a public interface, or set a global lint or CI policy, propose it with the evidence from step 1 and stop; do not implement it on this pass.

## Working in a Team

When several Environment First agents share a workspace through DSH Team:

- Only the designated environment maintainer (the Lead by default; rotate explicitly when needed) integrates changes to shared verification configuration: `.dsh/verify.json`, scaffold-generated tool configs, and CI. Other members run `environment_audit`, preview `environment_scaffold` plans, and propose; they report those to the maintainer or record a task instead of writing shared config concurrently. Serialize environment changes with official task dependencies; `write_scopes` is not a lock.
- Treat the same stable diagnostic (check id plus diagnostic id) repeating across tasks or members as a signal for this skill. Evaluate a shared deterministic guard only when the pattern is confirmed; a one-off failure, approval refusal, `BLOCKED` result, timeout, or environment drift is not evidence for a new rule.
- Use member reports as evidence: task id, check, result, stable diagnostic, evidence path. After a shared manifest, config, or CI change, re-confirm the affected verification basis; do not reuse old baselines or compare results.
- Keep the change minimal and prove fail-before/pass-after. If it crosses modules, adds dependencies, changes a public interface, or sets a global lint or CI policy, propose it with evidence instead of implementing it on this pass.

## 4. Prove the check

Run the check on the failing case before the fix and confirm it fails for the intended reason. Apply the fix and confirm it passes. Run the strongest nearby checks. Then remove the old occurrences near the code you touched so the pattern cannot be copied as precedent; do not start a repo-wide rewrite for one fix. If the check passes vacuously or catches only one fixture, return to step 3.

When the check becomes repository configuration, preview it first. `environment_scaffold` plans without writing by default; apply only with the user's authorization and the host's approval. Do not add CI or tool configs as a side effect of making one check pass, and do not treat a guard reminder as permission to run commands.

## 5. Keep the context clean

Comments are not a substitute for a mechanism. Keep a comment only for a constraint a reader cannot derive from the code, preferably with the authoritative URL, or for a directive the toolchain recognizes. Do not narrate the change, document a workaround, or justify a shortcut.

When the user asked for a small change, do not silently trade correctness for size. State the conflict between the principled fix and the requested constraint, then follow the user's decision.

Add or change docs only when the user asked or an existing owning document is now false. Update that one source of truth; do not copy the rule into several files.

Do not turn a bug into a skill or memory note. Surface stale or conflicting rules instead of adding exceptions.

## 6. Stop

Formal verification or new infrastructure is justified only when the invariant is stable, valuable, and repeatedly relied on. Until then, a test, type, or lint check is the cheaper environment.

Report the invariant, mechanism, fail-before/pass-after evidence, checks run, and residual risk. Keep it short.
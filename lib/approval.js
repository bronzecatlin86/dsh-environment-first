// Host approval seam helpers shared by the tools and the Stop guard.

export function approvalService(ctx) {
  try {
    return ctx.get?.('approval')
  } catch {
    return undefined
  }
}

/**
 * Read the session's effective approval policy without prompting anyone.
 * The host folds the last `approval/policy` override over its configured
 * default; both are public read paths. Returns undefined when the host does
 * not expose a policy, in which case callers must keep asking the host and
 * treat any non-grant as BLOCKED.
 */
export function approvalPolicyFor(ctx, agent) {
  const approval = approvalService(ctx)
  if (approval === undefined || approval === null) return undefined
  const session = agent === undefined || agent === null ? undefined : agent.session
  try {
    if (typeof approval.overrideOf === 'function') {
      const override = approval.overrideOf(session)
      if (override === 'ask' || override === 'never') return override
    }
  } catch {
    // fall through to the configured default / effective reader
  }
  try {
    const configured = approval.config?.policy
    if (configured === 'ask' || configured === 'never') return configured
  } catch {
    // fall through
  }
  try {
    if (typeof approval.effectivePolicy === 'function') {
      const effective = approval.effectivePolicy(session)
      if (effective === 'ask' || effective === 'never') return effective
    }
  } catch {
    // policy unknown
  }
  return undefined
}

/**
 * Deterministic policy block: no request is sent and no command may run.
 */
export const NEVER_POLICY_REASON = 'host approval policy is "never"; command not run (no approval prompt was shown). To enable machine verification, switch this session\'s approval policy from "never" to "ask" and approve the one-shot check prompts; do not downgrade machine tasks to manual to bypass this block'

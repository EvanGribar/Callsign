// Classifies how an agent run ended.

const USAGE_LIMIT = /usage limit|limit reached|rate.?limit|too many requests|\b429\b|out of (extra )?usage|credit balance|quota/i;

/**
 * Separates infrastructure failures (the agent never got a fair attempt: auth, API errors, usage
 * limits, crashes) from debugging failures (the agent ran and didn't succeed). A timeout counts as
 * a debugging failure: the agent had the full time budget.
 */
export function classifyOutcome(outcome, metrics) {
  const text = [metrics?.resultText, outcome.stderr, metrics?.terminalReason, ...(metrics?.rateLimitEvents ?? [])].filter(Boolean).join("\n");
  const usageLimit = USAGE_LIMIT.test(text) || metrics?.apiErrorStatus === 429;
  if (outcome.timedOut) return { agentError: "timeout", infrastructureFailure: false, usageLimit };
  if (metrics && metrics.resultSubtype === undefined) {
    return { agentError: `no result (exit ${outcome.exitCode})`, infrastructureFailure: true, usageLimit };
  }
  if (metrics?.isError) {
    const apiFailure = Boolean(metrics.apiErrorStatus) || /api_error|authentication|overloaded/i.test(text) || usageLimit;
    return { agentError: metrics.resultText || metrics.resultSubtype || "error result", infrastructureFailure: apiFailure, usageLimit };
  }
  if (outcome.exitCode !== 0) return { agentError: `exit ${outcome.exitCode}`, infrastructureFailure: !metrics, usageLimit };
  return { agentError: undefined, infrastructureFailure: false, usageLimit: false };
}

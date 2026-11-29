// Anthropic monthly usage-cap detection for the live eval.
//
// CI run 46280959464 (2026-11-29) passed every question it reached, then
// callAnthropic threw:
//   Anthropic API request failed (400): {"type":"error","error":{"type":"invalid_request_error","message":"You have reached your specified API usage limits. You will regain access on 2026-12-01 at 00:00 UTC."},...}
// That triple — HTTP 400, error.type invalid_request_error, and that
// usage-limits message — is the spend cap. It is not a wrong answer.
//
// A 429 is the cap only when the message is that same usage-limit refusal.
// Ordinary rate limiting (Voyage embed retries, Anthropic per-minute
// rate_limit_error) must not take the skip path.

// Distinct non-zero exit. .github/workflows/ci.yml treats this as a
// neutral skip (step succeeds). Any other non-zero exit fails the run.
export const SPEND_CAP_EXIT_CODE = 78;

const THROWN_RE = /^Anthropic API request failed \((\d{3})\): ([\s\S]*)$/;
const USAGE_LIMIT_MESSAGE = /you have reached your specified api usage limits/i;

function parseAnthropicFailure(err) {
  const text = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  const match = THROWN_RE.exec(text);
  if (!match) return null;
  let body;
  try {
    body = JSON.parse(match[2]);
  } catch {
    return null;
  }
  const error = body?.error;
  if (!error || typeof error !== "object") return null;
  return {
    status: Number(match[1]),
    type: typeof error.type === "string" ? error.type : null,
    message: typeof error.message === "string" ? error.message : "",
  };
}

export function isAnthropicSpendCapError(err) {
  const parsed = parseAnthropicFailure(err);
  if (!parsed || !USAGE_LIMIT_MESSAGE.test(parsed.message)) return false;
  // The signal from run 46280959464.
  if (parsed.status === 400 && parsed.type === "invalid_request_error") return true;
  // Generic 429s stay failures. Only the usage-limit message promotes one.
  if (parsed.status === 429) return true;
  return false;
}

// `passFlags` are questions already graded before the cap. Skip only when
// every one of them passed (including when none had run yet).
export function outcomeAfterSpendCap(passFlags) {
  const completed = passFlags.length;
  const passed = passFlags.filter(Boolean).length;
  return {
    action: passed === completed ? "skip" : "fail",
    completed,
    passed,
  };
}

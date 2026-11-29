import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SPEND_CAP_EXIT_CODE, isAnthropicSpendCapError, outcomeAfterSpendCap } from "./anthropic-error.mjs";

// Body logged by actions/runs/46280959464, job audit-rag-assistant-eval.
const CAP_MESSAGE =
  "You have reached your specified API usage limits. You will regain access on 2026-12-01 at 00:00 UTC.";

function anthropicError(status, error) {
  const body = JSON.stringify({
    type: "error",
    error,
    request_id: "req_011ChXVuQ4y3v562mgUUM3pi",
  });
  return new Error(`Anthropic API request failed (${status}): ${body}`);
}

describe("isAnthropicSpendCapError", () => {
  it("matches the HTTP 400 invalid_request_error usage-cap refusal from CI", () => {
    const err = anthropicError(400, {
      type: "invalid_request_error",
      message: CAP_MESSAGE,
    });
    assert.equal(isAnthropicSpendCapError(err), true);
    // The log line, without the "eval: " prefix the catch handler adds.
    assert.equal(
      isAnthropicSpendCapError(
        new Error(
          `Anthropic API request failed (400): {"type":"error","error":{"type":"invalid_request_error","message":"${CAP_MESSAGE}"},"request_id":"req_011ChXVuQ4y3v562mgUUM3pi"}`
        )
      ),
      true
    );
  });

  it("does not match other 400 invalid_request_error bodies", () => {
    assert.equal(
      isAnthropicSpendCapError(
        anthropicError(400, { type: "invalid_request_error", message: "max_tokens: field required" })
      ),
      false
    );
    assert.equal(
      isAnthropicSpendCapError(
        anthropicError(400, {
          type: "invalid_request_error",
          message:
            "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.",
        })
      ),
      false
    );
    assert.equal(
      isAnthropicSpendCapError(
        anthropicError(400, { type: "invalid_request_error", message: "Token usage limit for this request" })
      ),
      false
    );
  });

  it("does not match auth failures or the wrong error type", () => {
    assert.equal(
      isAnthropicSpendCapError(
        anthropicError(401, { type: "authentication_error", message: "invalid x-api-key" })
      ),
      false
    );
    assert.equal(
      isAnthropicSpendCapError(anthropicError(400, { type: "authentication_error", message: CAP_MESSAGE })),
      false
    );
    assert.equal(
      isAnthropicSpendCapError(anthropicError(400, { type: "rate_limit_error", message: CAP_MESSAGE })),
      false
    );
  });

  it("does not treat a generic 429 rate limit as the cap", () => {
    assert.equal(
      isAnthropicSpendCapError(
        anthropicError(429, {
          type: "rate_limit_error",
          message:
            "Number of request tokens has exceeded your per-minute rate limit (org: 10000, model: claude-haiku-4-5-20251001)",
        })
      ),
      false
    );
    assert.equal(
      isAnthropicSpendCapError(
        anthropicError(429, { type: "rate_limit_error", message: "rate limit exceeded" })
      ),
      false
    );
    assert.equal(
      isAnthropicSpendCapError(
        new Error("embed.mjs: exceeded max retries after repeated rate limiting (429): {}")
      ),
      false
    );
  });

  it("treats a 429 as the cap only when the message is the usage-limit refusal", () => {
    assert.equal(
      isAnthropicSpendCapError(
        anthropicError(429, { type: "rate_limit_error", message: CAP_MESSAGE })
      ),
      true
    );
  });

  it("does not match code errors, assertion failures, or unparseable bodies", () => {
    assert.equal(isAnthropicSpendCapError(new Error("assertion failed")), false);
    assert.equal(isAnthropicSpendCapError(new Error("Anthropic API request failed (400): not-json")), false);
    assert.equal(isAnthropicSpendCapError("Anthropic API request failed (400): {}"), false);
    assert.equal(isAnthropicSpendCapError(null), false);
  });
});

describe("outcomeAfterSpendCap", () => {
  it("skips when every completed question passed, including none yet", () => {
    assert.deepEqual(outcomeAfterSpendCap([]), { action: "skip", completed: 0, passed: 0 });
    assert.deepEqual(outcomeAfterSpendCap([true, true]), { action: "skip", completed: 2, passed: 2 });
  });

  it("fails when any answered question failed", () => {
    assert.deepEqual(outcomeAfterSpendCap([true, false]), { action: "fail", completed: 2, passed: 1 });
    assert.deepEqual(outcomeAfterSpendCap([false]), { action: "fail", completed: 1, passed: 0 });
  });
});

describe("SPEND_CAP_EXIT_CODE", () => {
  it("is the non-zero code ci.yml maps to a neutral skip", () => {
    assert.equal(SPEND_CAP_EXIT_CODE, 78);
    assert.notEqual(SPEND_CAP_EXIT_CODE, 0);
    assert.notEqual(SPEND_CAP_EXIT_CODE, 1);
  });
});

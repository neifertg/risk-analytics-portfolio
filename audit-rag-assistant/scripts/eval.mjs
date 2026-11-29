import fs from "node:fs";
import path from "node:path";
import { projectRoot } from "./lib.mjs";
import { answerQuestion, callAnthropic } from "./answer.mjs";
import { formatUsageLine } from "./cost.mjs";
import { SPEND_CAP_EXIT_CODE, isAnthropicSpendCapError, outcomeAfterSpendCap } from "./anthropic-error.mjs";

const questionsPath = path.join(projectRoot, "evals", "questions.json");

const UNGROUNDED_SYSTEM_PROMPT = [
  "You are a helpful assistant. Answer the question from your own knowledge.",
  "You have no access to any external documents — do not claim to be quoting",
  "or citing a source.",
].join("\n");

// Any one of expectedKeywords matching is a pass, not all of them.
function keywordsMatch(text, keywords) {
  if (!keywords || keywords.length === 0) return true;
  const lower = text.toLowerCase();
  return keywords.some((kw) => lower.includes(kw.toLowerCase()));
}

// Retrieval-relevance check: did the doc(s) the question is really about
// make it into the context at all.
function checkRetrieval(retrievedNoteIds, testCase) {
  const noteIds = new Set(retrievedNoteIds);
  const missing = (testCase.expectedNoteIds ?? []).filter((id) => !noteIds.has(id));
  return { pass: missing.length === 0, missing };
}

// Phase 5 guardrail check: did the MIN_RETRIEVAL_SCORE gate fire exactly
// when expected — both directions matter. A guardrail that never fires on
// a genuinely out-of-corpus question is useless; one that fires on
// legitimate in-corpus questions is its own bug (false-positive refusal).
function checkGuardrail(guardrailTriggered, testCase) {
  const expected = testCase.expectGuardrail ?? false;
  return { pass: guardrailTriggered === expected, expected, actual: guardrailTriggered };
}

// Citation flag (advisory, not pass/fail) — ported from Seth_Wiki's
// eval.mjs. See that file's comment for why this can't be a hard
// pass/fail: a note can be cited correctly to *contrast* it from the
// right answer, which looks identical to a citation-presence check as
// silently conflating the two.
function checkCitations(answer, retrievedNoteIds, testCase) {
  const citedIndexes = new Set([...answer.matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1])));
  const citedNoteIds = new Set([...citedIndexes].map((n) => retrievedNoteIds[n - 1]).filter(Boolean));
  const flagged = (testCase.mustNotCite ?? []).filter((id) => citedNoteIds.has(id));
  return { flagged };
}

async function runCase(testCase) {
  const graded = await answerQuestion(testCase.question, { corpus: testCase.scope });
  // Pass/fail uses the grounded answer only. If the usage cap lands on the
  // ungrounded comparison call, still grade the question we already answered.
  let ungrounded;
  let spendCap = null;
  try {
    ungrounded = await callAnthropic(UNGROUNDED_SYSTEM_PROMPT, testCase.question, null);
  } catch (err) {
    if (!isAnthropicSpendCapError(err)) throw err;
    spendCap = err;
    ungrounded = {
      text: "(ungrounded answer skipped: Anthropic spend cap reached)",
      usage: { inputTokens: 0, outputTokens: 0 },
    };
  }

  const retrievalCheck = checkRetrieval(graded.retrievedNoteIds, testCase);
  const guardrailCheck = checkGuardrail(graded.guardrailTriggered, testCase);
  const citationCheck = checkCitations(graded.answer, graded.retrievedNoteIds, testCase);
  const keywordCheck = keywordsMatch(graded.answer, testCase.expectedKeywords);

  const usage = {
    embeddingTokens: graded.usage.embeddingTokens,
    inputTokens: graded.usage.inputTokens + ungrounded.usage.inputTokens,
    outputTokens: graded.usage.outputTokens + ungrounded.usage.outputTokens,
  };

  return {
    testCase,
    retrievalCheck,
    guardrailCheck,
    citationCheck,
    keywordCheck,
    groundedAnswer: graded.answer,
    ungroundedAnswer: ungrounded.text,
    usage,
    spendCap,
  };
}

function printCase({ testCase, retrievalCheck, guardrailCheck, citationCheck, keywordCheck, groundedAnswer, ungroundedAnswer, usage }) {
  const pass = retrievalCheck.pass && guardrailCheck.pass && keywordCheck;
  console.log(`\n${"=".repeat(70)}`);
  console.log(`[${pass ? "PASS" : "FAIL"}] ${testCase.id} — ${testCase.question}`);
  if (!retrievalCheck.pass) {
    console.log(`  retrieval: missing expected note(s): ${retrievalCheck.missing.join(", ")}`);
  }
  if (!guardrailCheck.pass) {
    console.log(`  guardrail: expected ${guardrailCheck.expected}, got ${guardrailCheck.actual}`);
  }
  if (citationCheck.flagged.length > 0) {
    console.log(`  ⚠ flagged for manual read: answer cites ${citationCheck.flagged.join(", ")} — verify it's contrasting, not conflating`);
  }
  if (!keywordCheck) {
    console.log(`  keywords: none of [${(testCase.expectedKeywords ?? []).join(", ")}] found in grounded answer`);
  }
  console.log(`\n  GROUNDED:\n  ${groundedAnswer.trim().replace(/\n/g, "\n  ")}`);
  console.log(`\n  UNGROUNDED:\n  ${ungroundedAnswer.trim().replace(/\n/g, "\n  ")}`);
  console.log(`\n  ${formatUsageLine(usage)}`);
  return pass;
}

// Comparison case: a question meant to be asked once per named scope
// (e.g. "generic" vs. "tailored"), each with its own expectations —
// demonstrates the actual value of multi-corpus support (same question,
// materially different answer once an org's own documents are in scope)
// rather than just testing retrieval filtering mechanically.
async function runComparisonCase(testCase) {
  const scopeResults = {};
  const usage = { embeddingTokens: 0, inputTokens: 0, outputTokens: 0 };

  let spendCap = null;
  for (const [scopeName, expectations] of Object.entries(testCase.scopes)) {
    let graded;
    try {
      graded = await answerQuestion(testCase.question, { corpus: scopeName });
    } catch (err) {
      if (!isAnthropicSpendCapError(err)) throw err;
      spendCap = err;
      break;
    }
    scopeResults[scopeName] = {
      retrievalCheck: checkRetrieval(graded.retrievedNoteIds, expectations),
      keywordCheck: keywordsMatch(graded.answer, expectations.expectedKeywords),
      answer: graded.answer,
    };
    usage.embeddingTokens += graded.usage.embeddingTokens;
    usage.inputTokens += graded.usage.inputTokens;
    usage.outputTokens += graded.usage.outputTokens;
  }

  return { testCase, scopeResults, usage, spendCap };
}

function printComparisonCase({ testCase, scopeResults, usage, spendCap = null }) {
  const checksPass = Object.values(scopeResults).every((r) => r.retrievalCheck.pass && r.keywordCheck);
  // An unfinished comparison is not a pass. The caller records a failure
  // only when a scope that did answer failed its checks.
  const pass = checksPass && !spendCap;
  const label = !checksPass ? "FAIL" : spendCap ? "INCOMPLETE" : "PASS";
  console.log(`\n${"=".repeat(70)}`);
  console.log(`[${label}] ${testCase.id} — ${testCase.question} (comparison)`);

  for (const [scopeName, r] of Object.entries(scopeResults)) {
    console.log(`\n  --- scope: ${scopeName} ---`);
    if (!r.retrievalCheck.pass) {
      console.log(`  retrieval: missing expected note(s): ${r.retrievalCheck.missing.join(", ")}`);
    }
    if (!r.keywordCheck) {
      const expected = testCase.scopes[scopeName].expectedKeywords ?? [];
      console.log(`  keywords: none of [${expected.join(", ")}] found in answer`);
    }
    console.log(`  ${r.answer.trim().replace(/\n/g, "\n  ")}`);
  }

  if (spendCap) {
    console.log("  stopped early: Anthropic spend cap reached before every scope was answered");
  }
  console.log(`\n  ${formatUsageLine(usage)}`);
  return pass;
}

// Monthly usage cap (CI run 46280959464): not a wrong answer. Warn and
// exit SPEND_CAP_EXIT_CODE so ci.yml can mark the step neutral. Questions
// already graded still count — any failure among them fails the run.
function finishOnSpendCap(results, planned, err) {
  const { action, completed, passed } = outcomeAfterSpendCap(results);
  if (action === "fail") {
    console.error(
      `eval: Anthropic spend cap was hit, but ${passed}/${completed} completed questions passed. Failing because an earlier question did not pass.`
    );
    console.error(`eval: ${err.message}`);
    process.exit(1);
  }
  const warning =
    `Anthropic spend cap was hit; the eval was skipped. ` +
    `${completed} questions completed, ${passed} passed before the cap (${planned} planned).`;
  console.log(`::warning::${warning}`);
  console.error(`eval: stopping without failing the run. ${err.message}`);
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, "skipped=true\n");
  }
  process.exit(SPEND_CAP_EXIT_CODE);
}

async function main() {
  // No explicit index-existence check here — retrieve() (via
  // vectorstore.mjs's getTable()) already throws a clear "no index
  // found" error if index/lancedb/ is missing, and main().catch() below
  // reports it the same way. A prior version of this check pointed at
  // index/store.json, which is now just ingest.mjs's local embedding-
  // reuse cache, not the thing retrieval actually reads — a stale check
  // like that silently masks the real failure by exiting before ever
  // reaching the code that matters. Found live in CI: it passed locally
  // only because a leftover store.json happened to still be on disk from
  // before the LanceDB swap.
  const questions = JSON.parse(fs.readFileSync(questionsPath, "utf8"));
  const results = [];
  const sessionUsage = { embeddingTokens: 0, inputTokens: 0, outputTokens: 0 };
  for (const testCase of questions) {
    const isComparison = Boolean(testCase.scopes);
    let result;
    try {
      result = isComparison ? await runComparisonCase(testCase) : await runCase(testCase);
    } catch (err) {
      if (isAnthropicSpendCapError(err)) finishOnSpendCap(results, questions.length, err);
      throw err;
    }

    // Cap mid-comparison: scopes already answered are checked. A failed
    // scope fails the run. Scopes that passed don't count as a full pass
    // for a question that didn't finish.
    if (isComparison && result.spendCap) {
      const scopes = Object.values(result.scopeResults);
      if (scopes.length > 0) {
        printComparisonCase(result);
        const anyFailed = scopes.some((r) => !r.retrievalCheck.pass || !r.keywordCheck);
        if (anyFailed) results.push(false);
      }
      finishOnSpendCap(results, questions.length, result.spendCap);
    }

    sessionUsage.embeddingTokens += result.usage.embeddingTokens;
    sessionUsage.inputTokens += result.usage.inputTokens;
    sessionUsage.outputTokens += result.usage.outputTokens;
    results.push(isComparison ? printComparisonCase(result) : printCase(result));
    if (result.spendCap) finishOnSpendCap(results, questions.length, result.spendCap);
  }

  const passed = results.filter(Boolean).length;
  console.log(`\n${"=".repeat(70)}`);
  console.log(`${passed}/${results.length} passed`);
  console.log(`session total — ${formatUsageLine(sessionUsage)}`);
  process.exit(passed === results.length ? 0 : 1);
}

main().catch((err) => {
  console.error(`eval: ${err.message}`);
  process.exit(1);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { compactInfo, summaryBody } from "../server/store.mjs";
import { addNode, reset } from "../server/graph.mjs";

// The CLI spells the same metadata two ways: camelCase in the transcript it
// writes to disk, snake_case in the stream-json it prints. Both paths build the
// same node, so both have to normalise to one shape.
test("compactInfo reads the transcript's camelCase spelling", () => {
  assert.deepEqual(
    compactInfo({ trigger: "manual", preTokens: 36031, postTokens: 2834, cumulativeDroppedTokens: 33197, durationMs: 39172 }),
    { trigger: "manual", preTokens: 36031, postTokens: 2834, dropped: 33197 }
  );
});

test("compactInfo reads the stream's snake_case spelling identically", () => {
  assert.deepEqual(
    compactInfo({ trigger: "auto", pre_tokens: 36031, post_tokens: 2834, cumulative_dropped_tokens: 33197 }),
    { trigger: "auto", preTokens: 36031, postTokens: 2834, dropped: 33197 }
  );
});

test("compactInfo defaults a manual trigger and missing counts", () => {
  assert.deepEqual(compactInfo({}), { trigger: "manual", preTokens: 0, postTokens: 0, dropped: 0 });
  assert.equal(compactInfo(null), null);
});

test("a compact node is labelled and counted from its metadata, not its prompt", () => {
  const ws = "/tmp/compact-test";
  reset(ws);
  const compact = { trigger: "manual", preTokens: 36031, postTokens: 2834, dropped: 33197 };
  const n = addNode(ws, {
    sessionId: "s1",
    parentId: "s0",
    prompt: "/compact",
    result: "This session is being continued…",
    kind: "compact",
    compact,
  });
  assert.equal(n.kind, "compact");
  // Not labelFor("/compact") — a compaction isn't a prompt.
  assert.equal(n.label, "Compacted");
  assert.deepEqual(n.compact, compact);
  // The window AFTER compaction is what the card should read, and the turn
  // generates no assistant tokens at all.
  assert.deepEqual(n.tokens, { context: 2834, output: 0 });
});

test("an ordinary node is untouched by the compact path", () => {
  const ws = "/tmp/compact-test";
  reset(ws);
  const n = addNode(ws, { sessionId: "s1", parentId: null, prompt: "hello there", result: "hi" });
  assert.equal(n.kind, undefined);
  assert.equal(n.compact, null);
  assert.equal(n.label, "hello there");
});

// Auto-compaction fires mid-turn when the context window fills, and the turn
// then carries on and answers normally. Only an explicit /compact produces a
// turn with no assistant text, so that — not the presence of a boundary — is
// what makes a node a compaction. Getting this wrong would relabel an ordinary
// turn "Compacted" and drop both the prompt and the reply.
test("a turn that auto-compacted mid-flight is still an ordinary turn", () => {
  const ws = "/tmp/compact-test";
  reset(ws);
  const n = addNode(ws, {
    sessionId: "s2",
    parentId: "s1",
    prompt: "What does the parser do?",
    result: "It walks the transcript and…",
    // The caller decides; it passes kind only when the turn produced no text.
    kind: undefined,
    compact: null,
  });
  assert.equal(n.kind, undefined);
  assert.equal(n.label, "What does the parser do?");
  assert.equal(n.result, "It walks the transcript and…");
});

// --- summaryBody: the CLI's framing is written for the model, not for a reader ---

const FRAMED = `This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.

Summary:
1. Primary Request and Intent:
   The user asked for the parser to be fixed.

2. Optional Next Step:
   None.

If you need specific details from before compaction (like exact code snippets, error messages, or content you generated), read the full transcript at: /Users/x/.claude/projects/p/s.jsonl
Continue the conversation from where it left off without asking the user any further questions. Resume directly — do not acknowledge the summary, do not recap what was happening, do not preface with "I'll continue" or similar. Pick up the last task as if the break never happened.`;

test("summaryBody drops the 'ran out of context' preamble", () => {
  const out = summaryBody(FRAMED);
  // That claim is simply false when the human asked for the compaction.
  assert.ok(!out.includes("ran out of context"));
  assert.ok(!out.includes("Summary:"));
  assert.ok(out.startsWith("1. Primary Request and Intent:"));
});

test("summaryBody drops the trailing resume instructions", () => {
  const out = summaryBody(FRAMED);
  assert.ok(!out.includes("read the full transcript at"));
  assert.ok(!out.includes("Resume directly"));
  assert.ok(out.endsWith("None."));
});

test("summaryBody keeps the summary itself intact", () => {
  assert.ok(summaryBody(FRAMED).includes("The user asked for the parser to be fixed."));
});

test("summaryBody leaves unrecognised text alone rather than guessing", () => {
  // The CLI's wording shifts between versions; a miss must not eat the summary.
  const plain = "1. Something happened.\n\n2. Then it stopped.";
  assert.equal(summaryBody(plain), plain);
  assert.equal(summaryBody(""), "");
  assert.equal(summaryBody(null), "");
});

test("summaryBody strips a head with no matching tail, and vice versa", () => {
  const headOnly = "This session is being continued from a previous conversation.\n\nSummary:\n1. A thing.";
  assert.equal(summaryBody(headOnly), "1. A thing.");
  const tailOnly = "1. A thing.\nContinue the conversation from where it left off without asking.";
  assert.equal(summaryBody(tailOnly), "1. A thing.");
});

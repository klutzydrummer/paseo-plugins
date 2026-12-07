// Unit tests for the pure decision logic. Run: npm test  (node --test, no Paseo involved).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  hasLimitEvidence,
  resolveRotationMinutes,
  shouldAllowRotation,
  approxK,
  buildDenyMessage,
  isArmedMarker,
  resolveThreshold,
  shouldBlockResume,
  type ResumeSnapshot,
} from "../shared/decision.ts";
import { DEFAULT_SETTINGS, DEFAULT_THRESHOLD_TOKENS, ResumeGuardSettingsSchema } from "../shared/settings.ts";

const snap = (status: string, tokens: number | undefined): ResumeSnapshot => ({
  status,
  lastUsage: tokens === undefined ? null : { contextWindowUsedTokens: tokens },
});

// The spec's injection matrix: error+60000 blocked; error+10000 allowed; running+60000 allowed; closed+60000 allowed.

test("error + 60000 tokens > 30000 threshold: blocked", () => {
  assert.equal(shouldBlockResume(snap("error", 60_000), DEFAULT_THRESHOLD_TOKENS), true);
});

test("error + 10000 tokens < 30000 threshold: allowed", () => {
  assert.equal(shouldBlockResume(snap("error", 10_000), DEFAULT_THRESHOLD_TOKENS), false);
});

test("running + 60000 tokens: allowed", () => {
  assert.equal(shouldBlockResume(snap("running", 60_000), DEFAULT_THRESHOLD_TOKENS), false);
});

test("closed + 60000 tokens: allowed", () => {
  assert.equal(shouldBlockResume(snap("closed", 60_000), DEFAULT_THRESHOLD_TOKENS), false);
});

// Never block other statuses, whatever the token count.

test("idle and initializing at 60000 tokens: allowed", () => {
  assert.equal(shouldBlockResume(snap("idle", 60_000), DEFAULT_THRESHOLD_TOKENS), false);
  assert.equal(shouldBlockResume(snap("initializing", 60_000), DEFAULT_THRESHOLD_TOKENS), false);
});

// Threshold edge: the block is strictly above the threshold.

test("error + exactly 30000 tokens: allowed (strictly above blocks)", () => {
  assert.equal(shouldBlockResume(snap("error", 30_000), DEFAULT_THRESHOLD_TOKENS), false);
});

// Unknown snapshot pieces never block.

test("error with missing/unreadable usage: allowed", () => {
  assert.equal(shouldBlockResume({ status: "error", lastUsage: null }, DEFAULT_THRESHOLD_TOKENS), false);
  assert.equal(shouldBlockResume({ status: "error", lastUsage: {} }, DEFAULT_THRESHOLD_TOKENS), false);
  assert.equal(shouldBlockResume({ status: null, lastUsage: { contextWindowUsedTokens: 60_000 } }, DEFAULT_THRESHOLD_TOKENS), false);
});

test("custom threshold applies", () => {
  assert.equal(shouldBlockResume(snap("error", 40_000), 50_000), false);
  assert.equal(shouldBlockResume(snap("error", 60_000), 50_000), true);
});

// Settings resolution: unreadable -> default applied (never skip the guard).

test("settings unreadable (read throws / non-ready status): default 30000 applied", () => {
  assert.equal(resolveThreshold(null, DEFAULT_THRESHOLD_TOKENS), 30_000);
  assert.equal(resolveThreshold(undefined, DEFAULT_THRESHOLD_TOKENS), 30_000);
  assert.equal(resolveThreshold({ status: "error" }, DEFAULT_THRESHOLD_TOKENS), 30_000);
  assert.equal(resolveThreshold({ status: "invalid", values: { thresholdTokens: 10_000 } }, DEFAULT_THRESHOLD_TOKENS), 30_000);
});

test("settings ready with a value: value applied; ready without it: default applied", () => {
  assert.equal(resolveThreshold({ status: "ready", values: { thresholdTokens: 10_000 } }, DEFAULT_THRESHOLD_TOKENS), 10_000);
  assert.equal(resolveThreshold({ status: "ready", values: {} }, DEFAULT_THRESHOLD_TOKENS), 30_000);
});

// Message contents: names the agent id and ~Nk tokens, says do not resume, points at the handoff path.

test("deny message is one plain sentence pair (snapshot)", () => {
  assert.equal(
    buildDenyMessage(),
    "This agent's context is too large to resume directly, and its context refresh could not be prepared, " +
      "so nothing was sent to it. Open it again to retry, or archive it.",
  );
});

test("isArmedMarker: armed + non-empty nonce only", () => {
  assert.equal(isArmedMarker({ state: "armed", nonce: "abc" }), true);
  assert.equal(isArmedMarker({ state: "failed", nonce: "abc" }), false);
  assert.equal(isArmedMarker({ state: "armed", nonce: "" }), false);
  assert.equal(isArmedMarker({ state: "armed" }), false);
  assert.equal(isArmedMarker(null), false);
  assert.equal(isArmedMarker("armed"), false);
});

test("approxK rounds like ~Nk", () => {
  assert.equal(approxK(60_000), "~60k");
  assert.equal(approxK(30_000), "~30k");
  assert.equal(approxK(30_400), "~30k");
});

test("schema default is 30000", () => {
  assert.equal(ResumeGuardSettingsSchema.parse({}).thresholdTokens, 30_000);
  assert.equal(DEFAULT_SETTINGS.thresholdTokens, DEFAULT_THRESHOLD_TOKENS);
});

// Rotation exemption (pure logic).

test("hasLimitEvidence matches the CLI limit notices, not ordinary text", () => {
  assert.equal(hasLimitEvidence(["You've hit your 5-hour limit · resets 3pm"]), true);
  assert.equal(hasLimitEvidence(["You\u2019ve reached your Fable 5.2 limit"]), true);
  assert.equal(hasLimitEvidence(["The usage limit has been reached"]), true);
  assert.equal(hasLimitEvidence(["connection reset", "rate limiting is a topic"]), false);
  assert.equal(hasLimitEvidence([]), false);
});

const rot = (over: Partial<Parameters<typeof shouldAllowRotation>[0]> = {}) =>
  shouldAllowRotation({ reason: "refresh", status: "error", archived: false, limitEvidence: true, lastAllowedAt: undefined, now: 1_000_000, windowMs: 1_800_000, ...over });

test("shouldAllowRotation: allows once, denies within the window, allows after it", () => {
  assert.equal(rot(), true);
  assert.equal(rot({ lastAllowedAt: 1_000_000 - 60_000 }), false);
  assert.equal(rot({ lastAllowedAt: 1_000_000 - 1_800_000 }), true);
});

test("shouldAllowRotation: re-arms within the retry window up to the cap", () => {
  const retry = { retryWindowMs: 600_000, maxRetries: 2 };
  assert.equal(rot({ lastAllowedAt: 1_000_000 - 60_000, ...retry, retries: 0 }), true);
  assert.equal(rot({ lastAllowedAt: 1_000_000 - 60_000, ...retry, retries: 2 }), false);
  assert.equal(rot({ lastAllowedAt: 1_000_000 - 700_000, ...retry, retries: 0 }), false);
  assert.equal(rot({ lastAllowedAt: 1_000_000 - 60_000, ...retry, retries: 0, limitEvidence: false }), false);
});

test("shouldAllowRotation: denies resume/import/create, non-error, archived, no evidence", () => {
  for (const reason of ["resume", "import", "create"]) assert.equal(rot({ reason }), false);
  assert.equal(rot({ status: "idle" }), false);
  assert.equal(rot({ archived: true }), false);
  assert.equal(rot({ limitEvidence: false }), false);
});

test("resolveRotationMinutes: value when ready, default otherwise; schema default 30", () => {
  assert.equal(resolveRotationMinutes({ status: "ready", values: { rotationExemptMinutes: 5 } }, 30), 5);
  assert.equal(resolveRotationMinutes({ status: "invalid" }, 30), 30);
  assert.equal(resolveRotationMinutes(null, 30), 30);
  assert.equal(ResumeGuardSettingsSchema.parse({}).rotationExemptMinutes, 30);
});

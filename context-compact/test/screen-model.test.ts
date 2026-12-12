// Settings-screen mapping and the single hard threshold. Run: npm test.
import test from "node:test";
import assert from "node:assert/strict";
import { classifyTokens, FRESH_NUDGE, hardNudgeSuppressed, type NudgeState } from "../shared/decision.ts";
import { applyHardField, applyRepeat, effective, hardFieldValue, hardWarning, repeatMode, repeatN } from "../shared/screen-model.ts";
import { ContextCompactSettingsSchema, DEFAULT_SETTINGS } from "../shared/settings.ts";

const mk = (over: Record<string, unknown> = {}) => ContextCompactSettingsSchema.parse(over);

// The live values at the time of the cleanup (read-only copy of ~/.paseo/plugin-settings/context-compact/config.json).
const LIVE = { softTokens: 160000, hardTokens: 240000, hardCeilingEnabled: true, hardCeilingTokens: 240000, softRepeatTurns: 2 };

test("repeat mode derives from the two stored keys and round-trips", () => {
  assert.equal(repeatMode(mk()), "once");
  assert.equal(repeatMode(mk({ softRepeatTurns: 2 })), "turns");
  assert.equal(repeatMode(mk({ softRepeatTokens: 20000 })), "tokens");
  assert.equal(repeatMode(mk({ softRepeatTokens: 5, softRepeatTurns: 2 })), "both");
  const s = mk({ softRepeatTurns: 2 });
  assert.equal(repeatN(s), 2);
  assert.deepEqual(applyRepeat(s, "tokens", 30000), { softRepeatTokens: 30000, softRepeatTurns: 0 });
  assert.deepEqual(applyRepeat(s, "once", 9), { softRepeatTokens: 0, softRepeatTurns: 0 });
  const both = mk({ softRepeatTokens: 5, softRepeatTurns: 2 });
  assert.deepEqual(applyRepeat(both, "both", 1), { softRepeatTokens: 5, softRepeatTurns: 2 });
});

test("hard field reads the ceiling else hardTokens, writes both", () => {
  assert.equal(hardFieldValue(mk(LIVE)), 240000);
  assert.equal(hardFieldValue(mk({ hardTokens: 200000 })), 200000);
  assert.deepEqual(applyHardField(300000), { hardCeilingTokens: 300000, hardTokens: 300000 });
});

test("warns when the hard limit is not above the soft limit", () => {
  const s = mk(LIVE);
  assert.equal(hardWarning(s, 240000), null);
  assert.match(hardWarning(s, 160000) ?? "", /not above the soft limit/);
  assert.match(hardWarning(s, 100000) ?? "", /160,000/);
  assert.equal(hardWarning(s, 0), null);
  // percent fallback counts: 50% of 1M = 500k
  assert.match(hardWarning(mk(), 400000) ?? "", /500,000/);
});

test("ceiling on: no separate hard nudge at the crossing (lock is the hard message)", () => {
  const s = mk(LIVE);
  assert.equal(hardNudgeSuppressed(s), true);
  let st: NudgeState = { level: 1, lastTokens: 170000, turns: 0 };
  assert.notEqual(classifyTokens(240000, s, st), "hard");
  assert.notEqual(classifyTokens(900000, mk({ ...LIVE, compactPct: 100 }), st), "hard");
  assert.equal(classifyTokens(250000, s, FRESH_NUDGE), "soft");
});

test("ceiling off: one hard reminder at hardTokens, as before", () => {
  const s = mk({ ...LIVE, hardCeilingEnabled: false });
  assert.equal(hardNudgeSuppressed(s), false);
  assert.equal(classifyTokens(240000, s, { level: 1, lastTokens: 170000, turns: 0 }), "hard");
  assert.equal(classifyTokens(240000, s, { level: 2, lastTokens: 240000, turns: 0 }), "skip");
});

test("ceiling flag on but ceiling 0: hard nudge still fires (no lock to replace it)", () => {
  const s = mk({ ...LIVE, hardCeilingTokens: 0 });
  assert.equal(hardNudgeSuppressed(s), false);
  assert.equal(classifyTokens(240000, s, { level: 1, lastTokens: 170000, turns: 0 }), "hard");
});

test("percent-only config (no token fields) is untouched by the screen change", () => {
  const s = mk({ windowTokens: 1_000_000, handoffPct: 50, hardHandoffPct: 75, compactPct: 95 });
  assert.equal(classifyTokens(760000, s, { level: 1, lastTokens: 500000, turns: 0 }), "hard");
  assert.equal(effective(s).hardReminder, 750000);
  assert.equal(effective(DEFAULT_SETTINGS).lock, 0);
});

test("effective thresholds of the live config", () => {
  assert.deepEqual(effective(mk(LIVE)), { soft: 160000, hardReminder: 0, lock: 240000, repeatTokens: 0, repeatTurns: 2 });
});

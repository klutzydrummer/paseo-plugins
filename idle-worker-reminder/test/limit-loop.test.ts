import test from "node:test";
import assert from "node:assert/strict";
import {
  PARENT_SEND_GAP_MS, classifyError, clearOnSuccess, decodeStore, deliverOrQueue, encodeStore, failedKey, incidentKey,
  parentAtLimit, queueNotice, seedOnFirstPass, shouldNudge, takePending,
  type ErrorCause, type Pending, type Reported,
} from "../shared/decision.ts";

const LIMIT = "You've hit your 5-hour limit · resets 2:50am (America/Chicago)";
const KILLED = "Claude stopped unexpectedly (exit code 143): the process was terminated";
const OTHER = "Claude Code process exited with code 1";

/** What the turn.after hook does for a failed child turn: returns true when it would nudge. */
function failTurn(r: Reported, id: string, turnId: string, msg: string): boolean {
  const cause: ErrorCause = classifyError(msg);
  if (!shouldNudge(r, id, "failed", turnId, cause)) return false;
  r[id] = failedKey(turnId, cause);
  return true;
}

test("classifyError", () => {
  assert.equal(classifyError(LIMIT), "limit");
  assert.equal(classifyError("[System Error] You’ve reached your Fable 5.2 limit"), "limit");
  assert.equal(classifyError("The usage limit has been reached"), "limit");
  assert.equal(classifyError(KILLED), "killed");
  assert.equal(classifyError(OTHER), "other");
  assert.equal(classifyError(null), "other");
});

test("regression: one notice per limit incident across autonomous re-wakes and a kill", () => {
  const r: Reported = {};
  assert.ok(failTurn(r, "c", "t1", LIMIT));
  for (let i = 2; i <= 43; i++) assert.ok(!failTurn(r, "c", `autonomous-turn-${i}`, LIMIT), `t${i}`);
  assert.ok(!failTurn(r, "c", "t44", KILLED));
  assert.ok(!shouldNudge(r, "c", "error-status", null));
  clearOnSuccess(r, "c");
  assert.ok(failTurn(r, "c", "t45", OTHER));
});

test("other failures on distinct turns still nudge each time; a limit after an other failure nudges", () => {
  const r: Reported = {};
  assert.ok(failTurn(r, "c", "t1", OTHER));
  assert.ok(!failTurn(r, "c", "t1", OTHER));
  assert.ok(failTurn(r, "c", "t2", OTHER));
  assert.ok(failTurn(r, "c", "t3", KILLED)); // killed with no open limit record keeps per-turn behaviour
  assert.ok(failTurn(r, "c", "t4", LIMIT));
  assert.ok(failTurn(r, "c", "t5", OTHER)); // a real error during a limit incident still reports
  assert.equal(r.c, incidentKey("failed", "t5"));
});

test("parentAtLimit", () => {
  assert.ok(parentAtLimit({ status: "error", lastError: LIMIT }));
  assert.ok(parentAtLimit({ status: "error", lastError: { message: LIMIT } }));
  assert.ok(!parentAtLimit({ status: "error", lastError: OTHER }));
  assert.ok(!parentAtLimit({ status: "idle", lastError: LIMIT }));
  assert.ok(!parentAtLimit({ status: "running", lastError: null }));
});

test("deliverOrQueue: limited parent queues; the poll delivers once after it clears", () => {
  const pending: Pending = {};
  let sends = 0;
  assert.equal(deliverOrQueue(pending, "p", "a", { atLimit: true, lastSentAt: undefined, now: 0 }), null);
  assert.equal(deliverOrQueue(pending, "p", "b", { atLimit: true, lastSentAt: undefined, now: 1 }), null);
  assert.equal(pending.p, "a\nb");
  assert.equal(takePending(pending, "p", { atLimit: true, lastSentAt: undefined, now: 2 }), null);
  const t = takePending(pending, "p", { atLimit: false, lastSentAt: undefined, now: 3 });
  if (t !== null) sends++;
  assert.equal(t, "a\nb");
  if (takePending(pending, "p", { atLimit: false, lastSentAt: 3, now: 4 + PARENT_SEND_GAP_MS }) !== null) sends++;
  assert.equal(sends, 1);
  assert.equal(pending.p, undefined);
});

test("backstop: at most one send per parent per gap; extras merge and go out with the next", () => {
  const pending: Pending = {};
  assert.equal(deliverOrQueue(pending, "p", "a", { atLimit: false, lastSentAt: undefined, now: 0 }), "a");
  assert.equal(deliverOrQueue(pending, "p", "b", { atLimit: false, lastSentAt: 0, now: 1000 }), null);
  assert.equal(takePending(pending, "p", { atLimit: false, lastSentAt: 0, now: 2000 }), null);
  assert.equal(deliverOrQueue(pending, "p", "c", { atLimit: false, lastSentAt: 0, now: PARENT_SEND_GAP_MS }), "b\nc");
  assert.equal(pending.p, undefined);
});

test("queueNotice dedupes lines and caps length, newest kept", () => {
  const pending: Pending = {};
  queueNotice(pending, "p", "x");
  queueNotice(pending, "p", "x");
  assert.equal(pending.p, "x");
  for (let i = 0; i < 50; i++) queueNotice(pending, "p", `line ${i} ${"y".repeat(80)}`, 500);
  assert.ok(pending.p!.length <= 500);
  assert.ok(pending.p!.endsWith(`line 49 ${"y".repeat(80)}`));
});

test("pending survives save/load; seedOnFirstPass leaves it alone; delivered once", () => {
  const reported: Reported = { c: failedKey("t1", "limit") };
  const pending: Pending = {};
  deliverOrQueue(pending, "p", "notice", { atLimit: true, lastSentAt: undefined, now: 0 });
  const loaded = decodeStore(encodeStore(reported, pending));
  assert.deepEqual(loaded, { reported, pending: { p: "notice" } });
  seedOnFirstPass(loaded.reported, "p", "error-status", true);
  assert.equal(loaded.pending.p, "notice");
  assert.equal(takePending(loaded.pending, "p", { atLimit: false, lastSentAt: undefined, now: 1 }), "notice");
  assert.equal(takePending(loaded.pending, "p", { atLimit: false, lastSentAt: undefined, now: 2 }), null);
  // older files held a bare reported map
  assert.deepEqual(decodeStore(JSON.stringify({ c: "failed:t1" })), { reported: { c: "failed:t1" }, pending: {} });
  assert.deepEqual(decodeStore("not json"), { reported: {}, pending: {} });
});

test("loop simulation: 40 rounds of child-limit then parent-limit failures send at most one notice", () => {
  for (const parentLimitedFirst of [false, true]) {
    const reported: Reported = {};
    const pending: Pending = {};
    let parentAtLimitNow = parentLimitedFirst;
    let lastSentAt: number | undefined;
    let sends = 0;
    let now = 0;
    for (let round = 1; round <= 40; round++) {
      now += 25_000;
      // child wakes (Monitor event or the parent's finish notice) and fails on its limit
      if (failTurn(reported, "child", `autonomous-${round}`, LIMIT)) {
        const text = deliverOrQueue(pending, "parent", "notice", { atLimit: parentAtLimitNow, lastSentAt, now });
        if (text !== null) { sends++; lastSentAt = now; }
      }
      // the parent's turn (woken by the notice or anything else) fails on its own limit
      parentAtLimitNow = true;
      // the 60 s poll sees the parent still at its limit and delivers nothing
      if (takePending(pending, "parent", { atLimit: parentAtLimitNow, lastSentAt, now }) !== null) sends++;
    }
    assert.ok(sends <= 1, `parentLimitedFirst=${parentLimitedFirst}: ${sends} sends`);
  }
});

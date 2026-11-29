import test from "node:test";
import assert from "node:assert/strict";
import { isWorker, parseDelay, reminderText } from "../shared/decision.ts";

test("worker needs parent + task/readonly label, not mm", () => {
  const a = { parentAgentId: "p" };
  assert.ok(isWorker(a, { "studio.task": "x" }));
  assert.ok(isWorker(a, { "studio.readonly": "1" }));
  assert.ok(!isWorker({ parentAgentId: null }, { "studio.task": "x" }));
  assert.ok(isWorker({ parentAgentId: null }, { "studio.task": "x", "paseo.parent-agent-id": "p" }));
  assert.ok(!isWorker(a, { "studio.task": "x", "studio.role": "mm" }));
  assert.ok(!isWorker(a, {}));
  assert.ok(!isWorker(a, undefined));
});
test("delay + text", () => {
  assert.equal(parseDelay("60000"), 60000);
  assert.equal(parseDelay("5"), null);
  assert.equal(reminderText("abcdef1234", 600000), "worker abcdef12 idle ~10 min: archive if accepted");
});

import { childErrorText, clearOnSuccess, incidentKey, isNormalFinish, parentToAlert, shouldNudge, trimReported } from "../shared/decision.ts";

test("parentToAlert: managers count, background skipped", () => {
  assert.equal(parentToAlert({ parentAgentId: "p" }, { "studio.role": "mm" }), "p");
  assert.equal(parentToAlert({ parentAgentId: null }, { "paseo.parent-agent-id": "q" }), "q");
  assert.equal(parentToAlert({ parentAgentId: "p", background: true }, {}), null);
  assert.equal(parentToAlert({ parentAgentId: null }, {}), null);
});
test("isNormalFinish", () => {
  assert.ok(isNormalFinish({ running: false, last: "completed" }, false));
  assert.ok(isNormalFinish({ running: false, last: "canceled" }, false));
  assert.ok(isNormalFinish({ running: true, last: null }, true));
  assert.ok(isNormalFinish(undefined, false));
  assert.ok(!isNormalFinish({ running: true, last: "completed" }, false));
  assert.ok(!isNormalFinish({ running: false, last: "failed" }, false));
});
test("dedupe: one nudge per incident, new failed turn and success reset", () => {
  const r: Record<string, string> = {};
  assert.ok(shouldNudge(r, "c", "failed", "t1"));
  r.c = incidentKey("failed", "t1");
  assert.ok(!shouldNudge(r, "c", "failed", "t1"));
  assert.ok(shouldNudge(r, "c", "failed", "t2"));
  assert.ok(!shouldNudge(r, "c", "closed", null));
  assert.ok(!shouldNudge(r, "c", "error-status", null));
  clearOnSuccess(r, "c");
  assert.ok(shouldNudge(r, "c", "closed", null));
  assert.equal(Object.keys(trimReported({ a: "1", b: "2", c: "3" }, 2)).join(), "b,c");
});
test("childErrorText", () => {
  const t = childErrorText({ id: "abc-123", title: "W1", kind: "failed", error: "x".repeat(400), cwd: "/w" });
  assert.match(t, /^Child agent abc-123 \(W1\): its turn failed\. Last error: x{300}\. cwd: \/w\. Do not resume/);
  assert.ok(!t.includes("x".repeat(301)));
  assert.match(childErrorText({ id: "i", title: null, kind: "closed" }), /\(untitled\): it closed or its process died/);
});

import { seedOnFirstPass } from "../shared/decision.ts";
test("seedOnFirstPass records without sending on the first pass only", () => {
  const r: Record<string, string> = {};
  assert.ok(seedOnFirstPass(r, "old", "error-status", true));
  assert.ok(!shouldNudge(r, "old", "error-status", null));
  assert.ok(!seedOnFirstPass(r, "new", "error-status", false));
  assert.equal(r.new, undefined);
  r.k = "failed:t1";
  seedOnFirstPass(r, "k", "closed", true);
  assert.equal(r.k, "failed:t1");
});

// Injection tests: drive contribute() with a fake server context and a fake Paseo SDK, exercising the
// real hook path (settings read -> snapshot read -> decision -> throw or allow). Run: npm test.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import contribute from "../index.server.ts";

const REFUSAL =
  "This agent's context is too large to resume directly, and its context refresh could not be prepared, " +
  "so nothing was sent to it. Open it again to retry, or archive it.";
const LIMIT_TEXT = "You've hit your 5-hour limit · resets 3pm";

type Snapshot = { status: string | null; lastUsage: { contextWindowUsedTokens?: number } | null };

function harness(over: {
  read?: () => Promise<unknown>;
  status?: string | null;
  lastUsage?: { contextWindowUsedTokens?: number } | null;
  refreshError?: boolean;
  reason?: string;
  timelineTexts?: string[];
  lastError?: string;
  timelineDelayMs?: number;
  timelineSpy?: { calls: number };
  evidenceTimeoutMs?: number;
  stateFile?: string;
  holdDir?: string;
  agentId?: string;
  provider?: string;
} = {}) {
  const hooks = new Map<string, (payload: any, context: any) => Promise<any>>();
  let removed = false;
  const read = over.read ?? (async () => ({ status: "ready", values: { thresholdTokens: 30_000 } }));
  const server = {
    registerSettings: () => ({ read }),
    addHook: (name: string, fn: any) => (hooks.set(name, fn), () => void (removed = true)),
  };
  const paseo = {
    agents: {
      ref: () => ({
        refresh: over.refreshError
          ? async () => {
              throw new Error("SDK unreachable");
            }
          : async () => undefined,
        status: over.status ?? null,
        lastUsage: over.lastUsage ?? null,
        lastError: over.lastError,
        timeline: {
          refetch: async () => {
            if (over.timelineSpy) over.timelineSpy.calls++;
            if (over.timelineDelayMs) await new Promise((r) => setTimeout(r, over.timelineDelayMs));
            return { entries: (over.timelineTexts ?? []).map((text) => ({ item: { type: "assistant_message", text } })) };
          },
        },
      }),
    },
  };
  const stateFile = over.stateFile ?? path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rg-test-")), "state.json");
  const holdDir = over.holdDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "rg-hold-"));
  const off = contribute(server as never, stateFile, over.evidenceTimeoutMs, holdDir);
  const hook = hooks.get("agent.open.before")!;
  const run = () => hook({ request: { agentId: over.agentId ?? "agent-abc123", reason: over.reason, provider: over.provider } }, { paseo });
  return { run, hook, off: () => off(), assertRemoved: () => assert.equal(removed, true) };
}

test("registers agent.open.before and allows error + 10000 (under default threshold)", async () => {
  const h = harness({ status: "error", lastUsage: { contextWindowUsedTokens: 10_000 } });
  assert.equal(await h.run(), undefined);
});

test("blocks error + 60000 (over default threshold) with the deny message in the thrown error", async () => {
  const h = harness({ status: "error", lastUsage: { contextWindowUsedTokens: 60_000 } });
  await assert.rejects(h.run(), (error: Error) => {
    assert.equal(error.message, REFUSAL);
    return true;
  });
});

test("allows running + 60000", async () => {
  const h = harness({ status: "running", lastUsage: { contextWindowUsedTokens: 60_000 } });
  assert.equal(await h.run(), undefined);
});

test("allows closed + 60000", async () => {
  const h = harness({ status: "closed", lastUsage: { contextWindowUsedTokens: 60_000 } });
  assert.equal(await h.run(), undefined);
});

test("allows idle and initializing + 60000", async () => {
  for (const status of ["idle", "initializing"]) {
    const h = harness({ status, lastUsage: { contextWindowUsedTokens: 60_000 } });
    assert.equal(await h.run(), undefined);
  }
});

test("settings unreadable: default 30000 applied, still blocks error + 60000", async () => {
  const h = harness({
    read: async () => {
      throw new Error("settings store unreachable");
    },
    status: "error",
    lastUsage: { contextWindowUsedTokens: 60_000 },
  });
  await assert.rejects(h.run(), /too large to resume directly/);
});

test("settings unreadable: default 30000 applied, error + 10000 still allowed", async () => {
  const h = harness({
    read: async () => {
      throw new Error("settings store unreachable");
    },
    status: "error",
    lastUsage: { contextWindowUsedTokens: 10_000 },
  });
  assert.equal(await h.run(), undefined);
});

test("non-ready settings state falls back to the default", async () => {
  const h = harness({
    read: async () => ({ status: "invalid", values: { thresholdTokens: 5000 } }),
    status: "error",
    lastUsage: { contextWindowUsedTokens: 60_000 },
  });
  await assert.rejects(h.run(), /too large to resume directly/);
});

test("custom threshold from settings applies (50000: 40000 allowed, 60000 blocked)", async () => {
  const allowed = harness({
    read: async () => ({ status: "ready", values: { thresholdTokens: 50_000 } }),
    status: "error",
    lastUsage: { contextWindowUsedTokens: 40_000 },
  });
  assert.equal(await allowed.run(), undefined);

  const blocked = harness({
    read: async () => ({ status: "ready", values: { thresholdTokens: 50_000 } }),
    status: "error",
    lastUsage: { contextWindowUsedTokens: 60_000 },
  });
  await assert.rejects(blocked.run(), /too large to resume directly/);
});

test("snapshot unreadable: non-refresh/resume reasons still fail open", async () => {
  for (const reason of [undefined, "create", "import"]) assert.equal(await harness({ refreshError: true, reason }).run(), undefined);
});

test("snapshot unreadable on refresh/resume: allowed (no failover evidence), marker or not", async () => {
  for (const reason of ["refresh", "resume"]) {
    assert.equal(await harness({ refreshError: true, reason, holdDir: holdDirWith() }).run(), undefined);
    assert.equal(await harness({ refreshError: true, reason, holdDir: holdDirWith(ARMED) }).run(), undefined);
  }
});

test("cleanup removes the hook", () => {
  const h = harness();
  h.off();
  h.assertRemoved();
});

// Rotation exemption: one allowed refresh of an errored agent with a limit notice, then blocked again.

const rotating = (extra: Parameters<typeof harness>[0] = {}) =>
  harness({ status: "error", lastUsage: { contextWindowUsedTokens: 86_000 }, reason: "refresh", timelineTexts: [LIMIT_TEXT], ...extra });

// Controllable clock for the retry-window tests.
function clock(start = 1_000_000_000_000) {
  let t = start;
  mock.method(Date, "now", () => t);
  return { advance: (ms: number) => void (t += ms), restore: () => mock.restoreAll() };
}
const MIN = 60_000;

test("rotation: allow survives a failed reload: still-errored refresh shortly after is re-allowed, then the cap denies", async () => {
  const c = clock();
  try {
    const h = rotating();
    assert.equal(await h.run(), undefined); // allowed, but the reload never lands (status stays "error")
    c.advance(4 * MIN);
    assert.equal(await h.run(), undefined); // retry 1
    c.advance(MIN);
    assert.equal(await h.run(), undefined); // retry 2
    c.advance(MIN);
    await assert.rejects(h.run(), /too large to resume directly/); // cap reached: a stuck agent cannot loop
  } finally {
    c.restore();
  }
});

test("rotation: allow is consumed once the open succeeded (error again after the retry window is blocked)", async () => {
  const c = clock();
  try {
    const h = rotating();
    assert.equal(await h.run(), undefined);
    c.advance(11 * MIN); // the open landed and the agent ran; it hit the limit again later
    await assert.rejects(h.run(), /too large to resume directly/);
    c.advance(30 * MIN); // 30-min per-agent limit for successful refreshes unchanged
    assert.equal(await h.run(), undefined);
  } finally {
    c.restore();
  }
});

test("rotation: a retry needs limit evidence, non-limit errors stay blocked", async () => {
  const c = clock();
  try {
    const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rg-test-")), "state.json");
    assert.equal(await rotating({ stateFile }).run(), undefined);
    c.advance(MIN);
    const bad = rotating({ stateFile, timelineTexts: ["TypeError: boom"], lastError: "ECONNRESET" });
    await assert.rejects(bad.run(), /too large to resume directly/);
  } finally {
    c.restore();
  }
});

test("rotation: allowedAt persists in the state file across plugin restarts (after the retry window)", async () => {
  const c = clock();
  try {
    const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rg-test-")), "state.json");
    assert.equal(await rotating({ stateFile }).run(), undefined);
    c.advance(11 * MIN);
    await assert.rejects(rotating({ stateFile }).run(), /too large to resume directly/);
  } finally {
    c.restore();
  }
});

test("rotation: allowed again once the window has passed (0 minutes)", async () => {
  const h = rotating({ read: async () => ({ status: "ready", values: { thresholdTokens: 30_000, rotationExemptMinutes: 0 } }) });
  assert.equal(await h.run(), undefined);
  assert.equal(await h.run(), undefined);
});

test("rotation: error + resume with limit notice denied", async () => {
  await assert.rejects(rotating({ reason: "resume" }).run(), /too large to resume directly/);
});

test("rotation: error + refresh without limit evidence denied", async () => {
  await assert.rejects(rotating({ timelineTexts: ["ordinary crash"] }).run(), /too large to resume directly/);
});

test("rotation: a healthy (non-error) refresh above the threshold is allowed without a hold", async () => {
  assert.equal(await rotating({ status: "idle", holdDir: holdDirWith() }).run(), undefined);
  assert.equal(await rotating({ status: "idle", holdDir: holdDirWith(ARMED) }).run(), undefined);
});

test("rotation: lastError limit notice allows without reading the timeline", async () => {
  const spy = { calls: 0 };
  const h = rotating({ timelineTexts: [], lastError: LIMIT_TEXT, timelineSpy: spy });
  assert.equal(await h.run(), undefined);
  assert.equal(spy.calls, 0);
});

test("rotation: slow timeline returns within budget and blocks", async () => {
  const h = rotating({ timelineDelayMs: 2_000, evidenceTimeoutMs: 50 });
  const started = Date.now();
  await assert.rejects(h.run(), /too large to resume directly/);
  assert.ok(Date.now() - started < 1_000);
});

test("rotation: fast timeline evidence still allows when lastError is absent", async () => {
  assert.equal(await rotating({ timelineDelayMs: 5, evidenceTimeoutMs: 500 }).run(), undefined);
});

test("rotation: non-limit lastError falls through and still blocks", async () => {
  await assert.rejects(rotating({ timelineTexts: [], lastError: "ordinary crash" }).run(), /too large to resume directly/);
});

// Clear-first hold: an armed context-compact marker for this agent allows the open. Markers live in a temp dir.

function holdDirWith(content?: string, id = "agent-abc123"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rg-hold-"));
  if (content !== undefined) fs.writeFileSync(path.join(dir, `${id}.json`), content);
  return dir;
}
const ARMED = JSON.stringify({ state: "armed", nonce: "abc123" });
const errored = (reason: string | undefined, holdDir: string, extra: Parameters<typeof harness>[0] = {}) =>
  harness({ status: "error", lastUsage: { contextWindowUsedTokens: 60_000 }, reason, holdDir, ...extra });

test("hold: errored >30k refresh with an armed marker is allowed", async () => {
  assert.equal(await errored("refresh", holdDirWith(ARMED)).run(), undefined);
});

test("hold: errored >30k resume with an armed marker is allowed", async () => {
  assert.equal(await errored("resume", holdDirWith(ARMED)).run(), undefined);
});

test("hold: no marker -> the plain refusal", async () => {
  for (const reason of ["refresh", "resume"]) {
    await assert.rejects(errored(reason, holdDirWith()).run(), (e: Error) => e.message === REFUSAL);
  }
});

test("hold: a failed-state marker is refused", async () => {
  const failed = JSON.stringify({ state: "failed", nonce: "abc123" });
  await assert.rejects(errored("refresh", holdDirWith(failed)).run(), (e: Error) => e.message === REFUSAL);
});

test("hold: a corrupt, empty-nonce or oversized marker is refused", async () => {
  for (const bad of ["{not json", JSON.stringify({ state: "armed", nonce: "" }), `{"state":"armed","nonce":"${"x".repeat(5000)}"}`]) {
    await assert.rejects(errored("refresh", holdDirWith(bad)).run(), (e: Error) => e.message === REFUSAL);
  }
});

test("hold: another agent's armed marker does not allow this agent", async () => {
  await assert.rejects(errored("refresh", holdDirWith(ARMED, "other-agent")).run(), (e: Error) => e.message === REFUSAL);
});

test("hold: below the threshold is unchanged (allowed, marker irrelevant)", async () => {
  const h = harness({ status: "error", lastUsage: { contextWindowUsedTokens: 10_000 }, reason: "refresh", holdDir: holdDirWith() });
  assert.equal(await h.run(), undefined);
});

test("hold: limit evidence still allows a refresh when there is no marker", async () => {
  assert.equal(await rotating({ holdDir: holdDirWith() }).run(), undefined);
});

test("hold: create and import stay refused even with an armed marker", async () => {
  for (const reason of ["create", "import"]) {
    await assert.rejects(errored(reason, holdDirWith(ARMED)).run(), (e: Error) => e.message === REFUSAL);
  }
});

// Failover-only clear-first: a healthy agent's resume (daemon restart) or routine refresh (plugin reload, model switch)
// is allowed whatever its size; only an errored refresh above the threshold needs THIS agent's armed marker.
test("failover-only: idle/running/unknown above the threshold: allowed with or without a marker (resume and refresh)", async () => {
  for (const status of ["idle", "running", "closed", "initializing", null]) {
    for (const reason of ["refresh", "resume"]) {
      const h = (dir: string) => harness({ status, lastUsage: { contextWindowUsedTokens: 410_000 }, reason, holdDir: dir });
      assert.equal(await h(holdDirWith()).run(), undefined);
      assert.equal(await h(holdDirWith(ARMED)).run(), undefined);
      assert.equal(await h(holdDirWith(ARMED, "other-agent")).run(), undefined);
    }
  }
});

test("failover-only: unreadable usage on a healthy agent is allowed; on an errored refresh it needs the marker", async () => {
  for (const lastUsage of [null, {}, { contextWindowUsedTokens: Number.NaN }]) {
    assert.equal(await harness({ status: "idle", lastUsage, reason: "refresh", holdDir: holdDirWith() }).run(), undefined);
    assert.equal(await harness({ status: "idle", lastUsage, reason: "resume", holdDir: holdDirWith() }).run(), undefined);
    const errored = (dir: string) => harness({ status: "error", lastUsage, reason: "refresh", timelineTexts: ["ordinary crash"], holdDir: dir });
    await assert.rejects(errored(holdDirWith()).run(), (e: Error) => e.message === REFUSAL);
    assert.equal(await errored(holdDirWith(ARMED)).run(), undefined);
  }
});

test("always-clear: below the threshold and other reasons are unchanged", async () => {
  for (const status of ["idle", "running", "error"]) {
    assert.equal(await harness({ status, lastUsage: { contextWindowUsedTokens: 10_000 }, reason: "resume", holdDir: holdDirWith() }).run(), undefined);
  }
  for (const reason of ["create", "import", undefined]) {
    assert.equal(await harness({ status: "idle", lastUsage: { contextWindowUsedTokens: 90_000 }, reason, holdDir: holdDirWith() }).run(), undefined);
  }
});

test("failover-only: the limit-evidence allow stays a fallback for errored refreshes; healthy refreshes just pass", async () => {
  assert.equal(await rotating({ holdDir: holdDirWith() }).run(), undefined);
  assert.equal(await rotating({ status: "idle", holdDir: holdDirWith() }).run(), undefined);
  await assert.rejects(rotating({ timelineTexts: ["ordinary crash"], holdDir: holdDirWith() }).run(), (e: Error) => e.message === REFUSAL);
});

test("non-claude provider (antigravity) is never blocked or refused, even errored and over threshold", async () => {
  for (const reason of ["resume", "refresh", "create"]) {
    for (const status of ["error", "idle", "running"]) {
      const h = harness({ provider: "antigravity", reason, status, lastUsage: { contextWindowUsedTokens: 60_000 } });
      assert.equal(await h.run(), undefined);
    }
  }
  const unreadable = harness({ provider: "antigravity", reason: "resume", refreshError: true });
  assert.equal(await unreadable.run(), undefined);
});

test("claude provider still blocks error + 60000", async () => {
  const h = harness({ provider: "claude", reason: "resume", status: "error", lastUsage: { contextWindowUsedTokens: 60_000 } });
  await assert.rejects(h.run(), (e: Error) => e.message === REFUSAL);
});

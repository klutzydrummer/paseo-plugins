import { test } from "node:test";
import assert from "node:assert/strict";
import { buildDelta, buildSeed, createRotation, ENVELOPE_NOTE, makeConfirmClear, mergeHeld, timelineUnansweredUserMessages, timelineUserMessages, type RotationFs } from "../shared/rotation.ts";
import { isArmedMarker, paseoTagSender, shouldClearFirst, stripPaseoTag, type HeldMessage } from "../shared/hold.ts";
import { createTurnStore, recoverySinceMs } from "../shared/turnrecord.ts";
import { requiresClearFirst } from "../../resume-guard/shared/decision.ts";

const ID = "aaaaaaaa-1111-2222-3333-444444444444";
const H = "/s/hold";
const NONCE = "n".repeat(32);
const claude = { provider: "claude", enabled: true };
const row = (type: string, content: unknown, extra: object = {}) => JSON.stringify({ type, message: { content }, ...extra });
const stamped = (ms: number) => row("user", "<command-name>/clear</command-name>\n<command-message>clear</command-message>", { timestamp: new Date(ms).toISOString() });
const USER_TAG = '<paseo-message kind="user-message" message-id="m1" length="5"/>';
const AGENT_TAG = '<paseo-message kind="agent-message" message-id="m2" source-agent-id="bbbbbbbb-9999" source-agent-title="MM" length="11"/>';

function memFs(): RotationFs & { files: Map<string, { data: string; mode?: number; mtime: number }>; t: { now: number } } {
  const files = new Map<string, { data: string; mode?: number; mtime: number }>();
  const t = { now: 1_000_000 };
  return {
    files, t,
    mkdirSync: () => undefined,
    writeFileSync: (f, data, o) => void files.set(f, { data, mode: o.mode, mtime: t.now }),
    renameSync: (a, b) => { files.set(b, files.get(a)!); files.delete(a); },
    readFileSync: (f) => { const x = files.get(f); if (!x) throw new Error("ENOENT"); return x.data; },
    readdirSync: (d) => { const out = [...files.keys()].filter((k) => k.startsWith(`${d}/`)).map((k) => k.slice(d.length + 1)); if (!out.length) throw new Error("ENOENT"); return out; },
    unlinkSync: (f) => { if (!files.delete(f)) throw new Error("ENOENT"); },
    statSync: (f) => ({ mtimeMs: files.get(f)!.mtime }),
  };
}

function world(opts: {
  timeline?: (id: string, sinceMs: number) => Promise<HeldMessage[]>;
  onSend?: (text: string, w: { sent: string[] }) => void;
  timelineTimeoutMs?: number;
  failedAt?: number;
} = {}) {
  const fs = memFs();
  const log: string[] = [];
  const w = { transcript: "", sent: [] as string[], timelineSince: [] as number[] };
  const status = async () => "idle";
  const sleep = async (ms: number) => { fs.t.now += ms; };
  const confirmClear = makeConfirmClear({ readTail: async () => w.transcript, getStatus: status, sleep, now: () => fs.t.now });
  const rot = createRotation({
    sendClear: async () => { log.push("clear"); w.transcript += `${stamped(fs.t.now + 50)}\n`; },
    confirmClear: (id, at) => confirmClear(id, at),
    sendText: async (_id, t) => { w.sent.push(t); opts.onSend?.(t, w); },
    getStatus: status,
    readTranscript: async () => w.transcript,
    readHeldFromTimeline: opts.timeline && (async (id, since) => (w.timelineSince.push(since), opts.timeline!(id, since))),
    lastFailedTurnAt: opts.failedAt === undefined ? undefined : () => opts.failedAt,
    sleep,
  }, { dir: "/s", holdDir: H, fs, now: () => fs.t.now, makeNonce: () => NONCE, error: (m) => void log.push(`error:${m}`), timelineTimeoutMs: opts.timelineTimeoutMs });
  const stash = (...e: { sender: string; text: string }[]) =>
    fs.files.set(`${H}/${ID}.stash`, { data: e.map((x) => JSON.stringify({ at: 1, ...x })).join("\n") + "\n", mtime: fs.t.now });
  return { rot, fs, log, w, stash };
}

// ---- stripPaseoTag
test("stripPaseoTag: self-closing and paired tags, trims, tag-only becomes empty, plain text unchanged", () => {
  assert.equal(stripPaseoTag(`say DELTA-1\n\n${AGENT_TAG}`), "say DELTA-1");
  assert.equal(stripPaseoTag(`hi <paseo-message kind="x">inner\nline</paseo-message> there`), "hi  there");
  assert.equal(stripPaseoTag(`  ${USER_TAG}  `), "");
  assert.equal(stripPaseoTag("plain text"), "plain text");
  assert.equal(stripPaseoTag(`a ${USER_TAG} b ${AGENT_TAG}`), "a  b");
  assert.equal(stripPaseoTag("<paseo-messages>not a tag"), "<paseo-messages>not a tag");
});

test("paseoTagSender: source-agent-id from the tag, undefined for a user prompt", () => {
  assert.equal(paseoTagSender(`x\n\n${AGENT_TAG}`), "bbbbbbbb-9999");
  assert.equal(paseoTagSender(`x\n\n${USER_TAG}`), undefined);
  assert.equal(paseoTagSender("x"), undefined);
});

// ---- buildDelta
test("buildDelta strips the envelope from user rows, drops a tag-only row, leaves assistant rows untouched", () => {
  const jsonl = [
    stamped(1),
    row("user", [{ type: "text", text: `say DELTA-1\n\n${AGENT_TAG}` }]),
    row("user", [{ type: "text", text: USER_TAG }]),
    row("assistant", [{ type: "text", text: `quoted ${USER_TAG}` }]),
  ].join("\n");
  const d = buildDelta(jsonl);
  assert.equal(d.text, `[user] say DELTA-1\n[assistant] quoted ${USER_TAG}`);
  assert.equal(d.rows, 2);
});

// ---- seed head
test("seed head carries the envelope note", () => {
  const s = buildSeed({ handoff: null, delta: { text: "", rows: 0, markerFound: true }, deltaFile: "/d.md", nonce: NONCE });
  assert.ok(s.text.includes(ENVELOPE_NOTE));
  assert.ok(ENVELOPE_NOTE.startsWith("A trailing <paseo-message .../> tag is only Paseo's metadata for this whole message: it has no text of its own and is not a separate or empty message."));
  assert.ok(s.text.indexOf(ENVELOPE_NOTE) < s.text.indexOf("Transcript delta"));
});

// ---- timeline mapping
test("timelineUserMessages: user_message entries at/after sinceMs only, sender from the tag", () => {
  const entries = [
    { item: { type: "user_message", text: "old" }, timestamp: new Date(500).toISOString() },
    { item: { type: "assistant_message", text: "a" }, timestamp: new Date(2000).toISOString() },
    { item: { type: "user_message", text: `new\n\n${AGENT_TAG}` }, timestamp: new Date(2000).toISOString() },
    { item: { type: "user_message", text: "no stamp" } },
  ];
  assert.deepEqual(timelineUserMessages(entries, 1000), [{ at: 2000, sender: "bbbbbbbb-9999", text: `new\n\n${AGENT_TAG}` }]);
});

test("mergeHeld: stash first, de-dup by stripped text, skips /clear, nonce rows and tag-only rows", () => {
  const out = mergeHeld(
    [{ at: 1, sender: "user", text: "A" }],
    [
      { at: 2, sender: "user", text: `A\n\n${USER_TAG}` },
      { at: 3, sender: "user", text: "/clear" },
      { at: 4, sender: "user", text: `[context-compact seed ${NONCE}]\nseed` },
      { at: 5, sender: "user", text: USER_TAG },
      { at: 6, sender: "user", text: `B\n\n${AGENT_TAG}` },
    ],
    NONCE,
  );
  assert.deepEqual(out, [{ at: 1, sender: "user", text: "A", source: "stash" }, { at: 6, sender: "bbbbbbbb-9999", text: "B", source: "timeline" }]);
});

// ---- deliver(): timeline recovery
test("timeline recovery: an unseen prompt reaches the seed; a stashed one is not duplicated; /clear and the nonce are excluded", async () => {
  const x = world({
    timeline: async () => [
      { at: 0, sender: "user", text: `Continue: reply HELD-MSG-OK\n\n${USER_TAG}` },
      { at: 0, sender: "user", text: `stashed one\n\n${AGENT_TAG}` },
      { at: 0, sender: "user", text: "/clear" },
      { at: 0, sender: "user", text: `[context-compact seed ${NONCE}]\nold seed` },
    ],
  });
  const m = x.rot.arm(ID)!;
  x.stash({ sender: "bbbbbbbb-9999", text: "stashed one" });
  assert.equal(await x.rot.onReloaded(ID, claude), "seeded");
  assert.deepEqual(x.w.timelineSince, [m.epoch * 1000 - 10 * 60 * 1000], "no failed turn on record: 10 min lookback");
  assert.equal(x.w.sent.length, 1);
  const seed = x.w.sent[0];
  assert.ok(seed.includes("Messages received while the context was refreshed:\n[from bbbbbbbb-9999] stashed one\n[from user] Continue: reply HELD-MSG-OK"));
  assert.equal(seed.split("stashed one").length - 1, 1, "no duplicate");
  assert.ok(!seed.includes("old seed") && !seed.includes("[from user] /clear"));
  assert.equal(x.fs.files.has(`${H}/${ID}.json`), false);
  assert.equal(x.fs.files.has(`${H}/${ID}.stash`), false);
});

test("timeline read error: falls back to the stash and logs it", async () => {
  const x = world({ timeline: async () => { throw new Error("daemon gone"); } });
  x.rot.arm(ID);
  x.stash({ sender: "user", text: "from stash" });
  assert.equal(await x.rot.onReloaded(ID, claude), "seeded");
  assert.ok(x.w.sent[0].includes("[from user] from stash"));
  assert.ok(x.log.some((l) => l.startsWith("error:") && l.includes("daemon gone") && l.includes("stash only")));
});

test("timeline read timeout: bounded, falls back to the stash", async () => {
  const x = world({ timeline: () => new Promise<never>(() => {}), timelineTimeoutMs: 20 });
  x.rot.arm(ID);
  x.stash({ sender: "user", text: "from stash" });
  assert.equal(await x.rot.onReloaded(ID, claude), "seeded");
  assert.ok(x.w.sent[0].includes("[from user] from stash"));
  assert.ok(x.log.some((l) => l.includes("timed out after 20 ms")));
});

// ---- deliver(): post-seed window
test("post-seed window: a late stash entry goes out in ONE follow-up after the marker is removed; then the stash is gone", async () => {
  const markerAtFollowUp: boolean[] = [];
  const x = world({
    onSend: (t) => {
      if (t.includes(NONCE)) {
        // The hook stashes two prompts after the seed was built (the marker still existed for them).
        x.stash({ sender: "user", text: "early" }, { sender: "user", text: "late 1" }, { sender: "cccccccc-1", text: "late 2" });
      } else markerAtFollowUp.push(x.fs.files.has(`${H}/${ID}.json`));
    },
  });
  x.rot.arm(ID);
  x.stash({ sender: "user", text: "early" });
  assert.equal(await x.rot.onReloaded(ID, claude), "seeded");
  assert.equal(x.w.sent.length, 2);
  assert.ok(x.w.sent[0].includes("[from user] early") && !x.w.sent[0].includes("late"));
  assert.equal(x.w.sent[1], "Messages received while the context was refreshed:\n[from user] late 1\n[from cccccccc-1] late 2");
  assert.deepEqual(markerAtFollowUp, [false], "marker removed before the follow-up");
  assert.equal(x.fs.files.has(`${H}/${ID}.stash`), false);
});

test("post-seed window: nothing late means no follow-up", async () => {
  const x = world();
  x.rot.arm(ID);
  x.stash({ sender: "user", text: "only" });
  assert.equal(await x.rot.onReloaded(ID, claude), "seeded");
  assert.equal(x.w.sent.length, 1);
});

// ---- settle gate
test("settle gate: /clear is held while transcript rows grow, sent once they are unchanged for 1.5 s (fake clock)", async () => {
  const fs = memFs();
  const sent: string[] = [];
  let transcript = row("user", "a");
  let clearAt = -1;
  let lastGrowAt = -1;
  const start = fs.t.now;
  const rot = createRotation({
    sendClear: async () => { clearAt = fs.t.now; transcript += `\n${stamped(fs.t.now + 50)}`; },
    confirmClear: async () => true,
    sendText: async (_i, t) => void sent.push(t),
    getStatus: async () => "idle",
    // A row lands every 400 ms for the first 3 s (a prompt still being delivered), then nothing.
    readTranscript: async () => {
      if (fs.t.now - start < 3000 && clearAt < 0) {
        transcript += `\n${row("user", `r${fs.t.now}`)}`;
        lastGrowAt = fs.t.now;
      }
      return transcript;
    },
    sleep: async (ms) => { fs.t.now += ms; },
  }, { dir: "/s", fs, now: () => fs.t.now });
  assert.equal(await rot.onReloaded(ID, claude), "seeded");
  assert.ok(lastGrowAt - start >= 2500, "rows were still growing late in the window");
  assert.ok(clearAt - lastGrowAt >= 1500, `clear sent ${clearAt - lastGrowAt} ms after the last new row`);
  assert.equal(sent.length, 1);
});

test("settle gate: rows that never stop growing hit the bounded idle timeout and /clear is not sent", async () => {
  const fs = memFs();
  let n = 0;
  let cleared = false;
  const errors: string[] = [];
  const rot = createRotation({
    sendClear: async () => { cleared = true; },
    confirmClear: async () => true,
    sendText: async () => {},
    getStatus: async () => "idle",
    readTranscript: async () => Array.from({ length: ++n }, (_, i) => row("user", `r${i}`)).join("\n"),
    sleep: async (ms) => { fs.t.now += ms; },
  }, { dir: "/s", fs, now: () => fs.t.now, preClearIdleTimeoutMs: 10_000, error: (m) => void errors.push(m) });
  assert.equal(await rot.onReloaded(ID, claude), "failed:not-idle");
  assert.equal(cleared, false);
  assert.ok(errors.some((e) => e.includes("/clear was not sent")));
});

// ---- always-clear: recovery window and the run-2 replay
const iso = (ms: number) => new Date(ms).toISOString();
const um = (text: string, ms: number) => ({ item: { type: "user_message", text }, timestamp: iso(ms) });
const am = (text: string, ms: number) => ({ item: { type: "assistant_message", text }, timestamp: iso(ms) });

test("timelineUnansweredUserMessages: drops messages an assistant item follows, honours sinceMs", () => {
  const entries = [um("early", 100), um("answered", 2000), am("ok", 2500), um("unanswered A", 3000), um("unanswered B", 3100)];
  assert.deepEqual(timelineUnansweredUserMessages(entries, 1000).map((m) => m.text), ["unanswered A", "unanswered B"]);
  assert.deepEqual(timelineUnansweredUserMessages(entries, 3050).map((m) => m.text), ["unanswered B"]);
  assert.deepEqual(timelineUnansweredUserMessages([um("a", 5), am("r", 6)], 0), []);
});

test("recoverySinceMs: failed time when newer than arm-30min, else arm-10min", () => {
  const arm = 10_000_000;
  assert.equal(recoverySinceMs(arm - 29 * 60_000, arm), arm - 29 * 60_000);
  assert.equal(recoverySinceMs(arm - 31 * 60_000, arm), arm - 10 * 60_000, "too old: lookback");
  assert.equal(recoverySinceMs(undefined, arm), arm - 10 * 60_000);
  assert.equal(recoverySinceMs(Number.NaN, arm), arm - 10 * 60_000);
});

test("recovery window: the read starts at the failed turn's time when recorded, else the 10 min lookback", async () => {
  const x = world({ timeline: async () => [], failedAt: 700_000 });
  x.rot.arm(ID);
  assert.equal(await x.rot.onReloaded(ID, claude), "seeded");
  assert.deepEqual(x.w.timelineSince, [700_000]);
  const y = world({ timeline: async () => [] });
  const m2 = y.rot.arm(ID)!;
  assert.equal(await y.rot.onReloaded(ID, claude), "seeded");
  assert.deepEqual(y.w.timelineSince, [m2.epoch * 1000 - 10 * 60_000]);
});

test("run-2 replay: failed turn at T, instant completed turn, idle 41k refresh; hold arms, guard allows, seed carries Continue", async () => {
  const T = 1_000_000 - 40_000; // the failed turn; the hold arms ~40 s later (fake clock)
  const store = createTurnStore(memFs(), "/s/turns");
  store.record(ID, "failed", T);
  store.record(ID, "completed", T + 29_500, T + 29_500); // the instant phantom turn must not hide the failure
  assert.equal(store.read(ID)!.failedAt, T);
  // 1. decision: idle status (the status race), 41k, refresh -> clear first only because the failed turn is recent evidence
  const open = { rotationSeed: true, provider: "claude", purpose: "interactive", reason: "refresh", status: "idle", contextTokens: 41_000, thresholdTokens: 30_000 };
  assert.equal(shouldClearFirst(open), false, "no failover evidence: a big idle refresh alone never clears");
  assert.equal(shouldClearFirst({ ...open, recentFailedTurn: true }), true, "failed turn within FAILOVER_TURN_MAX_AGE_MS + 41k above the threshold");
  assert.equal(shouldClearFirst({ ...open, recentFailedTurn: true, contextTokens: 10_000 }), false, "recent failed turn but small context: no clear");
  // 2. the timeline: Continue arrived 25 ms before the arm, nothing answered it
  const entries = [
    um("earlier work", T - 60_000), am("done", T - 50_000),
    { item: { type: "system_error", text: "Claude stopped unexpectedly (exit code 143)" }, timestamp: iso(T) },
    um(`Continue: reply HELD-MSG-OK\n\n${USER_TAG}`, T + 29_500),
  ];
  const x = world({ timeline: async (_id, since) => timelineUnansweredUserMessages(entries, since), failedAt: store.read(ID)!.failedAt });
  const marker = x.rot.arm(ID)!;
  // 3. resume-guard (mirror): it now blocks only an errored status; this idle snapshot is never refused, and the armed marker is valid anyway
  const snap = { status: "idle", lastUsage: { contextWindowUsedTokens: 41_000 } };
  assert.equal(requiresClearFirst("refresh", snap, 30_000), false);
  assert.equal(requiresClearFirst("refresh", { ...snap, status: "error" }, 30_000), true);
  assert.equal(isArmedMarker(marker), true);
  assert.equal(await x.rot.onReloaded(ID, claude), "seeded");
  assert.deepEqual(x.w.timelineSince, [T], "window starts at the failed turn");
  const seed = x.w.sent[0];
  assert.ok(seed.includes("[from user] Continue: reply HELD-MSG-OK"), seed);
  assert.ok(!seed.includes("earlier work"));
});

test("run-1 order (message sent after the reload) still works: stash and no-timeline path", async () => {
  const x = world({ timeline: async () => [] });
  x.rot.arm(ID);
  x.stash({ sender: "user", text: "Continue: reply HELD-MSG-OK" });
  assert.equal(await x.rot.onReloaded(ID, claude), "seeded");
  assert.ok(x.w.sent[0].includes("[from user] Continue: reply HELD-MSG-OK"));
});

test("recovery window: a message answered by an assistant item is not re-delivered", async () => {
  const arm = 1_000_000;
  const entries = [um("answered question", arm - 5 * 60_000), am("the answer", arm - 4 * 60_000), um("pending one", arm - 1000)];
  const x = world({ timeline: async (_id, since) => timelineUnansweredUserMessages(entries, since) });
  x.rot.arm(ID);
  assert.equal(await x.rot.onReloaded(ID, claude), "seeded");
  assert.ok(x.w.sent[0].includes("pending one"));
  assert.ok(!x.w.sent[0].includes("answered question"));
});

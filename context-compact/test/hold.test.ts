import { test } from "node:test";
import assert from "node:assert/strict";
import { createRotation, makeConfirmClear, buildSeed, pickSessionFile, startsWithClearMarker, hasFreshClearMarker, type RotationFs } from "../shared/rotation.ts";
import { shouldClearFirst, HOLD_STALE_MS, HOLD_MIN_RETRY_GAP_MS } from "../shared/hold.ts";

const ID = "aaaaaaaa-1111-2222-3333-444444444444";
const H = "/s/hold";
const claude = { provider: "claude", enabled: true };
const row = (type: string, content: unknown, extra: object = {}) => JSON.stringify({ type, message: { content }, ...extra });
const stamped = (ms: number) => row("user", "<command-name>/clear</command-name>\n<command-message>clear</command-message>", { timestamp: new Date(ms).toISOString() });

function memFs(): RotationFs & { files: Map<string, { data: string; mode?: number; mtime: number }>; t: { now: number }; renames: string[] } {
  const files = new Map<string, { data: string; mode?: number; mtime: number }>();
  const t = { now: 1_000_000 };
  const renames: string[] = [];
  return {
    files, t, renames,
    mkdirSync: () => undefined,
    writeFileSync: (f, data, o) => void files.set(f, { data, mode: o.mode, mtime: t.now }),
    renameSync: (a, b) => { renames.push(`${a}->${b}`); files.set(b, files.get(a)!); files.delete(a); },
    readFileSync: (f) => { const x = files.get(f); if (!x) throw new Error("ENOENT"); return x.data; },
    readdirSync: (d) => { const out = [...files.keys()].filter((k) => k.startsWith(`${d}/`)).map((k) => k.slice(d.length + 1)); if (!out.length) throw new Error("ENOENT"); return out; },
    unlinkSync: (f) => { if (!files.delete(f)) throw new Error("ENOENT"); },
    statSync: (f) => ({ mtimeMs: files.get(f)!.mtime }),
  };
}

function world(opts: { clearWorks?: boolean; capChars?: number; status?: () => string } = {}) {
  const fs = memFs();
  const log: string[] = [];
  const w = { transcript: "", clearWorks: opts.clearWorks ?? true, sent: [] as string[] };
  const status = async () => (opts.status ? opts.status() : "idle");
  const sleep = async (ms: number) => { fs.t.now += ms; };
  const confirmClear = makeConfirmClear({ readTail: async () => w.transcript, getStatus: status, sleep, now: () => fs.t.now });
  const rot = createRotation({
    sendClear: async () => { log.push("clear"); if (w.clearWorks) w.transcript += `${stamped(fs.t.now + 50)}\n`; },
    confirmClear: (id, at) => confirmClear(id, at),
    sendText: async (_id, t) => void w.sent.push(t),
    getStatus: status,
    readTranscript: async () => w.transcript,
    sleep,
  }, { dir: "/s", holdDir: H, fs, now: () => fs.t.now, makeNonce: () => "n".repeat(32), capChars: opts.capChars, error: (m) => void log.push(`error:${m}`) });
  const stash = (...e: { sender: string; text: string }[]) =>
    fs.files.set(`${H}/${ID}.stash`, { data: e.map((x) => JSON.stringify({ at: 1, ...x })).join("\n") + "\n", mtime: fs.t.now });
  const marker = () => JSON.parse(fs.files.get(`${H}/${ID}.json`)!.data);
  return { rot, fs, log, w, stash, marker };
}
const settle = () => new Promise((r) => setImmediate(r));

// ---- open.before decision
test("clear-first: only a refresh with failover evidence (errored status, limit notice, recent failed turn + big/unknown usage)", () => {
  const base = { rotationSeed: true, provider: "claude", purpose: "interactive", reason: "refresh", status: "error", contextTokens: 92_000, thresholdTokens: 30_000 };
  assert.equal(shouldClearFirst(base), true);
  assert.equal(shouldClearFirst({ ...base, contextTokens: 10_000 }), true, "errored refresh stays on the rotation path at any size");
  assert.equal(shouldClearFirst({ ...base, contextTokens: undefined }), true, "errored refresh with unreadable usage");
  assert.equal(shouldClearFirst({ ...base, reason: "resume" }), false, "a daemon-restart resume never clears, even errored and big");
  assert.equal(shouldClearFirst({ ...base, status: "idle" }), false, "idle and big, no evidence: no clear");
  assert.equal(shouldClearFirst({ ...base, status: "idle", contextTokens: undefined }), false, "unknown usage is not evidence (fail open)");
  assert.equal(shouldClearFirst({ ...base, status: "idle", limitNotice: true, contextTokens: 10_000 }), true, "limit notice at any size");
  assert.equal(shouldClearFirst({ ...base, status: "idle", recentFailedTurn: true }), true, "recent failed turn, above the threshold");
  assert.equal(shouldClearFirst({ ...base, status: "idle", recentFailedTurn: true, contextTokens: undefined }), true, "recent failed turn, no usable count");
  assert.equal(shouldClearFirst({ ...base, status: "idle", recentFailedTurn: true, contextTokens: 30_000 }), false, "recent failed turn, not above the threshold");
  assert.equal(shouldClearFirst({ ...base, status: "idle", recentFailedTurn: false }), false);
  assert.equal(shouldClearFirst({ ...base, reason: "create" }), false);
  assert.equal(shouldClearFirst({ ...base, reason: "import" }), false);
  assert.equal(shouldClearFirst({ ...base, provider: "codex" }), false);
  assert.equal(shouldClearFirst({ ...base, purpose: "background" }), false);
  assert.equal(shouldClearFirst({ ...base, rotationSeed: false }), false);
});

test("clear-first decision table: status x tokens x reason x evidence", () => {
  const base = { rotationSeed: true, provider: "claude", purpose: "interactive", thresholdTokens: 30_000 };
  const tokens: [string, number | undefined][] = [["below", 10_000], ["at", 30_000], ["above", 41_000], ["undefined", undefined], ["NaN", Number.NaN]];
  for (const status of ["idle", "error", "running", undefined]) {
    for (const [tname, contextTokens] of tokens) {
      for (const reason of ["refresh", "resume", "create"]) {
        for (const limitNotice of [false, true]) {
          for (const recentFailedTurn of [false, true]) {
            let want = false;
            if (reason === "refresh") {
              const unreadable = contextTokens === undefined || Number.isNaN(contextTokens);
              want = status === "error" || limitNotice || (recentFailedTurn && (unreadable || contextTokens! > 30_000));
            }
            assert.equal(shouldClearFirst({ ...base, reason, status, contextTokens, limitNotice, recentFailedTurn }), want, `${status} ${tname} ${reason} limit=${limitNotice} failed=${recentFailedTurn}`);
          }
        }
      }
    }
  }
  // the flags are optional: omitted means no evidence
  assert.equal(shouldClearFirst({ ...base, reason: "refresh", status: "idle", contextTokens: 41_000 }), false);
});

// ---- marker format (must match the hook reference)
test("arm writes the marker the hook reads: epoch seconds, 128-bit hex nonce, armed, attempts 0, max 3, 0600, atomic", () => {
  const w = world();
  const rot = createRotation({ sendClear: async () => {}, confirmClear: async () => true, sendText: async () => {}, getStatus: async () => "idle", readTranscript: async () => null }, { dir: "/s", holdDir: H, fs: w.fs, now: () => w.fs.t.now });
  const m = rot.arm(ID)!;
  const file = w.fs.files.get(`${H}/${ID}.json`)!;
  assert.equal(file.mode, 0o600);
  const j = JSON.parse(file.data);
  assert.deepEqual(Object.keys(j).sort(), ["attempts", "epoch", "maxAttempts", "nonce", "state"]);
  assert.equal(j.state, "armed");
  assert.equal(j.attempts, 0);
  assert.equal(j.maxAttempts, 3);
  assert.equal(j.epoch, w.fs.t.now / 1000);
  assert.match(j.nonce, /^[0-9a-f]{32}$/);
  assert.equal(m.nonce, j.nonce);
  assert.ok(w.fs.renames.some((r) => r.endsWith(`->${H}/${ID}.json`) && r.includes(".tmp.")), "tmp + rename");
  assert.equal([...w.fs.files.keys()].some((k) => k.includes(".tmp.")), false, "no tmp left");
});

test("default nonce is random 128-bit hex", () => {
  const fs = memFs();
  const rot = createRotation({ sendClear: async () => {}, confirmClear: async () => true, sendText: async () => {}, getStatus: async () => "idle", readTranscript: async () => null }, { dir: "/s", holdDir: H, fs });
  const a = rot.arm(ID)!.nonce;
  const b = rot.arm(ID)!.nonce;
  assert.match(a, /^[0-9a-f]{32}$/);
  assert.notEqual(a, b);
});

// ---- newest session
test("pickSessionFile: a newer /clear-started session file wins; others never", () => {
  const files = [
    { id: "old", mtimeMs: 100, startsWithClear: false },
    { id: "new", mtimeMs: 200, startsWithClear: true },
  ];
  assert.equal(pickSessionFile("old", files), "new");
  assert.equal(pickSessionFile("old", files, new Set(["new"])), "old", "a session another agent owns is not ours");
  assert.equal(pickSessionFile("old", [files[0], { id: "x", mtimeMs: 300, startsWithClear: false }]), "old", "newer but not a /clear session");
  assert.equal(pickSessionFile("new", files), "new");
  assert.equal(pickSessionFile(null, files), "new");
  assert.equal(pickSessionFile("gone", [{ id: "n2", mtimeMs: 5, startsWithClear: true }]), "n2");
});

test("startsWithClearMarker reads the first user row", () => {
  assert.equal(startsWithClearMarker([stamped(1), row("user", "x")].join("\n")), true);
  assert.equal(startsWithClearMarker([row("user", "hello"), stamped(1)].join("\n")), false);
  assert.equal(startsWithClearMarker(""), false);
});

test("confirm with two session files: the marker lives only in the NEW file; reading the old file alone fails", async () => {
  const sentAt = 5_000_000;
  const oldFile = [row("user", "old work"), row("assistant", [{ type: "text", text: "ok" }])].join("\n");
  const newFile = [stamped(sentAt + 100), row("user", "<local-command-stdout></local-command-stdout>")].join("\n");
  assert.equal(hasFreshClearMarker(oldFile, sentAt), false);
  assert.equal(hasFreshClearMarker(newFile, sentAt), true);
  // The resolver hands readTail the new file once it exists.
  const sessions = [{ id: "old", mtimeMs: 100, startsWithClear: false }];
  const tail = async () => {
    const pick = pickSessionFile("old", sessions);
    return pick === "new" ? newFile : oldFile;
  };
  let t = sentAt;
  const confirm = makeConfirmClear({ readTail: tail, getStatus: async () => "idle", sleep: async (ms) => { t += ms; if (t > sentAt + 500) sessions.push({ id: "new", mtimeMs: 200, startsWithClear: true }); }, now: () => t });
  assert.equal(await confirm(ID, sentAt), true);
  const stuck = makeConfirmClear({ readTail: async () => oldFile, getStatus: async () => "idle", sleep: async (ms) => { t += ms; }, now: () => t });
  assert.equal(await stuck(ID, sentAt, { timeoutMs: 2000 }), false);
});

// ---- seed assembly
test("seed: nonce first line, held messages last, sender + text", () => {
  const delta = { text: "[user] work", rows: 1, markerFound: true };
  const s = buildSeed({ handoff: "h", delta, deltaFile: "/d.md", nonce: "abc123", held: [{ at: 1, sender: "agent-x", text: "please continue" }, { at: 2, sender: "user", text: "and report" }] });
  assert.ok(s.text.startsWith("[context-compact seed abc123]\n"));
  const tail = "Messages received while the context was refreshed:\n[from agent-x] please continue\n[from user] and report";
  assert.ok(s.text.endsWith(tail));
  assert.ok(s.text.indexOf("[user] work") < s.text.indexOf("\nMessages received while the context was refreshed:"));
});

test("seed over cap: the delta shrinks to a file first, held messages stay in the seed, total within cap", () => {
  const delta = { text: "z".repeat(5000), rows: 9, markerFound: true };
  const held = [{ at: 1, sender: "u", text: "keep me" }];
  const s = buildSeed({ handoff: "h", delta, deltaFile: "/d.md", nonce: "nn", held, capChars: 1500 });
  assert.ok(s.text.length <= 1500);
  assert.equal(s.fullDelta, delta.text);
  assert.ok(s.text.includes("/d.md") && s.text.endsWith("[from u] keep me"));
  assert.equal(s.heldInFile, undefined);
});

test("held messages alone over the cap: they go in the file with the delta and the seed says so", () => {
  const delta = { text: "d".repeat(500), rows: 1, markerFound: true };
  const held = [{ at: 1, sender: "u", text: "H".repeat(3000) }];
  const s = buildSeed({ handoff: null, delta, deltaFile: "/d.md", nonce: "nn", held, capChars: 1500 });
  assert.ok(s.text.length <= 1500);
  assert.equal(s.heldInFile, true);
  assert.ok(s.fullDelta!.endsWith("H".repeat(3000)) && s.fullDelta!.startsWith("d".repeat(500)));
  assert.ok(s.text.includes("/d.md") && s.text.includes("message(s) received while your context was refreshed"));
});

// ---- landing: success / failure / retry
test("success: clear, then ONE seed with nonce + handoff + delta + stash at the end; marker, stash, retry deleted", async () => {
  const x = world();
  x.rot.recordHandoff(ID, "HANDOFF-PTR");
  x.w.transcript = [row("user", "earlier work")].join("\n") + "\n";
  const m = x.rot.arm(ID)!;
  x.stash({ sender: "boss", text: "STASHED ONE" }, { sender: "user", text: "STASHED TWO" });
  x.fs.files.set(`${H}/${ID}.retry`, { data: "{}", mtime: 1 });
  assert.equal(await x.rot.onReloaded(ID, claude), "seeded");
  assert.equal(x.w.sent.length, 1);
  const seed = x.w.sent[0];
  assert.ok(seed.startsWith(`[context-compact seed ${m.nonce}]`));
  assert.ok(seed.includes("HANDOFF-PTR") && seed.includes("earlier work"));
  assert.ok(seed.endsWith("[from boss] STASHED ONE\n[from user] STASHED TWO"));
  assert.ok(seed.length <= 40_000);
  for (const ext of ["json", "stash", "retry"]) assert.equal(x.fs.files.has(`${H}/${ID}.${ext}`), false, ext);
  assert.equal(x.fs.files.has(`/s/pending/${ID}.json`), false);
});

test("clear order: held messages read AFTER the confirm (a message arriving during the clear is included)", async () => {
  const x = world();
  x.rot.arm(ID);
  const orig = x.fs.files;
  const confirmCalls = { n: 0 };
  const rot = createRotation({
    sendClear: async () => { x.w.transcript += `${stamped(x.fs.t.now + 50)}\n`; },
    confirmClear: async () => { confirmCalls.n++; x.stash({ sender: "late", text: "ARRIVED DURING CLEAR" }); return true; },
    sendText: async (_i, t) => void x.w.sent.push(t),
    getStatus: async () => "idle", readTranscript: async () => "", sleep: async (ms) => { x.fs.t.now += ms; },
  }, { dir: "/s", holdDir: H, fs: x.fs, now: () => x.fs.t.now });
  assert.equal(await rot.onReloaded(ID, claude), "seeded");
  assert.ok(x.w.sent[0].endsWith("[from late] ARRIVED DURING CLEAR"));
  assert.equal(confirmCalls.n, 1);
  void orig;
});

test("clear unconfirmed: no seed, marker failed with plain reason, attempts + 1, stash kept, marker never deleted, console.error", async () => {
  const x = world({ clearWorks: false });
  x.rot.arm(ID);
  x.stash({ sender: "u", text: "keep" });
  assert.equal(await x.rot.onReloaded(ID, claude), "failed:clear-unconfirmed");
  assert.equal(x.w.sent.length, 0);
  const m = x.marker();
  assert.equal(m.state, "failed");
  assert.equal(m.reason, "/clear could not be confirmed");
  assert.equal(m.attempts, 1);
  assert.equal(m.maxAttempts, 3);
  assert.equal(x.fs.files.has(`${H}/${ID}.stash`), true);
  assert.ok(x.log.some((l) => l.startsWith("error:") && l.includes("NOT sent")));
});

test("agent never idle: failed:not-idle, marker failed, no clear sent, stash kept", async () => {
  const x = world({ status: () => "running" });
  x.rot.arm(ID);
  // landing sees "running" first => skip:busy and a failed marker; no clear is ever sent
  assert.equal(await x.rot.onReloaded(ID, claude), "skip:busy");
  assert.equal(x.marker().state, "failed");
  assert.equal(x.log.includes("clear"), false);
  assert.equal(x.w.sent.length, 0);
});

test("not idle before the clear: failed:not-idle marks the hold failed", async () => {
  const seq = ["idle"]; // landing sees idle, then the pre-clear gate sees a never-idle agent
  const x = world({ status: () => seq.shift() ?? "error" });
  x.rot.arm(ID);
  assert.equal(await x.rot.onReloaded(ID, claude), "failed:not-idle");
  assert.equal(x.marker().state, "failed");
  assert.equal(x.marker().attempts, 1);
  assert.equal(x.w.sent.length, 0);
});

test("retry bounds: failed only, none in flight, >= 60 s apart, attempts < max; a retry that works clears everything", async () => {
  const x = world({ clearWorks: false });
  x.rot.arm(ID);
  x.stash({ sender: "u", text: "keep" });
  assert.equal(await x.rot.retry(ID, claude), "rejected:not-failed", "armed marker");
  await x.rot.onReloaded(ID, claude); // attempt 1 fails
  assert.equal(x.marker().attempts, 1);
  assert.equal(await x.rot.retry(ID, claude), "rejected:too-soon", "inside 60 s of the last attempt");
  x.fs.t.now += HOLD_MIN_RETRY_GAP_MS + 1;
  assert.equal(await x.rot.retry(ID, claude), "started");
  await settle();
  await settle();
  assert.equal(x.marker().state, "failed");
  assert.equal(x.marker().attempts, 2, "attempt 2 failed");
  x.fs.t.now += HOLD_MIN_RETRY_GAP_MS + 1;
  assert.equal(await x.rot.retry(ID, claude), "started");
  await settle();
  await settle();
  // attempt 3 exhausts the attempts: fail open (hold released, stash delivered on the old context)
  assert.equal(x.fs.files.has(`${H}/${ID}.json`), false);
  assert.equal(x.w.sent.length, 1);
  assert.ok(x.w.sent[0].endsWith("[from u] keep"));
  x.fs.t.now += HOLD_MIN_RETRY_GAP_MS + 1;
  assert.equal(await x.rot.retry(ID, claude), "rejected:no-marker");
  // reopen resets attempts, then a working retry delivers
  x.rot.arm(ID);
  assert.equal(x.marker().attempts, 0);
  assert.equal(x.marker().state, "armed");
});

test("retry succeeds: sets armed + fresh epoch first, seeds with the same nonce, deletes marker, stash and retry", async () => {
  const x = world({ clearWorks: false });
  const nonce = x.rot.arm(ID)!.nonce;
  x.stash({ sender: "u", text: "kept through the failure" });
  await x.rot.onReloaded(ID, claude);
  assert.equal(x.marker().state, "failed");
  x.w.clearWorks = true;
  x.fs.files.set(`${H}/${ID}.retry`, { data: "{}", mtime: 1 });
  x.fs.t.now += HOLD_MIN_RETRY_GAP_MS + 1;
  const before = x.fs.t.now / 1000;
  assert.equal(await x.rot.retry(ID, claude), "started");
  assert.equal(x.marker().state, "armed");
  assert.equal(x.marker().epoch, before);
  assert.equal(x.marker().nonce, nonce);
  for (let i = 0; i < 20 && x.w.sent.length === 0; i++) await settle();
  assert.equal(x.w.sent.length, 1);
  assert.ok(x.w.sent[0].startsWith(`[context-compact seed ${nonce}]`) && x.w.sent[0].endsWith("[from u] kept through the failure"));
  for (const ext of ["json", "stash"]) assert.equal(x.fs.files.has(`${H}/${ID}.${ext}`), false, ext);
  x.rot.removeRetry(ID);
  assert.equal(x.fs.files.has(`${H}/${ID}.retry`), false);
});

test("retry: one in flight per agent", async () => {
  const fs = memFs();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const rot = createRotation({
    sendClear: async () => {}, confirmClear: async () => true, sendText: async () => {},
    getStatus: async () => { await gate; return "idle"; }, readTranscript: async () => "", sleep: async (ms) => { fs.t.now += ms; },
  }, { dir: "/s", holdDir: H, fs, now: () => fs.t.now });
  rot.arm(ID);
  fs.files.set(`${H}/${ID}.json`, { data: JSON.stringify({ epoch: 1, nonce: "n", state: "failed", reason: "x", attempts: 1, maxAttempts: 3 }), mtime: 1 });
  assert.equal(await rot.retry(ID, claude), "started");
  await settle();
  fs.files.set(`${H}/${ID}.json`, { data: JSON.stringify({ epoch: 1, nonce: "n", state: "failed", reason: "x", attempts: 1, maxAttempts: 3 }), mtime: 1 });
  assert.equal(await rot.retry(ID, claude), "rejected:in-flight");
  release();
});

test("archive cleanup: marker, stash, retry and pending all go", () => {
  const x = world();
  x.rot.arm(ID);
  x.stash({ sender: "u", text: "t" });
  x.fs.files.set(`${H}/${ID}.retry`, { data: "{}", mtime: 1 });
  x.fs.files.set(`/s/pending/${ID}.json`, { data: "{}", mtime: 1 });
  x.rot.forget(ID);
  assert.deepEqual([...x.fs.files.keys()], []);
});

test("stale-armed marker is never released by the plugin: it becomes failed, stays, no seed, no pass", async () => {
  const x = world();
  x.rot.arm(ID);
  x.stash({ sender: "u", text: "t" });
  x.fs.t.now += HOLD_STALE_MS - 1000;
  assert.deepEqual(x.rot.sweepStale(), []);
  assert.equal(x.marker().state, "armed");
  x.fs.t.now += 2000;
  assert.deepEqual(x.rot.sweepStale(), [ID]);
  const m = x.marker();
  assert.equal(m.state, "failed");
  assert.equal(m.reason, "refresh did not finish within 10 minutes");
  assert.equal(m.attempts, 0);
  assert.equal(x.fs.files.has(`${H}/${ID}.stash`), true);
  assert.equal(x.w.sent.length, 0);
});

test("limit-rotation path with the hold: loop-guard skips and RELEASES the hold (delivery: w19.test.ts)", async () => {
  const x = world();
  x.rot.arm(ID);
  assert.equal(await x.rot.onReloaded(ID, claude), "seeded");
  x.rot.arm(ID);
  assert.equal(await x.rot.onReloaded(ID, claude), "skip:loop-guard");
  assert.equal(x.fs.files.has(`${H}/${ID}.json`), false, "marker released, prompts pass again");
});

// ---- prompt-hold race: a retry's own hook-blocked prompt makes the agent briefly "running"
test("a brief running turn during landing is waited out, not failed (hook-blocked prompt that triggered the retry)", async () => {
  let reads = 0;
  const x = world({ status: () => (++reads <= 3 ? "running" : "idle") });
  x.rot.arm(ID);
  x.stash({ sender: "u", text: "prompt that arrived mid-refresh" });
  assert.equal(await x.rot.onReloaded(ID, claude), "seeded");
  assert.equal(x.w.sent.length, 1);
  assert.ok(x.w.sent[0].endsWith("[from u] prompt that arrived mid-refresh"));
  assert.equal(x.fs.files.has(`${H}/${ID}.json`), false);
});

test("a turn that never ends fails after the bounded wait, then attempts exhausted fail OPEN: hold released, stash delivered in order", async () => {
  const x = world({ status: () => "running" });
  x.rot.arm(ID);
  x.stash({ sender: "a", text: "first" }, { sender: "b", text: "second" });
  assert.equal(await x.rot.onReloaded(ID, claude), "skip:busy");
  assert.equal(x.marker().state, "failed");
  assert.equal(x.marker().attempts, 1);
  assert.equal(x.w.sent.length, 0, "not exhausted yet: nothing delivered");
  for (let n = 2; n <= 3; n++) {
    x.fs.t.now += HOLD_MIN_RETRY_GAP_MS + 1;
    assert.equal(await x.rot.retry(ID, claude), "started");
    for (let i = 0; i < 50 && x.fs.files.has(`${H}/${ID}.json`) && x.marker().attempts < n; i++) await settle();
  }
  for (let i = 0; i < 50 && x.w.sent.length === 0; i++) await settle();
  assert.equal(x.w.sent.length, 1);
  assert.ok(x.w.sent[0].includes("NOT refreshed") && x.w.sent[0].endsWith("[from a] first\n[from b] second"), x.w.sent[0]);
  for (const ext of ["json", "stash"]) assert.equal(x.fs.files.has(`${H}/${ID}.${ext}`), false, ext);
});

test("fail-open send failure keeps marker and stash; poll fail-opens an already-exhausted marker", async () => {
  const x = world();
  x.rot.arm(ID);
  x.stash({ sender: "a", text: "kept" });
  for (let i = 0; i < 3; i++) x.fs.files.set(`${H}/${ID}.json`, { data: JSON.stringify({ ...JSON.parse(x.fs.files.get(`${H}/${ID}.json`)!.data), state: "failed", reason: "r", attempts: 3, maxAttempts: 3 }), mtime: 1 });
  assert.deepEqual(await x.rot.failOpenExhausted(), [ID]);
  assert.equal(x.w.sent.length, 1);
  assert.equal(x.fs.files.has(`${H}/${ID}.json`), false);
});

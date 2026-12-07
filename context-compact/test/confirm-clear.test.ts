import { test } from "node:test";
import assert from "node:assert/strict";
import { createRotation, makeConfirmClear, hasFreshClearMarker, type RotationFs } from "../shared/rotation.ts";

const ID = "aaaaaaaa-1111-2222-3333-444444444444";
const row = (type: string, content: unknown, extra: object = {}) => JSON.stringify({ type, message: { content }, ...extra });
const stamped = (ms: number) => row("user", "<command-name>/clear</command-name>\n<command-message>clear</command-message>", { timestamp: new Date(ms).toISOString() });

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

/** A fake world: /clear writes a marker row only when `clearWorks`. */
function world(opts: { clearWorks?: boolean; status?: () => string } = {}) {
  const fs = memFs();
  const log: string[] = [];
  const w = { transcript: "", clearWorks: opts.clearWorks ?? true };
  const status = async () => (opts.status ? opts.status() : "idle");
  const sleep = async (ms: number) => { fs.t.now += ms; };
  const confirmClear = makeConfirmClear({ readTail: async () => w.transcript, getStatus: status, sleep, now: () => fs.t.now });
  const rot = createRotation({
    sendClear: async (id) => { log.push(`clear:${id}`); if (w.clearWorks) w.transcript += `${stamped(fs.t.now + 50)}\n`; },
    confirmClear: (id, at) => confirmClear(id, at),
    sendText: async (id, t) => void log.push(`text:${id}:${t.slice(0, 20)}`),
    getStatus: status,
    readTranscript: async () => w.transcript,
    sleep,
  }, { dir: "/s", fs, now: () => fs.t.now, error: (m) => void log.push(`error:${m}`) });
  return { rot, fs, log, w };
}
const go = (rot: ReturnType<typeof world>["rot"]) => rot.onReloaded(ID, { provider: "claude", enabled: true });
const texts = (log: string[]) => log.filter((l) => l.startsWith("text:"));

test("confirm succeeds when a marker row appears after the send", async () => {
  const { rot, log } = world();
  assert.equal(await go(rot), "seeded");
  assert.deepEqual(log.map((l) => l.split(":")[0]), ["clear", "text"]);
});

test("no marker: confirm times out, seed never sent, failed:clear-unconfirmed, pending removed, plain error line", async () => {
  const { rot, fs, log } = world({ clearWorks: false });
  assert.equal(await go(rot), "failed:clear-unconfirmed");
  assert.equal(texts(log).length, 0);
  assert.equal(fs.files.has(`/s/pending/${ID}.json`), false);
  const err = log.find((l) => l.startsWith("error:"))!;
  assert.ok(err.includes(ID.slice(0, 8)));
  assert.ok(err.includes("rotation seed NOT sent: /clear could not be confirmed; the agent is still on its old context"));
});

test("bug-1 replay: another sender's turn ran on the old context, the /clear was dropped (no marker) -> no seed", async () => {
  const { rot, log, w } = world({ clearWorks: false });
  w.transcript += `${row("user", "You were interrupted by a usage limit. Continue.")}\n${row("assistant", [{ type: "text", text: "old-context answer" }])}\n`;
  assert.equal(await go(rot), "failed:clear-unconfirmed");
  assert.equal(texts(log).length, 0);
});

test("a stale marker (older than the send) does not count", async () => {
  const now = 5_000_000;
  assert.equal(hasFreshClearMarker(stamped(now - 10_000), now), false);
  assert.equal(hasFreshClearMarker(stamped(now - 500), now), true);
  assert.equal(hasFreshClearMarker(stamped(now + 5), now), true);
  assert.equal(hasFreshClearMarker(row("user", "<command-name>/clear</command-name>"), now), false, "no timestamp: not proof");
  const { rot, fs, log, w } = world({ clearWorks: false });
  w.transcript = `${stamped(fs.t.now - 60_000)}\n`;
  assert.equal(await go(rot), "failed:clear-unconfirmed");
  assert.equal(texts(log).length, 0);
});

test("a marker alone is not enough: the agent must also be idle", async () => {
  const fs = memFs();
  const c = makeConfirmClear({ readTail: async () => stamped(fs.t.now + 10), getStatus: async () => "running", sleep: async (ms) => { fs.t.now += ms; }, now: () => fs.t.now });
  assert.equal(await c(ID, fs.t.now, { timeoutMs: 2000, pollMs: 250 }), false);
});

test("the transcript is re-read on every poll (marker may land in a new file)", async () => {
  const fs = memFs();
  let reads = 0;
  const c = makeConfirmClear({
    readTail: async () => (++reads < 4 ? null : stamped(fs.t.now)), getStatus: async () => "idle",
    sleep: async (ms) => { fs.t.now += ms; }, now: () => fs.t.now,
  });
  assert.equal(await c(ID, fs.t.now), true);
  assert.equal(reads, 4);
});

test("a turn that is running before the clear delays it until idle", async () => {
  const fs = memFs();
  const log: string[] = [];
  let calls = 0;
  const status = async () => (++calls >= 2 && calls <= 6 ? "running" : "idle"); // landing sees idle, then 5 busy reads
  let transcript = "";
  const sleep = async (ms: number) => { fs.t.now += ms; };
  const rot = createRotation({
    sendClear: async () => { log.push(`clear@${calls}`); transcript = `${stamped(fs.t.now + 10)}\n`; },
    confirmClear: async () => true, sendText: async () => void log.push("text"), getStatus: status, readTranscript: async () => transcript, sleep,
  }, { dir: "/s", fs, now: () => fs.t.now });
  assert.equal(await go(rot), "seeded");
  assert.ok(Number(log[0].split("@")[1]) > 6, `clear sent only after the busy turn: ${log[0]}`);
});

test("never idle before the clear: no clear, no seed, failed:not-idle, pending removed", async () => {
  const fs = memFs();
  const log: string[] = [];
  let calls = 0;
  const rot = createRotation({
    sendClear: async () => void log.push("clear"), confirmClear: async () => true, sendText: async () => void log.push("text"),
    getStatus: async () => (++calls === 1 ? "idle" : "running"), readTranscript: async () => "",
    sleep: async (ms) => { fs.t.now += ms; },
  }, { dir: "/s", fs, now: () => fs.t.now, error: () => {} });
  assert.equal(await go(rot), "failed:not-idle");
  assert.deepEqual(log, []);
  assert.equal(fs.files.has(`/s/pending/${ID}.json`), false);
});

function pendingWorld(transcript: string, confirm: boolean) {
  const fs = memFs();
  fs.files.set(`/s/pending/${ID}.json`, { data: JSON.stringify({ text: "SEED", at: fs.t.now, phase: "seed", clearAt: fs.t.now - 100 }), mtime: fs.t.now });
  const log: string[] = [];
  const rot = createRotation({
    sendClear: async () => void log.push("clear"), confirmClear: async () => (log.push("confirm"), confirm), sendText: async (_i, t) => void log.push(`text:${t}`),
    getStatus: async () => "idle", readTranscript: async () => transcript, sleep: async (ms) => { fs.t.now += ms; },
  }, { dir: "/s", fs, now: () => fs.t.now, error: () => {} });
  return { rot, fs, log };
}

test("resumePending, seed phase, fresh marker present: seeds without clearing again", async () => {
  const fs0 = memFs();
  const { rot, log } = pendingWorld(stamped(fs0.t.now - 50), true);
  assert.equal(await rot.resumePending(), 1);
  assert.deepEqual(log, ["text:SEED"]);
});

test("resumePending, seed phase, no fresh marker: clears again, confirms, then seeds", async () => {
  const { rot, log } = pendingWorld("", true);
  assert.equal(await rot.resumePending(), 1);
  assert.deepEqual(log, ["clear", "confirm", "text:SEED"]);
});

test("resumePending: the second clear is unconfirmed -> no seed, pending removed", async () => {
  const { rot, fs, log } = pendingWorld("", false);
  assert.equal(await rot.resumePending(), 0);
  assert.deepEqual(log, ["clear", "confirm"]);
  assert.equal(fs.files.has(`/s/pending/${ID}.json`), false);
});

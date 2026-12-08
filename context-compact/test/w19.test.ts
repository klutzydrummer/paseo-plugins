import { test } from "node:test";
import assert from "node:assert/strict";
import { buildDelta, createRotation, makeConfirmClear, ENVELOPE_NOTE, LOOP_GUARD_MS, type RotationFs } from "../shared/rotation.ts";
import { stripPaseoTag, type HeldMessage } from "../shared/hold.ts";

const ID = "aaaaaaaa-1111-2222-3333-444444444444";
const H = "/s/hold";
const claude = { provider: "claude", enabled: true };
const USER_TAG = '<paseo-message kind="user-message" message-id="m1" length="5"/>';
const row = (type: string, content: unknown, extra: object = {}) => JSON.stringify({ type, message: { content }, ...extra });
const stamped = (ms: number) => row("user", "<command-name>/clear</command-name>\n<command-message>clear</command-message>", { timestamp: new Date(ms).toISOString() });
const settle = () => new Promise((r) => setImmediate(r));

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

/** Sleeps of a minute or more (the loop-guard wait) are gated until `advance()`; short ones (polls) pass at once. */
function world(opts: { timeline?: () => Promise<HeldMessage[]> } = {}) {
  const fs = memFs();
  const log: string[] = [];
  const w = { transcript: "", sent: [] as string[], clears: 0 };
  const gated: { ms: number; res: () => void }[] = [];
  const sleep = (ms: number) => {
    if (ms < 60_000) { fs.t.now += ms; return Promise.resolve(); }
    return new Promise<void>((res) => gated.push({ ms, res }));
  };
  const advance = () => { const g = gated.splice(0); for (const x of g) { fs.t.now += x.ms; x.res(); } return g.length; };
  const status = async () => "idle";
  const confirmClear = makeConfirmClear({ readTail: async () => w.transcript, getStatus: status, sleep: async (ms) => void (fs.t.now += ms), now: () => fs.t.now });
  const rot = createRotation({
    sendClear: async () => { w.clears++; w.transcript += `${stamped(fs.t.now + 50)}\n`; },
    confirmClear: (id, at) => confirmClear(id, at),
    sendText: async (_id, t) => void w.sent.push(t),
    getStatus: status,
    readTranscript: async () => w.transcript,
    readHeldFromTimeline: opts.timeline && (async () => opts.timeline!()),
    sleep,
  }, { dir: "/s", holdDir: H, fs, now: () => fs.t.now, makeNonce: () => "n".repeat(32), log: (m) => void log.push(m), error: (m) => void log.push(`error:${m}`) });
  const stash = (...e: { sender: string; text: string }[]) => {
    const cur = fs.files.get(`${H}/${ID}.stash`)?.data ?? "";
    fs.files.set(`${H}/${ID}.stash`, { data: cur + e.map((x) => JSON.stringify({ at: 1, ...x })).join("\n") + "\n", mtime: fs.t.now });
  };
  const marker = () => JSON.parse(fs.files.get(`${H}/${ID}.json`)!.data);
  return { rot, fs, log, w, stash, marker, advance };
}
const count = (hay: string, needle: string) => hay.split(needle).length - 1;

// ---- C: the loop guard never holds messages; it releases the hold and delivers the stash on the current context
test("C: loop guard active -> skip, marker released at once, stash delivered once on the current context, no clear", async () => {
  const x = world();
  x.rot.arm(ID);
  assert.equal(await x.rot.onReloaded(ID, claude), "seeded");
  assert.equal(x.w.clears, 1);
  x.fs.t.now += 60_000; // a second open one minute later
  x.rot.arm(ID);
  x.stash({ sender: "user", text: "HELD-MSG-S" }, { sender: "user", text: "SECOND" });
  assert.equal(await x.rot.onReloaded(ID, claude), "skip:loop-guard");
  await settle();
  assert.equal(x.w.clears, 1, "no clear inside the window");
  assert.equal(x.w.sent.length, 2, "the held messages went out as one message");
  const msg = x.w.sent[1]!;
  assert.ok(msg.includes("not refreshed"), msg);
  assert.equal(count(msg, "HELD-MSG-S"), 1);
  assert.equal(count(msg, "SECOND"), 1);
  assert.ok(!msg.includes("[context-compact seed"), "not a seed");
  assert.equal(x.fs.files.has(`${H}/${ID}.json`), false, "marker released: the hook no longer holds prompts");
  assert.equal(x.fs.files.has(`${H}/${ID}.stash`), false);
  assert.equal(x.advance(), 0, "nothing is waiting on the guard window");
  assert.ok(x.fs.t.now < 1_000_000 + LOOP_GUARD_MS, "did not wait out the window");
});

test("C: loop guard with nothing held -> skip, marker cleared, nothing sent", async () => {
  const x = world();
  x.rot.arm(ID);
  await x.rot.onReloaded(ID, claude);
  x.rot.arm(ID);
  assert.equal(await x.rot.onReloaded(ID, claude), "skip:loop-guard");
  assert.equal(x.fs.files.has(`${H}/${ID}.json`), false);
  assert.equal(x.w.clears, 1);
  assert.equal(x.w.sent.length, 1);
});

test("C: archive after a loop-guard skip leaves nothing behind and never seeds later", async () => {
  const x = world();
  x.rot.arm(ID);
  await x.rot.onReloaded(ID, claude);
  x.rot.arm(ID);
  x.stash({ sender: "user", text: "m" });
  assert.equal(await x.rot.onReloaded(ID, claude), "skip:loop-guard");
  x.rot.forget(ID);
  for (let i = 0; i < 6; i++) { await settle(); x.advance(); }
  assert.equal(x.w.clears, 1);
  assert.equal(x.w.sent.length, 2, "seed + the one released delivery; no deferred seed");
  assert.equal(x.fs.files.has(`${H}/${ID}.json`), false);
  assert.equal(x.fs.files.has(`${H}/${ID}.stash`), false);
});

// ---- A: each held message exactly once, source logged
test("A: the same prompt in stash and timeline (with and without the tag) appears once; sources are logged", async () => {
  const x = world({ timeline: async () => [
    { at: 5, sender: "user", text: `HELD-MSG-S\n\n${USER_TAG}` },
    { at: 6, sender: "user", text: `ONLY-IN-TIMELINE\n\n${USER_TAG}` },
  ] });
  x.rot.arm(ID);
  x.stash({ sender: "user", text: "HELD-MSG-S" }, { sender: "user", text: "HELD-MSG-S" });
  assert.equal(await x.rot.onReloaded(ID, claude), "seeded");
  const seed = x.w.sent[0]!;
  assert.equal(count(seed, "HELD-MSG-S"), 1);
  assert.equal(count(seed, "ONLY-IN-TIMELINE"), 1);
  assert.equal(x.w.sent.length, 1, "no follow-up repeating a held message");
  assert.ok(x.log.some((l) => l.includes("held message") && l.includes("delivered from stash")));
  assert.ok(x.log.some((l) => l.includes("held message") && l.includes("delivered from timeline")));
});

test("A: a prompt stashed after the seed was built is sent once as a follow-up, not twice", async () => {
  const x = world();
  x.rot.arm(ID);
  x.stash({ sender: "user", text: "EARLY" });
  const orig = x.w.sent.push.bind(x.w.sent);
  x.w.sent.push = (...a: string[]) => { if (x.w.sent.length === 0) x.stash({ sender: "user", text: "LATE" }); return orig(...a); };
  await x.rot.onReloaded(ID, claude);
  assert.equal(x.w.sent.length, 2);
  assert.equal(count(x.w.sent.join("\n"), "EARLY"), 1);
  assert.equal(count(x.w.sent.join("\n"), "LATE"), 1);
});

test("A: the seed tells the agent a repeated held text is the same message", () => {
  assert.ok(ENVELOPE_NOTE.includes("answer it once"));
});

// ---- B: no nested seed in the delta; the envelope strip leaves prose alone
test("B: a previous seed row becomes one '[previous context refresh]' line; no tag garble", () => {
  const prevSeed = `[context-compact seed abc]\n[context-compact rotation-seed] x\n${ENVELOPE_NOTE}\nTranscript delta\n\n${USER_TAG}`;
  const jsonl = [
    stamped(1),
    row("user", [{ type: "text", text: prevSeed }]),
    row("assistant", [{ type: "text", text: "ok" }]),
    row("user", [{ type: "text", text: `Continue: more\n\n${USER_TAG}` }]),
    row("user", [{ type: "text", text: "[context-compact seed def]\nagain" }]),
  ].join("\n");
  const d = buildDelta(jsonl);
  assert.equal(d.text, "[previous context refresh]\n[assistant] ok\n[user] Continue: more");
  assert.equal(d.rows, 3);
  assert.ok(!d.text.includes("trailing  tag"));
});

test("B: stripPaseoTag does not touch prose that mentions the tag; real tags still go", () => {
  const prose = "A trailing <paseo-message .../> tag is Paseo's envelope for this message.";
  assert.equal(stripPaseoTag(prose), prose);
  assert.equal(stripPaseoTag(`see <paseo-message> docs ${USER_TAG}`), "see <paseo-message> docs");
  assert.equal(stripPaseoTag(ENVELOPE_NOTE), ENVELOPE_NOTE);
});

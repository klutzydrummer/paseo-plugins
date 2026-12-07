import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { loadHandoffContext, ledgerTail, HANDOFF_FILE_CAP_CHARS, LEDGER_MAX_LINES, LEDGER_CAP_CHARS } from "../shared/handoffcontext.ts";
import { buildDelta, buildSeed, createRotation, type RotationFs } from "../shared/rotation.ts";

const ID = "aaaaaaaa-1111-2222-3333-444444444444";
const SLUG = "canary-task";

function env() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "h5c-"));
  const orch = path.join(home, ".cache", "orch");
  const dir = path.join(orch, SLUG);
  fs.mkdirSync(path.join(dir, "workers", ID), { recursive: true });
  const tasksFile = path.join(home, "agent-tasks.json");
  fs.writeFileSync(tasksFile, JSON.stringify({ [ID]: SLUG }));
  const put = (p: string, c: string, mtimeSec?: number) => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, c);
    if (mtimeSec) fs.utimesSync(p, mtimeSec, mtimeSec);
    return p;
  };
  return { home, orch, dir, tasksFile, put };
}

test("BB: newest-by-mtime of both bigboss-handoff patterns", () => {
  const e = env();
  e.put(path.join(e.orch, `bigboss-handoff-2-${SLUG}.md`), "old", 1000);
  e.put(path.join(e.dir, "bigboss-handoff-x.md"), "NEWEST", 3000);
  e.put(path.join(e.orch, `bigboss-handoff-other.md`), "unrelated", 4000);
  const c = loadHandoffContext(ID, { role: "BB", home: e.home, tasksFile: e.tasksFile })!;
  assert.equal(c.handoffFile?.content, "NEWEST");
  assert.equal(c.handoffFile?.mtimeMs, 3_000_000);
});

test("MM: mm-state.md; W: workers/<id>/handoff.md; R and null: none", () => {
  const e = env();
  e.put(path.join(e.dir, "mm-state.md"), "MM STATE");
  e.put(path.join(e.dir, "workers", ID, "handoff.md"), "W HANDOFF");
  assert.equal(loadHandoffContext(ID, { role: "MM", home: e.home, tasksFile: e.tasksFile })!.handoffFile?.content, "MM STATE");
  assert.equal(loadHandoffContext(ID, { role: "W", home: e.home, tasksFile: e.tasksFile })!.handoffFile?.content, "W HANDOFF");
  assert.equal(loadHandoffContext(ID, { role: "R", home: e.home, tasksFile: e.tasksFile })!.handoffFile, null);
  assert.equal(loadHandoffContext(ID, { role: null, home: e.home, tasksFile: e.tasksFile })!.handoffFile, null);
});

test("no file for the role: ledger only; no registry entry / corrupt registry: null", () => {
  const e = env();
  e.put(path.join(e.dir, "ledger.md"), "t | a | ev | tg | r | d\n");
  const c = loadHandoffContext(ID, { role: "MM", home: e.home, tasksFile: e.tasksFile })!;
  assert.equal(c.handoffFile, null);
  assert.equal(c.ledger?.text, "t | a | ev | tg | r | d");
  assert.equal(loadHandoffContext("bbbbbbbb-1111-2222-3333-444444444444", { role: "MM", home: e.home, tasksFile: e.tasksFile }), null);
  fs.writeFileSync(e.tasksFile, "{corrupt");
  assert.equal(loadHandoffContext(ID, { role: "MM", home: e.home, tasksFile: e.tasksFile }), null);
  assert.equal(loadHandoffContext(ID, { role: "MM", home: e.home, tasksFile: "/nonexistent/x.json" }), null);
  fs.writeFileSync(e.tasksFile, JSON.stringify({ [ID]: "../escape" }));
  assert.equal(loadHandoffContext(ID, { role: "MM", home: e.home, tasksFile: e.tasksFile }), null);
});

test("caps: ledger last 40 lines + char cap, handoff file excerpt bound", () => {
  const lines = Array.from({ length: 100 }, (_, i) => `line${i}`).join("\n");
  const t = ledgerTail(lines).split("\n");
  assert.equal(t.length, LEDGER_MAX_LINES);
  assert.equal(t[t.length - 1], "line99");
  assert.ok(ledgerTail(("z".repeat(500) + "\n").repeat(100)).length <= LEDGER_CAP_CHARS);
  const e = env();
  e.put(path.join(e.dir, "mm-state.md"), "m".repeat(HANDOFF_FILE_CAP_CHARS + 5000));
  const c = loadHandoffContext(ID, { role: "MM", home: e.home, tasksFile: e.tasksFile })!;
  assert.equal(c.handoffFile!.content.length, HANDOFF_FILE_CAP_CHARS);
  assert.equal(c.handoffFile!.truncated, true);
});

test("fail-open: unreadable ledger (a directory) and handoff file (a directory) are omitted", () => {
  const e = env();
  fs.mkdirSync(path.join(e.dir, "ledger.md"));
  fs.mkdirSync(path.join(e.dir, "mm-state.md"));
  const c = loadHandoffContext(ID, { role: "MM", home: e.home, tasksFile: e.tasksFile })!;
  assert.equal(c.handoffFile, null);
  assert.equal(c.ledger, null);
});

// ---- seed / delta
const row = (type: string, text: string, ts: string) => JSON.stringify({ type, timestamp: ts, message: { content: [{ type: "text", text }] } });
const clearRow = JSON.stringify({ type: "user", timestamp: "2026-01-01T00:00:00Z", message: { content: "<command-name>/clear</command-name>" } });

test("mtime cut: only rows stamped after the file mtime; unstamped rows kept", () => {
  const j = [clearRow, row("user", "BEFORE", "2026-01-01T10:00:00Z"), row("assistant", "AFTER", "2026-01-01T12:00:00Z"), JSON.stringify({ type: "user", message: { content: "NOSTAMP" } })].join("\n");
  const d = buildDelta(j, { sinceMs: Date.parse("2026-01-01T11:00:00Z") });
  assert.equal(d.text, "[assistant] AFTER\n[user] NOSTAMP");
});

const ctx = { slug: SLUG, handoffFile: { path: "/h/mm-state.md", content: "FILE-CANARY", mtimeMs: Date.parse("2026-01-01T11:00:00Z"), truncated: false }, ledger: { path: "/h/ledger.md", text: "LEDGER-CANARY" } };
const delta = { text: "[user] CHAT-CANARY", rows: 1, markerFound: true };

test("seed order: handoff file, ledger, chat since update; no extra prose", () => {
  const { text } = buildSeed({ handoff: "STOW-CANARY", delta, deltaFile: "/d", ctx });
  const i = [text.indexOf("Handoff file: /h/mm-state.md"), text.indexOf("FILE-CANARY"), text.indexOf("Ledger (/h/ledger.md)"), text.indexOf("LEDGER-CANARY"), text.indexOf("since the handoff file was updated (2026-01-01T11:00:00.000Z)"), text.indexOf("CHAT-CANARY")];
  assert.ok(i.every((x) => x >= 0) && [...i].sort((a, b) => a - b).join() === i.join(), String(i));
  assert.ok(!text.includes("STOW-CANARY"));
});

test("no file: stow text + ledger + since-/clear chat; no ctx: identical to the previous seed", () => {
  const noFile = buildSeed({ handoff: "STOW-CANARY", delta, deltaFile: "/d", ctx: { ...ctx, handoffFile: null } }).text;
  assert.ok(noFile.includes("STOW-CANARY") && noFile.includes("Ledger (/h/ledger.md)") && noFile.includes("since your last /clear"));
  assert.ok(!noFile.includes("Handoff file:"));
  const base = buildSeed({ handoff: "STOW-CANARY", delta, deltaFile: "/d" });
  assert.deepEqual(buildSeed({ handoff: "STOW-CANARY", delta, deltaFile: "/d", ctx: null }), base);
  assert.ok(!base.text.includes("Ledger") && !base.text.includes("Handoff file:"));
});

function memFs(): RotationFs {
  const files = new Map<string, string>();
  return {
    mkdirSync: () => undefined,
    writeFileSync: (f, d) => void files.set(f, d),
    renameSync: (a, b) => { files.set(b, files.get(a)!); files.delete(a); },
    readFileSync: (f) => { const x = files.get(f); if (x === undefined) throw new Error("ENOENT"); return x; },
    readdirSync: () => { throw new Error("ENOENT"); },
    unlinkSync: (f) => void files.delete(f),
    statSync: () => ({ mtimeMs: 0 }),
  };
}

async function rotate(handoffContext: (() => any) | undefined, jsonl: string) {
  const sent: string[] = [];
  const rot = createRotation({
    sendClear: async () => undefined, confirmClear: async () => true,
    sendText: async (_id, t) => void sent.push(t), getStatus: async () => "idle",
    readTranscript: async () => jsonl, handoffContext, sleep: async () => undefined,
  }, { dir: "/s", fs: memFs() });
  assert.equal(await rot.onReloaded(ID, { provider: "claude", enabled: true }), "seeded");
  return sent[0]!;
}

test("rotation: ctx wired end to end; a throwing or null lookup gives the previous seed", async () => {
  const j = [clearRow, row("user", "OLD-CANARY", "2026-01-01T10:00:00Z"), row("assistant", "NEW-CANARY", "2026-01-01T12:00:00Z")].join("\n");
  const withCtx = await rotate(async () => ctx, j);
  assert.ok(withCtx.includes("FILE-CANARY") && withCtx.includes("NEW-CANARY") && !withCtx.includes("OLD-CANARY"));
  const prev = await rotate(undefined, j);
  assert.equal(await rotate(async () => { throw new Error("boom"); }, j), prev);
  assert.equal(await rotate(async () => null, j), prev);
  assert.ok(prev.includes("OLD-CANARY"));
});

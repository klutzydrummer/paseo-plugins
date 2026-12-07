import { test } from "node:test";
import assert from "node:assert/strict";
import { createTurnStore } from "../shared/turnrecord.ts";
import type { HoldFs } from "../shared/hold.ts";

const ID = "aaaaaaaa-1111-2222-3333-444444444444";
function memFs() {
  const files = new Map<string, { data: string; mode?: number }>();
  const ops: string[] = [];
  const dirs: { dir: string; mode: number }[] = [];
  const fs: HoldFs = {
    mkdirSync: (dir, o) => void dirs.push({ dir, mode: o.mode }),
    writeFileSync: (f, data, o) => (ops.push(`write:${f}`), void files.set(f, { data, mode: o.mode })),
    renameSync: (a, b) => (ops.push(`rename:${a}->${b}`), files.set(b, files.get(a)!), void files.delete(a)),
    readFileSync: (f) => { const x = files.get(f); if (!x) throw new Error("ENOENT"); return x.data; },
    readdirSync: () => [],
    unlinkSync: (f) => { if (!files.delete(f)) throw new Error("ENOENT"); },
  };
  return { fs, files, ops, dirs };
}

test("turn record: atomic tmp + rename, file 0600, dir 0700, no tmp left", () => {
  const m = memFs();
  const s = createTurnStore(m.fs, "/s/turns");
  s.record(ID, "failed", 1000, 400);
  assert.equal(m.ops.length, 2);
  assert.match(m.ops[0], /^write:\/s\/turns\/aaaaaaaa-.*\.json\.tmp\.\d+$/);
  assert.match(m.ops[1], /^rename:.*\.tmp\.\d+->\/s\/turns\/aaaaaaaa-.*\.json$/);
  assert.equal(m.files.get(`/s/turns/${ID}.json`)!.mode, 0o600);
  assert.deepEqual(m.dirs[0], { dir: "/s/turns", mode: 0o700 });
  assert.deepEqual([...m.files.keys()], [`/s/turns/${ID}.json`]);
  assert.deepEqual(s.read(ID), { kind: "failed", at: 1000, startedAt: 400, failedAt: 1000 });
});

test("turn record: failedAt carries across later turns; a canceled turn counts as failed", () => {
  const s = createTurnStore(memFs().fs, "/s/turns");
  s.record(ID, "failed", 1000);
  s.record(ID, "completed", 2000, 2000);
  assert.deepEqual(s.read(ID), { kind: "completed", at: 2000, startedAt: 2000, failedAt: 1000 });
  s.record(ID, "canceled", 3000);
  assert.equal(s.read(ID)!.failedAt, 3000);
});

test("turn record: unreadable file reads as null; invalid ids are refused; forget deletes", () => {
  const m = memFs();
  const s = createTurnStore(m.fs, "/s/turns");
  m.files.set(`/s/turns/${ID}.json`, { data: "{not json" });
  assert.equal(s.read(ID), null);
  assert.throws(() => s.record("../x", "failed", 1));
  assert.equal(s.read("../x"), null);
  s.record(ID, "completed", 5);
  s.forget(ID);
  assert.equal(s.read(ID), null);
  s.forget(ID); // already gone: no throw
});

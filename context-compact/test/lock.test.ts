// Soft/repeat/lock decision logic and the lock marker. Run: npm test (node --test, no Paseo involved).
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildLockText,
  buildNudgeText,
  classifyPct,
  classifyTokens,
  contextPct,
  FRESH_NUDGE,
  lockEligible,
  lockVerdict,
  type LockStatus,
  safeTask,
  turnEligible,
  type NudgeState,
} from "../shared/decision.ts";
import { ContextCompactSettingsSchema, type ContextCompactSettings } from "../shared/settings.ts";
import { createLock, createLockController } from "../shared/lock.ts";
import type { HoldFs } from "../shared/hold.ts";

const mk = (over: Partial<ContextCompactSettings> = {}): ContextCompactSettings => ({
  ...ContextCompactSettingsSchema.parse({}),
  windowTokens: 1_000_000,
  compactPct: 60,
  softTokens: 160_000,
  hardTokens: 0,
  hardCeilingEnabled: true,
  hardCeilingTokens: 240_000,
  ...over,
});
const st = (level: 0 | 1 | 2 = 0, lastTokens = 0, turns = 0): NudgeState => ({ level, lastTokens, turns });

test("soft: below rearms, at the token limit fires, then skips", () => {
  const s = mk();
  assert.equal(classifyTokens(159_999, s, st()), "rearm");
  assert.equal(classifyTokens(160_000, s, st()), "soft");
  assert.equal(classifyTokens(170_000, s, st(1, 160_000)), "skip");
});

test("hardTokens fires the hard nudge once; percent fallback for the unset limit", () => {
  const s = mk({ hardTokens: 200_000, hardCeilingEnabled: false }); // lock off: the hard nudge is the one hard reminder
  assert.equal(classifyTokens(210_000, s, st(1)), "hard");
  assert.equal(classifyTokens(210_000, s, st(2)), "skip");
  // softTokens set, hardTokens unset: hard falls back to hardHandoffPct (75% of 1M = 750k, past compact 60% -> skip)
  assert.equal(classifyTokens(300_000, mk(), st(1)), "skip");
});

test("nothing at or over compactPct", () => {
  assert.equal(classifyTokens(600_000, mk(), st()), "skip");
});

test("repeat by tokens: re-sends soft after N more tokens, not before", () => {
  const s = mk({ softRepeatTokens: 20_000 });
  assert.equal(classifyTokens(179_999, s, st(1, 160_000)), "skip");
  assert.equal(classifyTokens(180_000, s, st(1, 160_000)), "soft");
});

test("repeat by turns: re-sends soft after N turn ends", () => {
  const s = mk({ softRepeatTurns: 3 });
  assert.equal(classifyTokens(170_000, s, st(1, 160_000, 2)), "skip");
  assert.equal(classifyTokens(170_000, s, st(1, 160_000, 3)), "soft");
});

test("repeat off (0) = once; no repeat after hard or at compact", () => {
  assert.equal(classifyTokens(500_000, mk(), st(1, 160_000, 99)), "skip");
  const s = mk({ softRepeatTokens: 1, softRepeatTurns: 1, hardTokens: 200_000, hardCeilingEnabled: false });
  assert.equal(classifyTokens(300_000, s, st(2, 200_000, 9)), "skip");
  assert.equal(classifyTokens(650_000, s, st(1, 160_000, 9)), "skip");
});

test("legacy percent-only settings: identical to classifyPct at every level", () => {
  const s = mk({ hardCeilingEnabled: false, softTokens: 0, hardTokens: 0, handoffPct: 50, hardHandoffPct: 75, compactPct: 95, windowTokens: 160_000 });
  for (const tokens of [0, 40_000, 79_000, 80_000, 100_000, 119_999, 120_000, 140_000, 152_000, 160_000])
    for (const level of [0, 1, 2] as const)
      assert.equal(classifyTokens(tokens, s, st(level)), classifyPct(contextPct(tokens, s.windowTokens), s, level), `${tokens}/${level}`);
});

const T0 = 1_000_000_000;
const LK: LockStatus = { status: "locked", startedMs: T0, turns: 1 };

test("lock: at the ceiling with the flag on locks; below does not", () => {
  const s = mk();
  assert.equal(lockVerdict(239_999, s, undefined, T0), "none");
  assert.equal(lockVerdict(240_000, s, undefined, T0), "lock");
});

test("lock directive on every turn while locked, even between soft and ceiling", () => {
  const s = mk();
  for (const t of [240_000, 250_000, 200_000, 160_000]) assert.equal(lockVerdict(t, s, LK, T0 + 1000), "lock-directive", String(t));
});

test("unlock below the soft limit (after clear or compaction)", () => {
  const s = mk();
  assert.equal(lockVerdict(159_999, s, LK, T0), "unlock");
  assert.equal(lockVerdict(5_000, s, LK, T0), "unlock");
  assert.equal(lockVerdict(5_000, s, undefined, T0), "none");
});

test("unlock threshold falls back to the percent soft limit, then the ceiling", () => {
  const pct = mk({ softTokens: 0, handoffPct: 10 }); // 100k
  assert.equal(lockVerdict(99_999, pct, LK, T0), "unlock");
  assert.equal(lockVerdict(100_000, pct, LK, T0), "lock-directive");
  const none = mk({ softTokens: 0, handoffPct: 0 });
  assert.equal(lockVerdict(239_999, none, LK, T0), "unlock");
});

test("flag off or no ceiling = no change; a stale lock is released", () => {
  const off = mk({ hardCeilingEnabled: false });
  assert.equal(lockVerdict(900_000, off, undefined, T0), "none");
  assert.equal(lockVerdict(900_000, off, LK, T0), "unlock");
  assert.equal(lockVerdict(900_000, mk({ hardCeilingTokens: 0 }), undefined, T0), "none");
  assert.equal(ContextCompactSettingsSchema.parse({}).hardCeilingEnabled, false);
  assert.equal(ContextCompactSettingsSchema.parse({}).lockMaxMinutes, 30);
  assert.equal(ContextCompactSettingsSchema.parse({}).lockMaxTurns, 10);
});

test("caps: time and turn limits expire the lock; expired stays quiet until context drops, then re-arms", () => {
  const s = mk({ lockMaxMinutes: 30, lockMaxTurns: 10 });
  assert.equal(lockVerdict(250_000, s, { ...LK, turns: 9 }, T0 + 29 * 60_000), "lock-directive");
  assert.equal(lockVerdict(250_000, s, { ...LK, turns: 10 }, T0 + 1000), "expire");
  assert.equal(lockVerdict(250_000, s, LK, T0 + 30 * 60_000), "expire");
  const ex: LockStatus = { ...LK, status: "expired" };
  assert.equal(lockVerdict(250_000, s, ex, T0 + 99 * 60_000), "none");
  assert.equal(lockVerdict(100_000, s, ex, T0), "unlock");
});

test("eligibility: top-level and label opt-in MM; workers and other providers untouched", () => {
  const s = mk();
  assert.equal(lockEligible(s, { provider: "claude" }, "completed"), true);
  assert.equal(lockEligible(s, { provider: "claude", parentAgentId: "p", labels: { "studio.role": "mm" } }, "completed"), true);
  assert.equal(lockEligible(s, { provider: "claude", parentAgentId: "p", labels: { "studio.role": "worker" } }, "completed"), false);
  assert.equal(lockEligible(s, { provider: "claude", parentAgentId: "p" }, "completed"), false);
  assert.equal(lockEligible(s, { provider: "codex" }, "completed"), false);
  assert.equal(lockEligible(s, { provider: "claude" }, "failed"), false);
  assert.equal(lockEligible(mk({ hardCeilingEnabled: false }), { provider: "claude" }, "completed"), false);
  assert.equal(lockEligible(mk({ enabled: false }), { provider: "claude" }, "completed"), false);
});

test("turnEligible: softTokens alone enables nudges; handoffPct 0 and softTokens 0 disables", () => {
  const a = { provider: "claude" };
  assert.equal(turnEligible(mk({ handoffPct: 0 }), a, "completed"), true);
  assert.equal(turnEligible(mk({ handoffPct: 0, softTokens: 0 }), a, "completed"), false);
  assert.equal(turnEligible(mk({ handoffPct: 50, softTokens: 0 }), a, "completed"), true);
});

test("lock text: substitutions, prefix, stow and no-stow variants", () => {
  const s = mk();
  const i = { tokens: 250_000, orchDir: "/h/.cache/orch/t1", task: "t1", parent: "abc", stow: true, minutes: 30 };
  const t = buildLockText(s, i);
  assert.ok(t.startsWith("[context-compact] LOCKED"));
  assert.ok(t.includes("250,000") && t.includes("240,000") && t.includes("/h/.cache/orch/t1") && t.includes("stow_handoff"));
  assert.ok(!/\{\w+\}/.test(t));
  assert.ok(t.includes("auto-releases in 30 min"));
  const n = buildLockText(s, { ...i, stow: false });
  assert.ok(n.includes("(abc)") && !n.includes("stow_handoff"));
  assert.ok(buildLockText(s, { ...i, stow: false, parent: null }).includes("(the user)"));
});

test("soft nudge text gets {tokens}", () => {
  const s = mk({ handoffPrompt: "at {tokens} ({pct}%)" });
  assert.equal(buildNudgeText(s, 17, "soft", 170_000), "[context-compact] at 170,000 (17%)");
});

test("safeTask accepts plain slugs only", () => {
  assert.equal(safeTask("context-compact-ceiling"), "context-compact-ceiling");
  for (const bad of ["", "..", "../x", "a/b", "/abs", ".hidden", "a b", null, undefined, 3]) assert.equal(safeTask(bad), null, String(bad));
});

// ---- marker ----

function memFs() {
  const files = new Map<string, { data: string; mode?: number }>();
  const dirs: { dir: string; mode: number }[] = [];
  const fs: HoldFs = {
    mkdirSync: (dir, o) => void dirs.push({ dir, mode: o.mode }),
    writeFileSync: (f, data, o) => void files.set(f, { data, mode: o.mode }),
    renameSync: (a, b) => {
      files.set(b, files.get(a)!);
      files.delete(a);
    },
    readFileSync: (f) => {
      const x = files.get(f);
      if (!x) throw new Error("ENOENT");
      return x.data;
    },
    readdirSync: (d) => {
      const out = [...files.keys()].filter((k) => k.startsWith(`${d}/`)).map((k) => k.slice(d.length + 1));
      if (!out.length) throw new Error("ENOENT");
      return out;
    },
    unlinkSync: (f) => {
      if (!files.delete(f)) throw new Error("ENOENT");
    },
  };
  return { fs, files, dirs };
}
const ID = "aaaaaaaa-1111-2222-3333-444444444444";
const ID2 = "bbbbbbbb-1111-2222-3333-444444444444";
const info = { task: "t1", orchDir: "/h/.cache/orch/t1", stow: true, parent: null };
const MK = { epoch: 5000, expires: 6800, ...info };

test("marker: exact schema, modes, atomic rename", () => {
  const { fs, files, dirs } = memFs();
  const lock = createLock(fs, "/s/lock", () => 0);
  lock.write(ID, MK);
  const f = files.get(`/s/lock/${ID}.json`)!;
  assert.deepEqual(JSON.parse(f.data), { epoch: 5000, expires: 6800, task: "t1", orchDir: "/h/.cache/orch/t1", stow: true, parent: null });
  assert.deepEqual(Object.keys(JSON.parse(f.data)).sort(), ["epoch", "expires", "orchDir", "parent", "stow", "task"]);
  assert.equal(f.mode, 0o600);
  assert.deepEqual(dirs[0], { dir: "/s/lock", mode: 0o700 });
  assert.equal([...files.keys()].some((k) => k.includes(".tmp.")), false);
});

test("marker: invalid agent id is rejected and never touches a path", () => {
  const { fs, files } = memFs();
  const lock = createLock(fs, "/s/lock", () => 0);
  for (const bad of ["../x", "a/b", "", "x"]) {
    assert.throws(() => lock.write(bad, MK));
    lock.remove(bad);
    assert.equal(lock.read(bad), null);
  }
  assert.equal(files.size, 0);
});

test("marker: remove deletes it; removing a missing one is fine", () => {
  const { fs } = memFs();
  const lock = createLock(fs, "/s/lock", () => 0);
  lock.write(ID, MK);
  lock.remove(ID);
  assert.equal(lock.read(ID), null);
  lock.remove(ID);
});

// ---- controller: lifecycle and every fail-open mode ----

function world(over: Partial<ContextCompactSettings> = {}, fsWrap: (fs: HoldFs) => HoldFs = (f) => f) {
  const m = memFs();
  const t = { now: T0 };
  const logs: string[] = [];
  const lock = createLock(fsWrap(m.fs), "/s/lock", () => t.now);
  const ctl = createLockController(lock, () => t.now, (x) => logs.push(x));
  const s = mk(over);
  return { ...m, t, logs, lock, ctl, s };
}
const turn = (w: ReturnType<typeof world>, tokens: number | null, id = ID) => w.ctl.turn(id, tokens, w.s, info);

test("lifecycle: lock writes marker (epoch = start, expires = start + cap) and directs every turn; unlock removes it", () => {
  const w = world();
  const a = turn(w, 250_000);
  assert.deepEqual([a.action, a.directive, a.minutes], ["lock", true, 30]);
  assert.deepEqual(w.lock.read(ID), { epoch: T0 / 1000, expires: T0 / 1000 + 1800, ...info });
  w.t.now += 120_000;
  const b = turn(w, 251_000);
  assert.deepEqual([b.action, b.directive, b.minutes], ["lock-directive", true, 28]);
  assert.equal(w.lock.read(ID)!.epoch, T0 / 1000, "epoch stays the lock start");
  assert.equal(w.lock.read(ID)!.expires, T0 / 1000 + 1800, "expires does not slide");
  const c = turn(w, 10_000);
  assert.deepEqual([c.action, c.directive], ["unlock", false]);
  assert.equal(w.lock.read(ID), null);
  assert.equal(w.ctl.status.size, 0);
});

test("ineligible/flag off and no state: no marker, nothing sent", () => {
  const w = world({ hardCeilingEnabled: false });
  const r = turn(w, 900_000);
  assert.deepEqual([r.action, r.directive], ["none", false]);
  assert.equal(w.files.size, 0);
});

test("fail open: marker write throws -> logged, directive still sent, no throw", () => {
  const w = world({}, (fs) => ({ ...fs, writeFileSync: () => { throw new Error("EACCES: disk full"); } }));
  const r = turn(w, 250_000);
  assert.deepEqual([r.action, r.directive], ["lock", true]);
  assert.ok(w.logs.some((l) => l.includes("not written") && l.includes("EACCES")));
  const r2 = turn(w, 250_000);
  assert.equal(r2.directive, true);
});

test("fail open: marker delete throws -> logged, state still released, no throw", () => {
  let broken = false;
  const w = world({}, (fs) => ({ ...fs, unlinkSync: (f: string) => { if (broken) throw Object.assign(new Error("EPERM"), { code: "EPERM" }); return fs.unlinkSync(f); } }));
  turn(w, 250_000);
  broken = true;
  const r = turn(w, 10_000);
  assert.equal(r.action, "unlock");
  assert.equal(w.ctl.status.size, 0);
  assert.ok(w.logs.some((l) => l.includes("not deleted") && l.includes("EPERM")));
  w.ctl.forget(ID, "archived"); // does not throw either
  assert.doesNotThrow(() => w.ctl.releaseAll("x"));
});

test("fail open: token count unreadable -> no lock action, nothing changes", () => {
  const w = world();
  turn(w, 250_000);
  const before = JSON.stringify([...w.ctl.status]);
  const r = turn(w, null);
  assert.deepEqual([r.action, r.directive], ["none", false]);
  assert.equal(JSON.stringify([...w.ctl.status]), before);
  assert.equal(turn(w, Number.NaN).directive, false);
  const fresh = world();
  assert.equal(turn(fresh, null).directive, false);
  assert.equal(fresh.files.size, 0);
});

test("fail open: time cap deletes the marker and stops locking; plain reminders until context drops, then re-arm", () => {
  const w = world({ lockMaxMinutes: 30 });
  turn(w, 250_000);
  w.t.now += 30 * 60_000;
  const r = turn(w, 250_000);
  assert.deepEqual([r.action, r.directive], ["expire", false]);
  assert.equal(w.lock.read(ID), null);
  assert.equal(turn(w, 260_000).action, "none"); // stays released while over the soft limit
  assert.equal(w.lock.read(ID), null);
  assert.equal(turn(w, 5_000).action, "unlock"); // drops under soft: re-armed
  assert.equal(turn(w, 250_000).action, "lock"); // can lock again
});

test("fail open: turn cap deletes the marker and stops locking", () => {
  const w = world({ lockMaxTurns: 3 });
  assert.equal(turn(w, 250_000).action, "lock");
  assert.equal(turn(w, 250_000).action, "lock-directive");
  assert.equal(turn(w, 250_000).action, "lock-directive");
  const r = turn(w, 250_000);
  assert.deepEqual([r.action, r.directive], ["expire", false]);
  assert.equal(w.lock.read(ID), null);
});

test("fail open: time cap releases from the poll even when no turn ends", () => {
  const w = world({ lockMaxMinutes: 5 });
  turn(w, 250_000);
  w.t.now += 4 * 60_000;
  assert.deepEqual(w.ctl.expireDue(w.s), []);
  w.t.now += 60_000;
  assert.deepEqual(w.ctl.expireDue(w.s), [ID]);
  assert.equal(w.lock.read(ID), null);
});

test("settings change releases ALL markers; the first sync only records", () => {
  const w = world();
  turn(w, 250_000, ID);
  turn(w, 250_000, ID2);
  assert.equal(w.ctl.sync(w.s), false);
  assert.equal(w.lock.list().length, 2);
  assert.equal(w.ctl.sync({ ...w.s, lockMaxTurns: 99 }), true);
  assert.deepEqual(w.lock.list(), []);
  assert.equal(w.ctl.status.size, 0);
});

test("flag off releases ALL markers", () => {
  const w = world();
  turn(w, 250_000, ID);
  turn(w, 250_000, ID2);
  w.ctl.sync(w.s);
  assert.equal(w.ctl.sync({ ...w.s, hardCeilingEnabled: false }), true);
  assert.deepEqual(w.lock.list(), []);
  assert.equal(w.ctl.status.size, 0);
});

test("plugin restart clears stale markers (including junk files)", () => {
  const w = world();
  w.lock.write(ID, MK);
  w.lock.write(ID2, MK);
  w.files.set("/s/lock/leftover.tmp.9", { data: "{" });
  w.files.set(`/s/lock/${ID}.bad`, { data: "x" });
  const fresh = createLockController(w.lock, () => T0, () => {});
  fresh.start();
  assert.deepEqual(w.lock.list(), []);
  assert.equal([...w.files.keys()].length, 0);
});

test("restart with an undeletable marker does not throw (hook ignores it once expired)", () => {
  const w = world({}, (fs) => ({ ...fs, unlinkSync: () => { throw Object.assign(new Error("EPERM"), { code: "EPERM" }); } }));
  w.lock.write(ID, MK);
  assert.doesNotThrow(() => w.ctl.start());
  assert.ok(w.logs.some((l) => l.includes("not deleted")));
});

test("FRESH_NUDGE is level 0", () => {
  assert.deepEqual(FRESH_NUDGE, st());
});

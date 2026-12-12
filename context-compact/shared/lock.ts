// Lock markers for the hard-ceiling LOCK. A separate PreToolUse hook (outside this plugin) reads them and denies every
// tool call except writing/reading under orchDir and stow_handoff. FAIL OPEN: the reminder directive is the floor and
// enforcement is best-effort on top. Contract (the hook depends on it exactly):
//   <state>/paseo-plugins/context-compact/lock/<agentId>.json   (dir mode 0700, file 0600, atomic rename)
//   {epoch: <seconds: lock START, constant while locked>, expires: <seconds: epoch + lockMaxMinutes*60>,
//    task: <string|null>, orchDir: <absolute path: ~/.cache/orch/<task> with a studio.task label, else ~/.cache/orch>,
//    stow: <boolean: stow_handoff is available to this agent>, parent: <parent agent id|null>}
// The hook ignores a marker that is unreadable, malformed or past `expires`. The plugin owns the whole dir: it deletes
// every marker at start, on a settings change and when the ceiling flag turns off.
// Pure helpers over an injected fs (same shape as hold.ts); nothing here talks to an agent.

import { isValidAgentId } from "./stow.ts";
import type { HoldFs } from "./hold.ts";
import { lockVerdict, type LockStatus } from "./decision.ts";
import type { ContextCompactSettings } from "./settings.ts";

export interface LockMarker {
  epoch: number;
  expires: number;
  task: string | null;
  orchDir: string;
  stow: boolean;
  parent: string | null;
}

export type LockFs = HoldFs;

const isEnoent = (e: unknown): boolean => (e as { code?: string })?.code === "ENOENT" || /ENOENT/.test(String((e as Error)?.message ?? e));

export function createLock(fs: LockFs, dir: string, now: () => number) {
  const file = (id: string) => `${dir}/${id}.json`;
  const read = (id: string): LockMarker | null => {
    if (!isValidAgentId(id)) return null;
    try {
      const m = JSON.parse(fs.readFileSync(file(id), "utf8"));
      if (m && typeof m === "object" && typeof m.epoch === "number" && typeof m.expires === "number" && typeof m.orchDir === "string") return m as LockMarker;
    } catch {
      /* missing or unreadable */
    }
    return null;
  };
  /** Every id with a marker file. Files that are not `<valid id>.json` (tmp leftovers, junk) are removed best-effort. */
  const list = (): string[] => {
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return [];
    }
    const ids: string[] = [];
    for (const n of names) {
      const id = n.endsWith(".json") ? n.slice(0, -5) : "";
      if (isValidAgentId(id)) ids.push(id);
      else {
        try {
          fs.unlinkSync(`${dir}/${n}`);
        } catch {
          /* best effort */
        }
      }
    }
    return ids;
  };
  return {
    dir,
    read,
    list,
    /** Write the marker atomically. Throws when the id is invalid or the file cannot be written. */
    write(id: string, m: LockMarker): LockMarker {
      if (!isValidAgentId(id)) throw new Error("invalid agent id");
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const f = file(id);
      const tmp = `${f}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(m), { mode: 0o600 });
      fs.renameSync(tmp, f);
      return m;
    },
    /** Delete the marker. A missing one is fine; any other failure (permissions, disk) throws. */
    remove(id: string): void {
      if (!isValidAgentId(id)) return;
      try {
        fs.unlinkSync(file(id));
      } catch (e) {
        if (!isEnoent(e)) throw e;
      }
    },
  };
}

export interface LockInfo {
  task: string | null;
  orchDir: string;
  stow: boolean;
  parent: string | null;
}

export type LockOutcome = {
  /** Send the lock directive now (marker failures never turn this off). */
  directive: boolean;
  minutes: number;
  action: "lock" | "lock-directive" | "expire" | "unlock" | "none";
};

/**
 * The lock state machine: per-agent status (locked / expired), marker writes and deletes. Every marker error is caught
 * and logged; none can throw out of `turn`, `releaseAll` or `forget`, and none can suppress the directive.
 */
export function createLockController(lock: ReturnType<typeof createLock>, now: () => number, log: (m: string) => void) {
  const status = new Map<string, LockStatus>();
  let signature: string | null = null;
  const tryRemove = (id: string): boolean => {
    try {
      lock.remove(id);
      return true;
    } catch (error) {
      log(`${id.slice(0, 8)} lock marker not deleted (the hook ignores it once it expires): ${(error as Error)?.message ?? error}`);
      return false;
    }
  };
  const releaseAll = (why: string): number => {
    const ids = new Set([...lock.list(), ...status.keys()]);
    status.clear();
    for (const id of ids) tryRemove(id);
    if (ids.size > 0) log(`all lock markers released (${ids.size}): ${why}`);
    return ids.size;
  };
  return {
    status,
    releaseAll,
    /** Plugin start: the plugin owns the dir, so every marker left by an earlier run goes. */
    start: () => releaseAll("plugin start"),
    /** A settings change, or the ceiling flag off, releases every lock at once. Returns true when it released. */
    sync(s: ContextCompactSettings): boolean {
      const sig = JSON.stringify(s);
      const changed = signature !== null && sig !== signature;
      signature = sig;
      if (changed) {
        releaseAll("settings changed");
        return true;
      }
      if (!s.hardCeilingEnabled && (status.size > 0 || lock.list().length > 0)) {
        releaseAll("hard ceiling disabled");
        return true;
      }
      return false;
    },
    /** Agent archived/closed, or its stow was delivered (context cleared): lock gone. */
    forget(id: string, why: string): void {
      const was = status.delete(id);
      const removed = tryRemove(id);
      if (was) log(`${id.slice(0, 8)} unlocked: ${why}${removed ? "" : " (marker delete failed)"}`);
    },
    /** Poll: a locked agent past its time cap releases even when no turn ends. */
    expireDue(s: ContextCompactSettings): string[] {
      const out: string[] = [];
      for (const [id, st] of status) {
        if (st.status === "locked" && now() - st.startedMs >= s.lockMaxMinutes * 60_000) {
          status.set(id, { ...st, status: "expired" });
          tryRemove(id);
          log(`${id.slice(0, 8)} lock expired after ${s.lockMaxMinutes} min; plain reminders only until context drops`);
          out.push(id);
        }
      }
      return out;
    },
    /**
     * An eligible turn end. `tokens` null (count unreadable) = no lock action at all. Returns what to send; the caller
     * sends the directive when `directive` is true and falls through to the plain nudges otherwise.
     */
    turn(id: string, tokens: number | null, s: ContextCompactSettings, info: LockInfo): LockOutcome {
      const nope: LockOutcome = { directive: false, minutes: 0, action: "none" };
      if (tokens === null || !Number.isFinite(tokens)) return nope;
      const nowMs = now();
      const cur = status.get(id);
      const action = lockVerdict(tokens, s, cur, nowMs);
      if (action === "unlock") {
        status.delete(id);
        if (cur) {
          tryRemove(id);
          log(`${id.slice(0, 8)} unlocked: ${tokens} tokens`);
        }
        return { ...nope, action };
      }
      if (action === "expire") {
        status.set(id, { ...cur!, status: "expired" });
        tryRemove(id);
        log(`${id.slice(0, 8)} lock expired (cap reached); plain reminders only until context drops`);
        return { ...nope, action };
      }
      if (action === "lock" || action === "lock-directive") {
        const startedMs = action === "lock" ? nowMs : cur!.startedMs;
        const turns = action === "lock" ? 1 : cur!.turns + 1;
        status.set(id, { status: "locked", startedMs, turns });
        const expiresMs = startedMs + s.lockMaxMinutes * 60_000;
        try {
          lock.write(id, { epoch: startedMs / 1000, expires: expiresMs / 1000, ...info });
        } catch (error) {
          log(`${id.slice(0, 8)} lock marker not written (fail open: directive still sent): ${(error as Error)?.message ?? error}`);
        }
        return { directive: true, minutes: Math.max(1, Math.ceil((expiresMs - nowMs) / 60_000)), action };
      }
      return nope;
    },
  };
}

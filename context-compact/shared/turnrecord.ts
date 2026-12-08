// Per-agent record of the last turn's outcome: <dir>/<agentId>.json {kind, at, startedAt?, failedAt?}.
// Used to pick the start of the held-message recovery window (see recoverySinceMs), and as failover evidence for the
// clear-first decision: a failed turn under FAILOVER_TURN_MAX_AGE_MS old (shared/hold.ts). Pure helpers over an
// injected fs (shared/ imports no Node modules).

import { isValidAgentId } from "./stow.ts";
import type { HoldFs } from "./hold.ts";

export interface TurnRecord {
  kind: string;
  /** Epoch ms the turn ended. */
  at: number;
  /** Epoch ms the turn started (agent.turn_started), when it was seen. */
  startedAt?: number;
  /** Epoch ms of the most recent failed or canceled turn, carried forward across later turns (an instant completed
   *  turn must not hide the failure that came before it). */
  failedAt?: number;
}

/** A message sent this long before the arm is still looked for when no failed turn is on record. */
export const RECOVERY_LOOKBACK_MS = 10 * 60 * 1000;
/** A failed-turn time older than this before the arm is not trusted as the window start. */
export const RECOVERY_FAILED_MAX_AGE_MS = 30 * 60 * 1000;

/**
 * Where the timeline recovery window starts: the last failed/canceled turn's end time when it is newer than
 * (arm - 30 min), else (arm - 10 min).
 */
export function recoverySinceMs(failedAt: number | undefined, armMs: number): number {
  if (typeof failedAt === "number" && Number.isFinite(failedAt) && failedAt > armMs - RECOVERY_FAILED_MAX_AGE_MS) return failedAt;
  return armMs - RECOVERY_LOOKBACK_MS;
}

export function createTurnStore(fs: HoldFs, dir: string) {
  const file = (id: string) => `${dir}/${id}.json`;
  const read = (id: string): TurnRecord | null => {
    if (!isValidAgentId(id)) return null;
    try {
      const r = JSON.parse(fs.readFileSync(file(id), "utf8"));
      if (r && typeof r === "object" && typeof r.kind === "string" && typeof r.at === "number") return r as TurnRecord;
    } catch {
      /* missing or unreadable */
    }
    return null;
  };
  return {
    dir,
    read,
    /** Record a turn end. Atomic (tmp + rename), file 0600, dir 0700. Throws when it cannot be written. */
    record(id: string, kind: string, at: number, startedAt?: number): TurnRecord {
      if (!isValidAgentId(id)) throw new Error("invalid agent id");
      const failed = kind === "failed" || kind === "canceled";
      const failedAt = failed ? at : read(id)?.failedAt;
      const rec: TurnRecord = { kind, at };
      if (typeof startedAt === "number") rec.startedAt = startedAt;
      if (typeof failedAt === "number") rec.failedAt = failedAt;
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tmp = `${file(id)}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(rec), { mode: 0o600 });
      fs.renameSync(tmp, file(id));
      return rec;
    },
    forget(id: string) {
      if (!isValidAgentId(id)) return;
      try {
        fs.unlinkSync(file(id));
      } catch {
        /* already gone */
      }
    },
  };
}

export type TurnStore = ReturnType<typeof createTurnStore>;

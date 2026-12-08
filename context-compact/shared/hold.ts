// Prompt-hold files shared with the managed UserPromptSubmit hook (see the hook's header for the contract):
//   <dir>/<id>.json   {epoch (s), nonce, state: "armed"|"failed", reason?, attempts?, maxAttempts?}
//   <dir>/<id>.stash  JSONL {at, sender, text}, written by the hook (mode 0600)
//   <dir>/<id>.retry  {epoch}, written by the hook when a failed marker has attempts left
// Pure helpers over an injected fs. Plain code only; nothing here talks to an agent.

import { isValidAgentId } from "./stow.ts";

export const HOLD_MAX_ATTEMPTS = 3;
/** The hook turns an armed marker older than this into "failed"; the plugin's poll does the same. */
export const HOLD_STALE_MS = 10 * 60 * 1000;
export const HOLD_MIN_RETRY_GAP_MS = 60 * 1000;

export interface HoldFs {
  mkdirSync(dir: string, o: { recursive: true; mode: number }): unknown;
  writeFileSync(file: string, data: string, o: { mode: number }): unknown;
  renameSync(a: string, b: string): unknown;
  readFileSync(file: string, enc: "utf8"): string;
  readdirSync(dir: string): string[];
  unlinkSync(file: string): unknown;
}

export interface HoldMarker {
  epoch: number;
  nonce: string;
  state: "armed" | "failed";
  reason?: string;
  attempts?: number;
  maxAttempts?: number;
}

export interface HeldMessage {
  at: number;
  sender: string;
  text: string;
  /** Where the seed builder got it: the hook's stash, or the Paseo timeline (never stashed). Set by mergeHeld. */
  source?: "stash" | "timeline";
}

/** A failed/canceled turn at most this old counts as failover evidence when the status already reads idle. */
export const FAILOVER_TURN_MAX_AGE_MS = 5 * 60 * 1000;

/** A CLI account-limit notice (copied in resume-guard/shared/decision.ts; plugins do not share code). */
const LIMIT_NOTICE = /\byou['\u2019]ve (?:hit|reached) your [^\n]{0,60}?limit\b|\busage limit has been reached\b/i;
export const hasLimitNotice = (text: unknown): boolean => typeof text === "string" && LIMIT_NOTICE.test(text);

/**
 * Does an open go into the clear-and-seed path (and so arm the hold first)? Only a ZeroSub failover reload does:
 * Claude, interactive, rotationSeed on, reason "refresh", AND failover evidence:
 *   - status "error", or the agent's lastError is a CLI limit notice (any context size); or
 *   - a failed turn within FAILOVER_TURN_MAX_AGE_MS (the status race: a send that beats the reload makes an errored
 *     agent read "idle") with a recorded context above the threshold, or no usable count.
 * A "resume" (daemon restart), a plugin reload, a model switch or any other routine refresh never clears and never
 * holds prompts. Unknown usage on its own is not evidence.
 */
export function shouldClearFirst(i: {
  rotationSeed: boolean;
  provider: string;
  purpose: string;
  reason: string;
  status: string | undefined;
  contextTokens: number | undefined;
  thresholdTokens: number;
  limitNotice?: boolean;
  recentFailedTurn?: boolean;
}): boolean {
  if (!i.rotationSeed || i.provider !== "claude" || i.purpose !== "interactive") return false;
  if (i.reason !== "refresh") return false;
  if (i.status === "error" || i.limitNotice === true) return true;
  if (i.recentFailedTurn !== true) return false;
  const t = i.contextTokens;
  return typeof t !== "number" || !Number.isFinite(t) || t > i.thresholdTokens;
}

/**
 * Cross-plugin contract (resume-guard copies this check; plugins do not share code): for an agent that needs a
 * clear-first open, the marker file `<state>/paseo-plugins/context-compact/hold/<agentId>.json` exists with
 * state "armed" BEFORE context-compact's agent.open.before returns. If the marker cannot be written, that hook throws
 * and the open is refused, so "armed marker present" is a sound proof that a clear-first refresh is under way.
 * `json` is the parsed file content.
 */
export function isArmedMarker(json: unknown): boolean {
  const m = json as { state?: unknown; nonce?: unknown } | null;
  return !!m && typeof m === "object" && m.state === "armed" && typeof m.nonce === "string" && m.nonce.length > 0;
}

/** Paseo's envelope tag on a delivered prompt (the managed hook strips the same pattern before stashing). */
export const PASEO_TAG_RE = /<paseo-message\s(?=[^>]*\bkind=")[^>]*?\/>|<paseo-message\s(?=[^>]*\bkind=")[^>]*>.*?<\/paseo-message>/gs;

/** The prompt body with every Paseo envelope tag removed, trimmed. A tag-only prompt becomes "". */
export function stripPaseoTag(text: string): string {
  return text.replace(PASEO_TAG_RE, "").trim();
}

/** The sending agent's id from a Paseo envelope tag (`source-agent-id="..."`), or undefined (a user prompt). */
export function paseoTagSender(text: string): string | undefined {
  for (const m of text.matchAll(PASEO_TAG_RE)) {
    const id = /\bsource-agent-id="([^"]+)"/.exec(m[0])?.[1];
    if (id) return id;
  }
  return undefined;
}

/** 128 random bits as hex, from the Web Crypto global (shared/ may not import Node modules). */
export const newNonce = () =>
  Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");

export function createHold(fs: HoldFs, dir: string, now: () => number, makeNonce: () => string = newNonce) {
  const path = (id: string, ext: string) => `${dir}/${id}.${ext}`;
  const unlink = (f: string) => {
    try {
      fs.unlinkSync(f);
    } catch {
      /* already gone */
    }
  };
  const atomic = (file: string, data: unknown) => {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
    fs.renameSync(tmp, file);
  };
  const read = (id: string): HoldMarker | null => {
    if (!isValidAgentId(id)) return null;
    try {
      const m = JSON.parse(fs.readFileSync(path(id, "json"), "utf8"));
      if (m && typeof m === "object" && (m.state === "armed" || m.state === "failed") && typeof m.nonce === "string") return m as HoldMarker;
    } catch {
      /* missing or unreadable */
    }
    return null;
  };
  return {
    dir,
    read,
    /** Arm (or re-arm, resetting attempts) before the session launches. Throws when the file cannot be written. */
    arm(id: string): HoldMarker {
      if (!isValidAgentId(id)) throw new Error("invalid agent id");
      const m: HoldMarker = { epoch: now() / 1000, nonce: makeNonce(), state: "armed", attempts: 0, maxAttempts: HOLD_MAX_ATTEMPTS };
      atomic(path(id, "json"), m);
      return m;
    },
    /** Back to armed for a retry: same nonce, fresh epoch, attempts kept. */
    rearm(id: string): HoldMarker | null {
      const m = read(id);
      if (!m) return null;
      const next: HoldMarker = { ...m, state: "armed", epoch: now() / 1000 };
      delete next.reason;
      atomic(path(id, "json"), next);
      return next;
    },
    /** Failed with a plain reason, attempts + 1. The marker is never deleted on failure. No marker: nothing to do. */
    fail(id: string, reason: string, countAttempt = true): HoldMarker | null {
      const m = read(id);
      if (!m) return null;
      const next: HoldMarker = {
        ...m,
        state: "failed",
        reason,
        epoch: now() / 1000,
        attempts: (m.attempts ?? 0) + (countAttempt ? 1 : 0),
        maxAttempts: m.maxAttempts ?? HOLD_MAX_ATTEMPTS,
      };
      atomic(path(id, "json"), next);
      return next;
    },
    readStash(id: string): HeldMessage[] {
      let raw = "";
      try {
        raw = fs.readFileSync(path(id, "stash"), "utf8");
      } catch {
        return [];
      }
      const out: HeldMessage[] = [];
      for (const line of raw.split("\n")) {
        if (!line.trim()) continue;
        try {
          const e = JSON.parse(line);
          if (typeof e?.text === "string") out.push({ at: Number(e.at) || 0, sender: typeof e.sender === "string" ? e.sender : "user", text: e.text });
        } catch {
          /* a torn line */
        }
      }
      return out;
    },
    hasRetry: (id: string) => {
      try {
        fs.readFileSync(path(id, "retry"), "utf8");
        return true;
      } catch {
        return false;
      }
    },
    removeRetry: (id: string) => unlink(path(id, "retry")),
    /** Seed sent: the marker goes (new prompts pass the hook again); the stash stays for the post-seed re-read. */
    release(id: string) {
      unlink(path(id, "json"));
    },
    /** Success or archive: marker, stash and retry all go. */
    clearAll(id: string) {
      for (const ext of ["json", "stash", "retry"]) unlink(path(id, ext));
    },
    /** Agent ids that currently have a retry request file. */
    retryRequests(): string[] {
      try {
        return fs.readdirSync(dir).filter((n) => n.endsWith(".retry")).map((n) => n.slice(0, -6)).filter(isValidAgentId);
      } catch {
        return [];
      }
    },
    markerIds(): string[] {
      try {
        return fs.readdirSync(dir).filter((n) => n.endsWith(".json")).map((n) => n.slice(0, -5)).filter(isValidAgentId);
      } catch {
        return [];
      }
    },
  };
}

export type Hold = ReturnType<typeof createHold>;

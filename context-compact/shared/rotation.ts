// Pure rotation-seed logic (no Paseo imports). After a ZeroSub failover reload lands, the plugin /clears the agent
// in place and sends it a seed: its last stowed handoff plus a capped delta of the session transcript since the last
// /clear. Everything that touches the world (send, status, transcript, fs, clock) is injected so tests run with fakes.

import type { StowFs } from "./stow.ts";
import { isValidAgentId } from "./stow.ts";
import type { HandoffContext } from "./handoff.ts";
import { recoverySinceMs } from "./turnrecord.ts";
import { createHold, HOLD_MAX_ATTEMPTS, HOLD_MIN_RETRY_GAP_MS, HOLD_STALE_MS, paseoTagSender, stripPaseoTag, type HeldMessage, type Hold } from "./hold.ts";

export const SEED_CAP_CHARS = 40_000;
export const TOOL_RESULT_CAP = 500;
export const TOOL_INPUT_CAP = 300;
export const LOOP_GUARD_MS = 10 * 60 * 1000;
/** While deferred by the loop guard the armed marker's epoch is refreshed this often (inside the 10 min stale limit). */
export const DEFER_REARM_MS = 4 * 60 * 1000;
/** A seed attempt that has not finished after this long is treated as dead, so "inflight" cannot wedge an agent. */
export const INFLIGHT_MAX_MS = 20 * 60 * 1000;
export const DELTA_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const HANDOFF_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const READ_PIECE = "20k";

export interface DeltaResult {
  text: string;
  rows: number;
  /** True when a /clear marker row was found (delta starts after it); false = whole readable transcript. */
  markerFound: boolean;
}

const cap = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}… [+${s.length - n} chars cut]` : s);
const CLEAR_MARKER = "<command-name>/clear</command-name>";
/** A /clear row may carry a timestamp a little earlier than our own send clock; allow this much slack. */
export const CLEAR_SLACK_MS = 1000;
export const CLEAR_CONFIRM_TIMEOUT_MS = 20_000;
export const CLEAR_CONFIRM_POLL_MS = 250;
export const PRE_CLEAR_IDLE_TIMEOUT_MS = 120_000;
/** Before /clear: idle AND an unchanged transcript row count for this long (a prompt Paseo is still delivering). */
export const PRE_CLEAR_SETTLE_MS = 1500;
export const PRE_CLEAR_SETTLE_POLL_MS = 250;
/** Bound on the Paseo timeline read for held-message recovery; on timeout the stash alone is used. */
export const TIMELINE_READ_TIMEOUT_MS = 5000;
export const ENVELOPE_NOTE =
  "A trailing <paseo-message .../> tag is only Paseo's metadata for this whole message: it has no text of its own and is not a separate or empty message. " +
  "Any user messages for you are the lines under \"Messages received while the context was refreshed\" (when that section is present). " +
  "If the text of a message received while the context was refreshed is repeated after that section, it is the same message: answer it once.";
/** First line of every seed we send ("[context-compact seed <nonce>]"); delta rows that start with it are earlier seeds. */
export const SEED_HEADER = "[context-compact seed ";

/** Non-empty lines of a transcript (a cheap row count for the settle gate). */
export const transcriptRowCount = (jsonl: string | null) => (jsonl ? jsonl.split("\n").filter((l) => l.trim() !== "").length : 0);

/**
 * Timeline entries (Paseo `timeline.refetch`, canonical projection: `{item: {type, text}, timestamp: ISO string}`) to
 * the user messages stamped at or after `sinceMs`. Text is returned raw (envelope tag included); the caller filters.
 */
export function timelineUserMessages(entries: readonly any[], sinceMs: number): HeldMessage[] {
  const out: HeldMessage[] = [];
  for (const e of entries) {
    const item = e?.item;
    if (item?.type !== "user_message" || typeof item.text !== "string") continue;
    const at = typeof e.timestamp === "string" ? Date.parse(e.timestamp) : typeof e.timestamp === "number" ? e.timestamp : NaN;
    if (!Number.isFinite(at) || at < sinceMs) continue;
    out.push({ at, sender: paseoTagSender(item.text) ?? "user", text: item.text });
  }
  return out;
}

/**
 * Timeline user messages stamped at or after `sinceMs` that NO assistant item follows (entries are in timeline order,
 * oldest first). A message that got an answer is part of the delta, not a held one. Text is raw (tag included).
 */
export function timelineUnansweredUserMessages(entries: readonly any[], sinceMs: number): HeldMessage[] {
  let pending: HeldMessage[] = [];
  for (const e of entries) {
    const item = e?.item;
    if (typeof item?.type === "string" && item.type.startsWith("assistant")) {
      pending = [];
      continue;
    }
    if (item?.type !== "user_message" || typeof item.text !== "string") continue;
    const at = typeof e.timestamp === "string" ? Date.parse(e.timestamp) : typeof e.timestamp === "number" ? e.timestamp : NaN;
    if (!Number.isFinite(at) || at < sinceMs) continue;
    pending.push({ at, sender: paseoTagSender(item.text) ?? "user", text: item.text });
  }
  return pending;
}

/**
 * Held messages for the seed: the stash, plus timeline user messages the hook never stashed (a prompt dropped by the
 * /clear race). Timeline rows that are "/clear", carry the nonce (a seed), or are empty after the tag is stripped are
 * skipped; de-dup is by stripped text.
 */
export function mergeHeld(stash: HeldMessage[], timeline: HeldMessage[], nonce: string | undefined): HeldMessage[] {
  const seen = new Set<string>();
  const out: HeldMessage[] = [];
  for (const m of stash) {
    const t = stripPaseoTag(m.text);
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out.push({ ...m, text: t, source: "stash" });
  }
  for (const m of timeline) {
    const t = stripPaseoTag(m.text);
    if (!t || t === "/clear" || t.includes(CLEAR_MARKER) || (nonce && m.text.includes(nonce)) || seen.has(t)) continue;
    seen.add(t);
    out.push({ at: m.at, sender: paseoTagSender(m.text) ?? m.sender ?? "user", text: t, source: "timeline" });
  }
  return out;
}

function blockText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((b) => (typeof b === "string" ? b : typeof b?.text === "string" ? b.text : "")).filter(Boolean).join("\n");
  return "";
}

/** True when the jsonl holds a /clear marker user row whose timestamp is >= sinceMs - CLEAR_SLACK_MS. */
export function hasFreshClearMarker(jsonl: string | null, sinceMs: number): boolean {
  if (!jsonl) return false;
  for (const line of jsonl.split("\n")) {
    if (!line || !line.includes("/clear")) continue;
    let row: any;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (row?.type !== "user" || row.isSidechain || !blockText(row.message?.content).includes(CLEAR_MARKER)) continue;
    const ts = typeof row.timestamp === "string" ? Date.parse(row.timestamp) : typeof row.timestamp === "number" ? row.timestamp : NaN;
    if (Number.isFinite(ts) && ts >= sinceMs - CLEAR_SLACK_MS) return true;
  }
  return false;
}

export interface ConfirmClearDeps {
  /** The transcript (a recent tail is enough). Re-read on every poll: the session id may change across /clear. */
  readTail(agentId: string): Promise<string | null>;
  getStatus(agentId: string): Promise<string | undefined>;
  sleep?(ms: number): Promise<void>;
  now?: () => number;
}

/** Plain-code confirmation: a fresh /clear marker row in the transcript AND the agent idle. No model call. */
export function makeConfirmClear(d: ConfirmClearDeps, defaults: { timeoutMs?: number; pollMs?: number } = {}) {
  const now = d.now ?? Date.now;
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  return async function confirmClear(agentId: string, sentAtMs: number, opts: { timeoutMs?: number; pollMs?: number } = {}): Promise<boolean> {
    const timeoutMs = opts.timeoutMs ?? defaults.timeoutMs ?? CLEAR_CONFIRM_TIMEOUT_MS;
    const pollMs = opts.pollMs ?? defaults.pollMs ?? CLEAR_CONFIRM_POLL_MS;
    const deadline = now() + timeoutMs;
    for (;;) {
      try {
        if (hasFreshClearMarker(await d.readTail(agentId), sentAtMs) && (await d.getStatus(agentId)) === "idle") return true;
      } catch {
        /* unreadable this poll: keep trying until the deadline */
      }
      if (now() >= deadline) return false;
      await sleep(pollMs);
    }
  };
}

/**
 * Build the delta from Claude session jsonl text: rows after the LAST /clear row, user and assistant text kept in full,
 * tool calls and results shortened (results to `toolResultCap` chars). Sidechain/meta rows and thinking are dropped.
 * `skipUserPrefix`: the first user row after the marker is dropped when it starts with this text (the injected handoff).
 */
export function buildDelta(jsonl: string, opts: { toolResultCap?: number; skipUserPrefix?: string; sinceMs?: number } = {}): DeltaResult {
  const resultCap = opts.toolResultCap ?? TOOL_RESULT_CAP;
  const rows: any[] = [];
  for (const line of jsonl.split("\n")) {
    if (!line) continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      /* a cut or corrupt line */
    }
  }
  let start = 0;
  let markerFound = false;
  rows.forEach((row, i) => {
    if (row?.type === "user" && !row.isSidechain && blockText(row.message?.content).includes(CLEAR_MARKER)) {
      start = i + 1;
      markerFound = true;
    }
  });
  const out: string[] = [];
  let skipped = false;
  let sawSeed = false;
  const prefix = opts.skipUserPrefix?.trim();
  for (const row of rows.slice(start)) {
    if (row?.isSidechain || row?.isMeta) continue;
    if (opts.sinceMs !== undefined) {
      // Since the handoff file was updated: rows stamped at or before its mtime are in the file already. A row with no
      // readable timestamp is kept (never lose a row to a missing stamp).
      const ts = typeof row?.timestamp === "string" ? Date.parse(row.timestamp) : typeof row?.timestamp === "number" ? row.timestamp : NaN;
      if (Number.isFinite(ts) && ts <= opts.sinceMs) continue;
    }
    const role = row?.type;
    if (role !== "user" && role !== "assistant") continue;
    const content = row.message?.content;
    const blocks: any[] = typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
    for (const b of blocks) {
      if (b?.type === "text" && typeof b.text === "string" && b.text.trim()) {
        const t = role === "user" ? stripPaseoTag(b.text) : b.text.trim();
        if (!t) continue; // a user row that was only Paseo's envelope tag
        if (role === "user") {
          if (t.includes(CLEAR_MARKER) || t.startsWith("<local-command-")) continue;
          if (t.startsWith(SEED_HEADER)) {
            // A previous seed must not nest in this delta: one marker line stands in for all of them.
            if (!sawSeed) out.push("[previous context refresh]");
            sawSeed = true;
            skipped = true;
            continue;
          }
          if (!skipped && prefix && t.startsWith(prefix)) {
            skipped = true;
            continue;
          }
          skipped = true;
        }
        out.push(`[${role}] ${t}`);
      } else if (b?.type === "tool_use") {
        out.push(`[tool_use ${String(b.name ?? "?")}] ${cap(JSON.stringify(b.input ?? {}), TOOL_INPUT_CAP)}`);
      } else if (b?.type === "tool_result") {
        const t = blockText(b.content).trim();
        out.push(`[tool_result] ${cap(t, resultCap)}`);
      }
    }
  }
  return { text: out.join("\n"), rows: out.length, markerFound };
}

export interface SeedInput {
  handoff: string | null;
  delta: DeltaResult;
  /** Where the full delta goes when the seed would pass the cap (written by the caller; path embedded in the seed). */
  deltaFile: string;
  capChars?: number;
  /** The hold marker's nonce: the seed's first line carries it so the prompt hook lets the seed through. */
  nonce?: string;
  /** Messages stashed by the prompt hook while the context was refreshed; always the END of the seed, never dropped. */
  held?: HeldMessage[];
  /** Handoff file + ledger (see server/handoffcontext.ts / shared/handoff.ts). Unset = the previous seed layout, unchanged. */
  ctx?: HandoffContext | null;
}

export interface SeedResult {
  text: string;
  /** Set when the delta (and, if they alone passed the cap, the held messages) must be written to `deltaFile`. */
  fullDelta?: string;
  /** True when the held messages did not fit the seed and are in `fullDelta` (the seed says so). */
  heldInFile?: boolean;
}

export function heldSection(held: HeldMessage[]): string {
  if (held.length === 0) return "";
  return `\n\nMessages received while the context was refreshed:\n${held.map((m) => `[from ${m.sender}] ${m.text}`).join("\n")}`;
}

/** Choose the session transcript to read for an agent. /clear can start a NEW session file whose first user row is the
 *  /clear marker, while the agent record may still name the old session id. `files` = every session file in the
 *  agent's project dir with its mtime and whether its first user row is a /clear marker; `claimed` = session ids that
 *  belong to OTHER agents (never ours). The recorded file wins unless a newer unclaimed file that starts with a
 *  /clear marker exists (the post-/clear session): then the newest such file wins. */
export function pickSessionFile(
  recordedId: string | null,
  files: { id: string; mtimeMs: number; startsWithClear: boolean }[],
  claimed: ReadonlySet<string> = new Set(),
): string | null {
  const own = recordedId ? files.find((f) => f.id === recordedId) : undefined;
  const newer = files
    .filter((f) => f.startsWithClear && f.id !== recordedId && !claimed.has(f.id) && (!own || f.mtimeMs > own.mtimeMs))
    .sort((a, b) => b.mtimeMs - a.mtimeMs)[0];
  return newer?.id ?? own?.id ?? null;
}

/** True when the first user row (within the first few rows) of a session jsonl is a /clear marker. */
export function startsWithClearMarker(head: string): boolean {
  for (const line of head.split("\n").slice(0, 8)) {
    if (!line) continue;
    try {
      const row = JSON.parse(line);
      if (row?.type === "user" && !row.isSidechain) return blockText(row.message?.content).includes(CLEAR_MARKER);
    } catch {
      /* cut line */
    }
  }
  return false;
}

/** Header-only sections (no instructions): the handoff file, then the ledger. Empty string when there is neither. */
export function ctxSections(ctx: HandoffContext | null | undefined): string {
  if (!ctx) return "";
  let out = "";
  const f = ctx.handoffFile;
  if (f) out += `Handoff file: ${f.path}${f.truncated ? ` (first ${f.content.length} chars)` : ""}\n${f.content}\n\n`;
  if (ctx.ledger) out += `Ledger (${ctx.ledger.path})\n${ctx.ledger.text}\n\n`;
  return out;
}

export function buildSeed(i: SeedInput): SeedResult {
  const limit = i.capChars ?? SEED_CAP_CHARS;
  const held = i.held ?? [];
  const heldText = heldSection(held);
  const head =
    (i.nonce ? `[context-compact seed ${i.nonce}]\n` : "") +
    "[context-compact rotation-seed] Your context was cleared after your session stopped with an error (for example a usage limit or an account switch). " +
    "Resume the work from the material below; do not redo finished steps.\n" +
    `${ENVELOPE_NOTE}\n\n` +
    (i.ctx?.handoffFile
      ? ""
      : i.handoff
      ? `Last stowed handoff (its file, if it names one, is the source of truth and wins on any conflict):\n${i.handoff}\n`
      : "No handoff on record: you never stowed one, so the transcript delta is the only record of your recent work.\n") +
    (i.ctx?.handoffFile ? "" : "\n") +
    ctxSections(i.ctx);
  const sinceTs = i.ctx?.handoffFile ? new Date(i.ctx.handoffFile.mtimeMs).toISOString() : null;
  const scope = sinceTs
    ? `since the handoff file was updated (${sinceTs})`
    : i.delta.markerFound ? "since your last /clear" : "(no /clear marker found: the whole readable transcript)";
  const inline = `${head}Transcript delta ${scope} (${i.delta.rows} entries, tool results shortened):\n${i.delta.text}${heldText}`;
  if (inline.length <= limit) return { text: inline };
  // Shrink the delta first: it moves to a file. The held messages stay at the end of the seed.
  const pointer =
    `${head}The transcript delta ${scope} is ${i.delta.text.length} chars, too large to inline. It is in ${i.deltaFile}. ` +
    `Read it in ${READ_PIECE}-char pieces (not in one go), fold any facts missing from your handoff.md into it, then continue.`;
  if (pointer.length + heldText.length <= limit) return { text: pointer + heldText, fullDelta: i.delta.text };
  if (held.length === 0) return { text: pointer.slice(0, limit), fullDelta: i.delta.text };
  // The held messages alone are too big: they go into the file too, after the delta, and the seed says so.
  const inFile =
    `${head}The transcript delta ${scope} (${i.delta.text.length} chars) AND the ${held.length} message(s) received while your context was refreshed ` +
    `are too large to inline. Both are in ${i.deltaFile}: the delta first, then the section "Messages received while the context was refreshed:". ` +
    `Read it in ${READ_PIECE}-char pieces (not in one go) and answer those messages first, then continue.`;
  return { text: inFile.slice(0, limit), fullDelta: `${i.delta.text}${heldText}`, heldInFile: true };
}

export interface RotationDeps {
  sendClear(agentId: string): Promise<void>;
  sendText(agentId: string, text: string): Promise<void>;
  /** Resolves true only when a /clear sent at `sentAtMs` is proven (fresh transcript marker row + agent idle). */
  confirmClear(agentId: string, sentAtMs: number): Promise<boolean>;
  /** Fresh agent status ("idle" | "running" | "error" | ...), or undefined when unreadable. */
  getStatus(agentId: string): Promise<string | undefined>;
  /** Raw Claude session jsonl for the agent, or null. */
  readTranscript(agentId: string): Promise<string | null>;
  /** Handoff file + ledger for the agent (H5c); null/throw/unset = the previous seed layout. */
  handoffContext?(agentId: string): Promise<HandoffContext | null> | HandoffContext | null;
  /** User messages from Paseo's timeline stamped at or after `sinceMs` (raw text, tag included). Optional: unset = stash only. */
  readHeldFromTimeline?(agentId: string, sinceMs: number): Promise<HeldMessage[]>;
  /** End time (epoch ms) of the agent's last failed or canceled turn, if recorded; starts the timeline recovery window. */
  lastFailedTurnAt?(agentId: string): number | undefined;
  sleep?(ms: number): Promise<void>;
}

export interface RotationFs extends StowFs {
  statSync(file: string): { mtimeMs: number };
}

export interface RotationOptions {
  /** Holds `pending/<id>.json`, `handoff/<id>.json` and `delta/<id>.md`. */
  dir: string;
  fs: RotationFs;
  now?: () => number;
  log?: (msg: string) => void;
  landingTimeoutMs?: number;
  landingPollMs?: number;
  /** Extra landing waits after a "not landed" timeout (default 3), each preceded by a doubling backoff. */
  landingRetries?: number;
  landingBackoffMs?: number;
  capChars?: number;
  /** Failure lines that must be seen (console.error); defaults to `log`. */
  error?: (msg: string) => void;
  /** Bound on waiting for a running agent to go idle before the /clear (default 120 s). */
  preClearIdleTimeoutMs?: number;
  /** Idle + unchanged transcript row count must hold this long before /clear (default 1.5 s). */
  preClearSettleMs?: number;
  /** Bound on the timeline read (default 5 s). */
  timelineTimeoutMs?: number;
  /** Prompt-hold dir (markers, stash, retry files shared with the managed hook). Unset = no hold. */
  holdDir?: string;
  makeNonce?: () => string;
}

export type RotationOutcome =
  | "seeded"
  | "skip:disabled"
  | "skip:non-claude"
  | "skip:inflight"
  | "skip:loop-guard"
  /** The loop guard blocked this attempt but a hold is armed: the clear+seed runs when the guard window ends. */
  | "deferred:loop-guard"
  | "skip:busy"
  | "skip:not-landed"
  | "failed"
  | "failed:clear-unconfirmed"
  | "failed:not-idle";

interface Pending {
  /** The seed without held messages (kept for files written before the parts below existed). */
  text: string;
  at: number;
  phase: "clear" | "seed";
  /** When the /clear was last sent (ms). A seed is only sent once a marker newer than this is proven. */
  clearAt?: number;
  /** Seed parts: the final seed is built AFTER the clear is confirmed, so the held messages are current. */
  handoff?: string | null;
  ctx?: HandoffContext | null;
  delta?: DeltaResult;
  deltaFile?: string;
}

export type RetryOutcome = "started" | "rejected:no-marker" | "rejected:not-failed" | "rejected:in-flight" | "rejected:too-soon" | "rejected:attempts-used";

export function createRotation(deps: RotationDeps, o: RotationOptions) {
  const now = o.now ?? Date.now;
  const log = o.log ?? (() => {});
  const logError = o.error ?? log;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const pendingDir = `${o.dir}/pending`;
  const handoffDir = `${o.dir}/handoff`;
  const deltaDir = `${o.dir}/delta`;
  const inflightSince = new Map<string, number>();
  // An entry older than INFLIGHT_MAX_MS is stale (a hung dep), not a live attempt.
  const isInflight = (id: string) => {
    const at = inflightSince.get(id);
    if (at === undefined) return false;
    if (now() - at < INFLIGHT_MAX_MS) return true;
    inflightSince.delete(id);
    return false;
  };
  /** Per-agent generation of the pending loop-guard deferral; a newer attempt, an archive or a wake-up clears it. */
  const deferGen = new Map<string, number>();
  const lastSeedAt = new Map<string, number>();
  const lastAttemptAt = new Map<string, number>();
  const hold: Hold | null = o.holdDir ? createHold(o.fs, o.holdDir, now, o.makeNonce) : null;
  /** Failed marker (attempts + 1, stash kept) with a plain reason; never deletes it. */
  const holdFail = (agentId: string, reason: string) => {
    try {
      hold?.fail(agentId, reason);
    } catch (e) {
      logError(`${agentId.slice(0, 8)} could not mark the hold failed: ${(e as Error).message}`);
    }
  };
  /**
   * Attempts exhausted: never leave the agent deaf. Release the marker (new prompts pass the hook again) and hand the
   * stashed prompts to the agent, in order, as ONE message on its current context. A failed send keeps the stash and
   * the marker (the refresh stays failed, loudly logged).
   */
  async function failOpen(agentId: string): Promise<boolean> {
    if (!hold) return false;
    const m = hold.read(agentId);
    if (!m || m.state !== "failed" || (m.attempts ?? 0) < (m.maxAttempts ?? HOLD_MAX_ATTEMPTS)) return false;
    const short = agentId.slice(0, 8);
    try {
      const held = mergeHeld(hold.readStash(agentId), [], undefined);
      if (held.length > 0) {
        await deps.sendText(agentId, `[context-compact] The context refresh failed ${m.attempts} times (${m.reason ?? "unknown reason"}); your context was NOT refreshed.${heldSection(held)}`);
      }
      hold.clearAll(agentId);
      logError(`${short} refresh exhausted its attempts (${m.reason ?? "?"}); hold released and ${held.length} held message(s) delivered on the old context`);
      return true;
    } catch (e) {
      logError(`${short} fail-open delivery of held messages failed (${(e as Error).message}); the hold stays failed and the stash is kept`);
      return false;
    }
  }
  const unlink = (f: string) => {
    try {
      o.fs.unlinkSync(f);
    } catch {
      /* already gone */
    }
  };
  const writeJson = (dir: string, id: string, data: unknown) => {
    const file = `${dir}/${id}.json`;
    const tmp = `${dir}/${id}.tmp-${process.pid}-${now()}`;
    o.fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    o.fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
    o.fs.renameSync(tmp, file);
  };
  const readJson = (dir: string, id: string): any | null => {
    try {
      return JSON.parse(o.fs.readFileSync(`${dir}/${id}.json`, "utf8"));
    } catch {
      return null;
    }
  };
  const names = (dir: string): string[] => {
    try {
      return o.fs.readdirSync(dir);
    } catch {
      return [];
    }
  };

  function purgeDeltas() {
    for (const n of names(deltaDir)) {
      try {
        if (now() - o.fs.statSync(`${deltaDir}/${n}`).mtimeMs > DELTA_MAX_AGE_MS) unlink(`${deltaDir}/${n}`);
      } catch {
        /* ignore */
      }
    }
  }

  /** Send /clear, prove it, and only then the seed. Never sends the seed on an unconfirmed clear (fails closed). */
  async function deliver(agentId: string, p: Pending): Promise<"seeded" | "failed:clear-unconfirmed" | "failed:not-idle"> {
    const short = agentId.slice(0, 8);
    const fail = async (outcome: "failed:clear-unconfirmed" | "failed:not-idle", why: string) => {
      unlink(`${pendingDir}/${agentId}.json`);
      holdFail(agentId, why);
      await failOpen(agentId);
      logError(`${short} rotation seed NOT sent: ${why}; the agent is still on its old context (${outcome})`);
      return outcome;
    };
    // A restart mid-sequence: a marker newer than the recorded send proves the clear already happened.
    let confirmed = false;
    if (p.clearAt !== undefined) {
      try {
        confirmed = hasFreshClearMarker(await deps.readTranscript(agentId), p.clearAt) && (await deps.getStatus(agentId)) === "idle";
      } catch {
        confirmed = false;
      }
    }
    if (!confirmed) {
      // Never clear under a running turn, nor while Paseo may still be delivering a prompt: wait (bounded) until the
      // agent is idle AND the transcript row count has not changed for the settle period.
      const deadline = now() + (o.preClearIdleTimeoutMs ?? PRE_CLEAR_IDLE_TIMEOUT_MS);
      const settleMs = o.preClearSettleMs ?? PRE_CLEAR_SETTLE_MS;
      let rows = -1;
      let stableSince = 0;
      for (;;) {
        if ((await deps.getStatus(agentId)) === "idle") {
          const n = transcriptRowCount(await deps.readTranscript(agentId));
          if (n !== rows) {
            rows = n;
            stableSince = now();
          } else if (now() - stableSince >= settleMs) break;
        } else {
          rows = -1;
        }
        if (now() >= deadline) return await fail("failed:not-idle", "the agent never went idle and settled, so /clear was not sent");
        await sleep(rows === -1 ? o.landingPollMs ?? 500 : Math.min(PRE_CLEAR_SETTLE_POLL_MS, settleMs || PRE_CLEAR_SETTLE_POLL_MS));
      }
      p.phase = "clear";
      p.clearAt = now();
      writeJson(pendingDir, agentId, p);
      await deps.sendClear(agentId);
      if (!(await deps.confirmClear(agentId, p.clearAt))) return await fail("failed:clear-unconfirmed", "/clear could not be confirmed");
    }
    p.phase = "seed";
    writeJson(pendingDir, agentId, p);
    // Build the final seed only now (clear confirmed): nonce from the marker, held messages from the stash.
    const marker = hold?.read(agentId) ?? null;
    let fromTimeline: HeldMessage[] = [];
    if (marker && deps.readHeldFromTimeline) fromTimeline = await readTimeline(agentId, recoverySinceMs(deps.lastFailedTurnAt?.(agentId), marker.epoch * 1000));
    const held = hold ? mergeHeld(hold.readStash(agentId), fromTimeline, marker?.nonce) : [];
    for (const m of held) log(`${short} held message from ${m.sender.slice(0, 8)} at ${m.at}: delivered from ${m.source ?? "?"} (${m.text.length} chars)`);
    let text = p.text;
    if (p.delta && p.deltaFile) {
      const seed = buildSeed({ handoff: p.handoff ?? null, delta: p.delta, deltaFile: p.deltaFile, capChars: o.capChars, nonce: marker?.nonce, held, ctx: p.ctx });
      text = seed.text;
      if (seed.fullDelta !== undefined) writeDeltaFile(p.deltaFile, seed.fullDelta);
    } else if (marker || held.length > 0) {
      // A pending file from before the parts existed: wrap the stored seed as-is.
      text = `${marker ? `[context-compact seed ${marker.nonce}]\n` : ""}${p.text}${heldSection(held)}`;
    }
    await deps.sendText(agentId, text);
    unlink(`${pendingDir}/${agentId}.json`);
    if (hold) {
      // Post-seed window: drop the marker FIRST (new prompts now pass the hook), then pick up anything the hook stashed
      // after the seed was built, and send it as ONE follow-up. Only then is the stash deleted.
      hold.release(agentId);
      const included = new Set(held.map((m) => m.text));
      const late = mergeHeld(hold.readStash(agentId), [], undefined).filter((m) => !included.has(m.text));
      if (late.length > 0) {
        try {
          await deps.sendText(agentId, heldSection(late).trimStart());
        } catch (e) {
          logError(`${short} follow-up with ${late.length} late held message(s) NOT sent (${(e as Error).message}); they stay in ${hold.dir}/${agentId}.stash`);
          return "seeded";
        }
      }
      hold.clearAll(agentId);
    }
    return "seeded";
  }

  /** Timeline recovery, bounded; any error or timeout falls back to the stash alone (logged). */
  async function readTimeline(agentId: string, sinceMs: number): Promise<HeldMessage[]> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limitMs = o.timelineTimeoutMs ?? TIMELINE_READ_TIMEOUT_MS;
    try {
      return await Promise.race([
        deps.readHeldFromTimeline!(agentId, sinceMs),
        new Promise<never>((_, rej) => {
          timer = setTimeout(() => rej(new Error(`timed out after ${limitMs} ms`)), limitMs);
        }),
      ]);
    } catch (e) {
      logError(`${agentId.slice(0, 8)} timeline read for held messages failed (${(e as Error).message}); using the stash only`);
      return [];
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  function writeDeltaFile(file: string, data: string) {
    o.fs.mkdirSync(deltaDir, { recursive: true, mode: 0o700 });
    o.fs.writeFileSync(file, data, { mode: 0o600 });
    purgeDeltas();
  }

  /**
   * Wait out the loop-guard window with the marker still armed, then run the normal sequence. The marker's epoch is
   * refreshed every few minutes so neither the hook nor sweepStale() turns it into "failed" while we wait. A newer
   * attempt, an archive (forget) or a vanished marker cancels the wait.
   */
  function defer(self: { lastHandoff(id: string): string | null }, agentId: string, info: { provider: string; enabled: boolean }, untilMs: number) {
    const gen = (deferGen.get(agentId) ?? 0) + 1;
    deferGen.set(agentId, gen);
    log(`${agentId.slice(0, 8)} rotation seed: loop guard active, hold stays armed; the clear+seed runs in ${Math.max(0, untilMs - now())} ms`);
    void (async () => {
      try {
        while (now() < untilMs) {
          await sleep(Math.min(untilMs - now(), DEFER_REARM_MS));
          if (deferGen.get(agentId) !== gen) return;
          if (!hold?.read(agentId)) return;
          if (now() < untilMs) hold.rearm(agentId);
        }
        if (deferGen.get(agentId) !== gen) return;
        deferGen.delete(agentId);
        const m = hold?.read(agentId);
        if (!m || m.state === "failed") return; // gone, or the hook's retry path owns it
        hold!.rearm(agentId);
        const out = await run(self, agentId, info, true);
        log(`${agentId.slice(0, 8)} deferred rotation seed: ${out}`);
      } catch (e) {
        holdFail(agentId, `the deferred refresh hit an error: ${(e as Error).message}`);
        await failOpen(agentId);
        logError(`${agentId.slice(0, 8)} deferred rotation seed crashed: ${(e as Error).message}`);
      }
    })();
  }

  /** Landing wait, delta, pending file, deliver. `retry` skips the loop guard (a retry is the same attempt sequence). */
  async function run(self: { lastHandoff(id: string): string | null }, agentId: string, info: { provider: string; enabled: boolean }, retry: boolean): Promise<RotationOutcome> {
    if (!info.enabled) return "skip:disabled";
    if (info.provider !== "claude") return "skip:non-claude";
    if (!isValidAgentId(agentId)) return "failed";
    if (isInflight(agentId)) return "skip:inflight";
    const last = lastSeedAt.get(agentId);
    if (!retry && last !== undefined && now() - last < LOOP_GUARD_MS) {
      // Never lose the user's message: with a hold armed, keep it armed (the hook keeps stashing every prompt) and run
      // the same clear -> seed once the guard window ends. Without a hold there is nothing to protect: plain skip.
      if (hold?.read(agentId)) {
        defer(self, agentId, info, last + LOOP_GUARD_MS);
        return "deferred:loop-guard";
      }
      return "skip:loop-guard";
    }
    deferGen.delete(agentId);
    inflightSince.set(agentId, now());
    lastAttemptAt.set(agentId, now());
    try {
      // Landing = status leaves "error" and settles. "running" means a turn already started: never clear under it.
      // A reload that has not landed is waited for again a bounded number of times (backoff doubles) before giving up.
      let retriesLeft = o.landingRetries ?? 3;
      let backoff = o.landingBackoffMs ?? 30_000;
      let deadline = now() + (o.landingTimeoutMs ?? 120_000);
      let status: string | undefined;
      for (;;) {
        status = await deps.getStatus(agentId);
        if (status === "idle") break;
        // "running" is waited out like "not landed": the turn is usually the hook-blocked prompt that triggered a retry
        // and ends in ms. Only a turn that outlasts the whole bounded wait fails the attempt.
        if (now() >= deadline) {
          if (retriesLeft-- <= 0) {
            if (status === "running") {
              holdFail(agentId, "the agent kept running a turn, so the refresh could not run");
              await failOpen(agentId);
              return "skip:busy";
            }
            holdFail(agentId, "the agent did not finish opening");
            await failOpen(agentId);
            return "skip:not-landed";
          }
          log(`${agentId.slice(0, 8)} rotation seed: not landed, retrying in ${backoff} ms (${retriesLeft} left)`);
          await sleep(backoff);
          backoff *= 2;
          deadline = now() + (o.landingTimeoutMs ?? 120_000);
          continue;
        }
        await sleep(o.landingPollMs ?? 500);
      }
      lastSeedAt.set(agentId, now());
      const handoff = self.lastHandoff(agentId);
      const jsonl = await deps.readTranscript(agentId);
      let ctx: HandoffContext | null = null;
      try {
        ctx = (await deps.handoffContext?.(agentId)) ?? null;
      } catch {
        ctx = null; // fail-open: previous seed layout
      }
      const delta = buildDelta(jsonl ?? "", { skipUserPrefix: handoff ?? undefined, sinceMs: ctx?.handoffFile?.mtimeMs });
      const deltaFile = `${deltaDir}/${agentId}.md`;
      // Probe seed (no held messages yet) decides nothing but the stored fallback text and the delta file for the
      // common case; the final seed is rebuilt after the clear is confirmed.
      const probe = buildSeed({ handoff, delta, deltaFile, capChars: o.capChars, ctx });
      if (probe.fullDelta !== undefined) writeDeltaFile(deltaFile, probe.fullDelta);
      const p: Pending = { text: probe.text, at: now(), phase: "clear", handoff, ctx, delta, deltaFile };
      writeJson(pendingDir, agentId, p); // before the /clear: a restart mid-sequence must not lose the seed
      const outcome = await deliver(agentId, p);
      if (outcome !== "seeded") return outcome;
      log(`${agentId.slice(0, 8)} rotation seed sent`);
      return "seeded";
    } catch (e) {
      holdFail(agentId, `the refresh hit an error: ${(e as Error).message}`);
      await failOpen(agentId);
      log(`${agentId.slice(0, 8)} rotation seed failed: ${(e as Error).message}`);
      return "failed";
    } finally {
      inflightSince.delete(agentId);
    }
  }

  return {
    /** Startup: drop stale files (pending 24 h, handoff 7 d, delta 24 h). Returns the number of pending seeds. */
    load(): number {
      purgeDeltas();
      for (const n of names(handoffDir)) {
        const id = n.slice(0, -5);
        const rec = readJson(handoffDir, id);
        if (!n.endsWith(".json") || typeof rec?.text !== "string" || now() - rec.at > HANDOFF_MAX_AGE_MS) unlink(`${handoffDir}/${n}`);
      }
      let pending = 0;
      for (const n of names(pendingDir)) {
        const id = n.slice(0, -5);
        const rec = readJson(pendingDir, id);
        if (!n.endsWith(".json") || !isValidAgentId(id) || typeof rec?.text !== "string" || now() - rec.at > DELTA_MAX_AGE_MS) {
          unlink(`${pendingDir}/${n}`);
          continue;
        }
        pending++;
      }
      return pending;
    },
    /** Remember the last stowed handoff text for an agent (survives delivery and restart). */
    recordHandoff(agentId: string, text: string) {
      if (!isValidAgentId(agentId) || text.trim() === "") return;
      try {
        writeJson(handoffDir, agentId, { text, at: now() });
      } catch (e) {
        log(`could not record handoff for ${agentId.slice(0, 8)}: ${(e as Error).message}`);
      }
    },
    lastHandoff(agentId: string): string | null {
      const rec = readJson(handoffDir, agentId);
      return typeof rec?.text === "string" && now() - rec.at <= HANDOFF_MAX_AGE_MS ? rec.text : null;
    },
    busy: (agentId: string) => isInflight(agentId),
    pendingIds: () => names(pendingDir).filter((n) => n.endsWith(".json")).map((n) => n.slice(0, -5)),
    /** Finish seeds interrupted by a restart. Skips agents that are running. */
    async resumePending(): Promise<number> {
      let done = 0;
      for (const id of this.pendingIds()) {
        const p = readJson(pendingDir, id) as Pending | null;
        if (!p || isInflight(id) || (await deps.getStatus(id)) === "running") continue;
        inflightSince.set(id, now());
        try {
          if ((await deliver(id, p)) === "seeded") done++;
        } catch (e) {
          log(`resume of pending seed for ${id.slice(0, 8)} failed: ${(e as Error).message}`);
        } finally {
          inflightSince.delete(id);
        }
      }
      return done;
    },
    /** The reload landed (or is about to): run clear -> seed once the agent is idle. */
    onReloaded(agentId: string, info: { provider: string; enabled: boolean }): Promise<RotationOutcome> {
      return run(this, agentId, info, false);
    },
    holdEnabled: () => hold !== null,
    /** Arm the hold before the session launches (a reopen resets attempts). Throws if the marker cannot be written. */
    arm(agentId: string) {
      return hold ? hold.arm(agentId) : null;
    },
    /** Archive: the marker, stash and retry request go, and so does any pending seed. */
    forget(agentId: string) {
      deferGen.delete(agentId);
      hold?.clearAll(agentId);
      unlink(`${pendingDir}/${agentId}.json`);
    },
    /**
     * A retry request (<id>.retry) from the hook. Bounds: a failed marker, none in flight, >= 60 s since the last
     * attempt, attempts < maxAttempts. The caller deletes the request file whatever the answer.
     */
    async retry(agentId: string, info: { provider: string; enabled: boolean }): Promise<RetryOutcome> {
      if (!hold) return "rejected:no-marker";
      const m = hold.read(agentId);
      if (!m) return "rejected:no-marker";
      if (m.state !== "failed") return "rejected:not-failed";
      if (isInflight(agentId)) return "rejected:in-flight";
      if ((m.attempts ?? 0) >= (m.maxAttempts ?? HOLD_MAX_ATTEMPTS)) return "rejected:attempts-used";
      const lastAt = lastAttemptAt.get(agentId);
      if (now() - Math.max(lastAt ?? 0, (m.epoch ?? 0) * 1000) < HOLD_MIN_RETRY_GAP_MS) return "rejected:too-soon";
      hold.rearm(agentId);
      // Detached: the caller must not wait for the whole sequence.
      void run(this, agentId, info, true).then((out) => log(`${agentId.slice(0, 8)} rotation retry: ${out}`));
      return "started";
    },
    /** Poll step: an armed marker older than 10 minutes with nothing in flight becomes failed. Never deleted or released. */
    sweepStale(): string[] {
      const out: string[] = [];
      if (!hold) return out;
      for (const id of hold.markerIds()) {
        const m = hold.read(id);
        if (!m || m.state !== "armed" || isInflight(id) || deferGen.has(id)) continue;
        if (now() - m.epoch * 1000 > HOLD_STALE_MS) {
          hold.fail(id, "refresh did not finish within 10 minutes", false);
          out.push(id);
        }
      }
      return out;
    },
    /** Poll step: failed markers whose attempts are used up (never retried again) release the hold and deliver the stash. */
    async failOpenExhausted(): Promise<string[]> {
      const out: string[] = [];
      if (!hold) return out;
      for (const id of hold.markerIds()) {
        if (isInflight(id) || deferGen.has(id)) continue;
        if (await failOpen(id)) out.push(id);
      }
      return out;
    },
    retryRequests: () => (hold ? hold.retryRequests() : []),
    removeRetry: (agentId: string) => hold?.removeRetry(agentId),
    holdMarker: (agentId: string) => (hold ? hold.read(agentId) : null),
  };
}

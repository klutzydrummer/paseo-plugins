// Pure rotation-seed logic (no Paseo imports). After a ZeroSub failover reload lands, the plugin /clears the agent
// in place and sends it a seed: its last stowed handoff plus a capped delta of the session transcript since the last
// /clear. Everything that touches the world (send, status, transcript, fs, clock) is injected so tests run with fakes.

import type { StowFs } from "./stow.ts";
import { isValidAgentId } from "./stow.ts";

export const SEED_CAP_CHARS = 40_000;
export const TOOL_RESULT_CAP = 500;
export const TOOL_INPUT_CAP = 300;
export const LOOP_GUARD_MS = 10 * 60 * 1000;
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
export function buildDelta(jsonl: string, opts: { toolResultCap?: number; skipUserPrefix?: string } = {}): DeltaResult {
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
  const prefix = opts.skipUserPrefix?.trim();
  for (const row of rows.slice(start)) {
    if (row?.isSidechain || row?.isMeta) continue;
    const role = row?.type;
    if (role !== "user" && role !== "assistant") continue;
    const content = row.message?.content;
    const blocks: any[] = typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
    for (const b of blocks) {
      if (b?.type === "text" && typeof b.text === "string" && b.text.trim()) {
        const t = b.text.trim();
        if (role === "user") {
          if (t.includes(CLEAR_MARKER) || t.startsWith("<local-command-")) continue;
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
}

export interface SeedResult {
  text: string;
  /** Set when the delta was too big: the caller must write `fullDelta` to `deltaFile`. */
  fullDelta?: string;
}

export function buildSeed(i: SeedInput): SeedResult {
  const limit = i.capChars ?? SEED_CAP_CHARS;
  const head =
    "[context-compact rotation-seed] Your account was switched after a usage limit and your context was cleared. " +
    "Resume the work from the material below; do not redo finished steps.\n\n" +
    (i.handoff
      ? `Last stowed handoff (its file, if it names one, is the source of truth and wins on any conflict):\n${i.handoff}\n`
      : "No handoff on record: you never stowed one, so the transcript delta is the only record of your recent work.\n") +
    "\n";
  const scope = i.delta.markerFound ? "since your last /clear" : "(no /clear marker found: the whole readable transcript)";
  const inline = `${head}Transcript delta ${scope} (${i.delta.rows} entries, tool results shortened):\n${i.delta.text}`;
  if (inline.length <= limit) return { text: inline };
  const pointer =
    `${head}The transcript delta ${scope} is ${i.delta.text.length} chars, too large to inline. It is in ${i.deltaFile}. ` +
    `Read it in ${READ_PIECE}-char pieces (not in one go), fold any facts missing from your handoff.md into it, then continue.`;
  return { text: pointer.slice(0, limit), fullDelta: i.delta.text };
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
}

export type RotationOutcome =
  | "seeded"
  | "skip:disabled"
  | "skip:non-claude"
  | "skip:inflight"
  | "skip:loop-guard"
  | "skip:busy"
  | "skip:not-landed"
  | "failed"
  | "failed:clear-unconfirmed"
  | "failed:not-idle";

interface Pending {
  text: string;
  at: number;
  phase: "clear" | "seed";
  /** When the /clear was last sent (ms). A seed is only sent once a marker newer than this is proven. */
  clearAt?: number;
}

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
  const lastSeedAt = new Map<string, number>();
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
    const fail = (outcome: "failed:clear-unconfirmed" | "failed:not-idle", why: string) => {
      unlink(`${pendingDir}/${agentId}.json`);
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
      // Never clear under a running turn: wait (bounded) for idle first.
      const deadline = now() + (o.preClearIdleTimeoutMs ?? PRE_CLEAR_IDLE_TIMEOUT_MS);
      while ((await deps.getStatus(agentId)) !== "idle") {
        if (now() >= deadline) return fail("failed:not-idle", "the agent never went idle, so /clear was not sent");
        await sleep(o.landingPollMs ?? 500);
      }
      p.phase = "clear";
      p.clearAt = now();
      writeJson(pendingDir, agentId, p);
      await deps.sendClear(agentId);
      if (!(await deps.confirmClear(agentId, p.clearAt))) return fail("failed:clear-unconfirmed", "/clear could not be confirmed");
    }
    p.phase = "seed";
    writeJson(pendingDir, agentId, p);
    await deps.sendText(agentId, p.text);
    unlink(`${pendingDir}/${agentId}.json`);
    return "seeded";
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
    async onReloaded(agentId: string, info: { provider: string; enabled: boolean }): Promise<RotationOutcome> {
      if (!info.enabled) return "skip:disabled";
      if (info.provider !== "claude") return "skip:non-claude";
      if (!isValidAgentId(agentId)) return "failed";
      if (isInflight(agentId)) return "skip:inflight";
      const last = lastSeedAt.get(agentId);
      if (last !== undefined && now() - last < LOOP_GUARD_MS) return "skip:loop-guard";
      inflightSince.set(agentId, now());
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
          if (status === "running") return "skip:busy";
          if (now() >= deadline) {
            if (retriesLeft-- <= 0) return "skip:not-landed";
            log(`${agentId.slice(0, 8)} rotation seed: not landed, retrying in ${backoff} ms (${retriesLeft} left)`);
            await sleep(backoff);
            backoff *= 2;
            deadline = now() + (o.landingTimeoutMs ?? 120_000);
            continue;
          }
          await sleep(o.landingPollMs ?? 500);
        }
        lastSeedAt.set(agentId, now());
        const handoff = this.lastHandoff(agentId);
        const jsonl = await deps.readTranscript(agentId);
        const delta = buildDelta(jsonl ?? "", { skipUserPrefix: handoff ?? undefined });
        const deltaFile = `${deltaDir}/${agentId}.md`;
        const seed = buildSeed({ handoff, delta, deltaFile, capChars: o.capChars });
        if (seed.fullDelta !== undefined) {
          o.fs.mkdirSync(deltaDir, { recursive: true, mode: 0o700 });
          o.fs.writeFileSync(deltaFile, seed.fullDelta, { mode: 0o600 });
          purgeDeltas();
        }
        const p: Pending = { text: seed.text, at: now(), phase: "clear" };
        writeJson(pendingDir, agentId, p); // before the /clear: a restart mid-sequence must not lose the seed
        const outcome = await deliver(agentId, p);
        if (outcome !== "seeded") return outcome;
        log(`${agentId.slice(0, 8)} rotation seed sent (${seed.text.length} chars${seed.fullDelta !== undefined ? ", delta in file" : ""})`);
        return "seeded";
      } catch (e) {
        log(`${agentId.slice(0, 8)} rotation seed failed: ${(e as Error).message}`);
        return "failed";
      } finally {
        inflightSince.delete(agentId);
      }
    },
  };
}

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  buildDenyMessage,
  hasLimitEvidence,
  isArmedMarker,
  logLine,
  requiresClearFirst,
  approxK,
  resolveRotationMinutes,
  resolveThreshold,
  rotationLogLine,
  shouldAllowRotation,
  shouldBlockResume,
  type ResumeSnapshot,
} from "./shared/decision.ts";
import { DEFAULT_ROTATION_EXEMPT_MINUTES, DEFAULT_THRESHOLD_TOKENS, resumeGuardSettings } from "./shared/settings.ts";

// resume-guard: one agent.open.before hook. An open (create, resume, refresh, import) is blocked when the agent
// snapshot has status "error" and its recorded context usage is above the threshold, because resuming such an
// agent would pay for its whole context again. The deny message tells the sender to write a handoff file and
// spawn a fresh agent instead.
//
// Rotation exemption: ZeroSub reloads (reason "refresh") an agent that hit an account limit, and that agent is in
// status "error". One such refresh per agent is allowed when its recent timeline carries a CLI limit notice, then
// blocked again for rotationExemptMinutes. Evidence is the agent lastError, else a bounded (5 s) timeline tail, not a ZeroSub RPC: the plugin SDK has no
// documented plugin-to-plugin call. allowedAt is kept in memory and in a small state file so a daemon restart
// does not grant a second exemption. A hook cannot see whether the allowed open landed, so a refresh still in
// "error" with limit evidence within RETRY_WINDOW_MS of an allow is re-allowed (max RETRY_MAX times, retry count in
// memory only); after that window the one-shot is spent and the 30-min limit applies.
//
// Clear-first hold: context-compact's agent.open.before runs first and, for a "refresh" or "resume" above its
// threshold (any status; unreadable usage counts as above) or a refresh of an errored agent, arms a hold marker for the agent (or throws, refusing the open). An armed marker
// for this agent is allowed through here, before the limit-evidence logic (which stays as a fallback).
//
// Known limit: a throw from agent.open.before surfaces to the client as the generic
// "Plugin resume-guard agent.open.before failed: <message>" failure text. The refusal is therefore one plain
// sentence; resume-guard adds no code= / agent_refresh_failed marker (that wrapping is the daemon's/ZeroSub's).
const STATE_FILE = path.join(
  process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state"),
  "paseo-plugins",
  "resume-guard",
  "rotation-allowed.json",
);
// A refresh that is still in status "error" within this long of an allow means the allowed open did not land: allow it
// again, at most RETRY_MAX times per allow, so a genuinely stuck agent cannot loop.
const RETRY_WINDOW_MS = 10 * 60_000;
const RETRY_MAX = 2;
const EVIDENCE_TIMELINE_ITEMS = 20;
// context-compact's prompt-hold markers: <state>/paseo-plugins/context-compact/hold/<agentId>.json.
const HOLD_MARKER_MAX_BYTES = 4096;
function defaultHoldDir(): string {
  return path.join(
    process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state"),
    "paseo-plugins",
    "context-compact",
    "hold",
  );
}

/**
 * True when context-compact has armed this agent's clear-first hold. Bounded synchronous read; a missing,
 * oversized, unreadable or invalid file, or an unsafe agent id, is "not armed".
 */
function holdArmed(holdDir: string, agentId: string): boolean {
  if (!/^[A-Za-z0-9._-]+$/.test(agentId) || agentId.startsWith(".")) return false;
  try {
    const fd = fs.openSync(path.join(holdDir, `${agentId}.json`), "r");
    try {
      const buf = Buffer.alloc(HOLD_MARKER_MAX_BYTES + 1);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      if (n > HOLD_MARKER_MAX_BYTES) return false;
      return isArmedMarker(JSON.parse(buf.toString("utf8", 0, n)));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}
// The hook RPC times out at 30 s, so the timeline read is capped well below that.
const EVIDENCE_TIMELINE_TIMEOUT_MS = 5_000;

function loadAllowedAt(file: string): Map<string, number> {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    return new Map(Object.entries(raw).filter((e): e is [string, number] => typeof e[1] === "number"));
  } catch {
    return new Map();
  }
}

function saveAllowedAt(file: string, map: Map<string, number>): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(Object.fromEntries(map)));
  } catch (error) {
    console.error("[resume-guard] saving rotation state failed:", (error as Error)?.message ?? error);
  }
}

/**
 * Limit evidence for an errored agent. The agent's lastError (already on the ref after refresh) is checked first;
 * only when it carries no limit notice is the timeline tail read, bounded by a timeout. A slow or unreadable
 * timeline yields no evidence, so the open stays blocked as an ordinary resume (fail closed).
 */
async function limitEvidence(ref: any, agentId: string, timeoutMs: number = EVIDENCE_TIMELINE_TIMEOUT_MS): Promise<boolean> {
  const t0 = Date.now();
  const id8 = agentId.slice(0, 8);
  const le = ref.lastError;
  console.log(
    `[resume-guard] ${id8} evidence: lastError ${typeof le}${typeof le === "string" ? ` "${le.slice(0, 80).replace(/\s+/g, " ")}"` : ""}`,
  );
  if (typeof le === "string" && hasLimitEvidence([le])) {
    console.log(`[resume-guard] ${id8} evidence: decided by lastError in ${Date.now() - t0} ms`);
    return true;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const read = ref.timeline.refetch({ direction: "tail", limit: EVIDENCE_TIMELINE_ITEMS, projection: "canonical" });
    read.catch(() => undefined); // a read that loses the race must not become an unhandled rejection
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timeline read exceeded ${timeoutMs} ms`)), timeoutMs);
    });
    const page = await Promise.race([read, timeout]);
    const texts: string[] = [];
    const entries = page.entries as Array<{ item: Record<string, unknown> }>;
    const shape = entries
      .slice(-5)
      .map((e) => `${String(e.item?.type)}[${Object.entries(e.item ?? {}).map(([k, v]) => `${k}:${typeof v}`).join(",")}]`)
      .join(" | ");
    console.log(`[resume-guard] ${id8} evidence: timeline ${entries.length} entries in ${Date.now() - t0} ms; last5 ${shape}`);
    for (const entry of entries) {
      for (const key of ["text", "message", "error"]) {
        const value = entry.item?.[key];
        if (typeof value === "string") texts.push(value);
      }
    }
    const found = hasLimitEvidence(texts);
    console.log(`[resume-guard] ${id8} evidence: timeline decided ${found} (${texts.length} strings checked)`);
    return found;
  } catch (error) {
    console.error(
      `[resume-guard] ${agentId.slice(0, 8)} no limit evidence (timeline unreadable or too slow), blocking as ordinary resume:`,
      (error as Error)?.message ?? error,
    );
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export default function contribute(
  server: PluginServerContext,
  stateFile: string = STATE_FILE,
  evidenceTimeoutMs: number = EVIDENCE_TIMELINE_TIMEOUT_MS,
  holdDir: string = defaultHoldDir(),
) {
  const allowedAt = loadAllowedAt(stateFile);
  const retries = new Map<string, number>(); // re-allows used since the last fresh allow (memory only: a restart resets)
  const settingsHandle = server.registerSettings(resumeGuardSettings);

  async function thresholdTokens(): Promise<number> {
    try {
      return resolveThreshold(await settingsHandle.read(), DEFAULT_THRESHOLD_TOKENS);
    } catch (error) {
      // Unreadable settings: enforce with the default. Never allow unconditionally.
      console.error(
        `[resume-guard] settings read failed, enforcing default ${DEFAULT_THRESHOLD_TOKENS}:`,
        (error as Error)?.message ?? error,
      );
      return DEFAULT_THRESHOLD_TOKENS;
    }
  }

  async function rotationWindowMs(): Promise<number> {
    try {
      return resolveRotationMinutes(await settingsHandle.read(), DEFAULT_ROTATION_EXEMPT_MINUTES) * 60_000;
    } catch {
      return DEFAULT_ROTATION_EXEMPT_MINUTES * 60_000;
    }
  }

  const off = server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    // The guard (and context-compact's clear-first hold it mirrors) only exists for Claude Code sessions: any other
    // provider (e.g. antigravity) is never armed, so refusing it here would block it forever.
    if (typeof request.provider === "string" && request.provider !== "claude") {
      console.log(`[resume-guard] ${request.agentId.slice(0, 8)} ${request.reason}: allow (provider ${request.provider}, not claude)`);
      return undefined;
    }
    const threshold = await thresholdTokens();
    let snapshot: ResumeSnapshot;
    let ref: any;
    try {
      ref = paseo.agents.ref(request.agentId);
      await ref.refresh();
      snapshot = { status: ref.status, lastUsage: ref.lastUsage };
    } catch (error) {
      // Unreadable snapshot. A refresh/resume could be a full context, so it needs THIS agent's armed hold (fail
      // closed); other reasons keep the old fail-open (blocking would stall every open on a transient SDK failure).
      if (request.reason === "refresh" || request.reason === "resume") {
        if (holdArmed(holdDir, request.agentId)) {
          console.log(`[resume-guard] ${request.agentId.slice(0, 8)} ${request.reason}: allow: snapshot unreadable, clear-first hold armed`);
          return undefined;
        }
        console.error(`[resume-guard] ${request.agentId.slice(0, 8)} snapshot unreadable, no armed hold: refusing:`, (error as Error)?.message ?? error);
        throw new Error(buildDenyMessage());
      }
      console.error(
        `[resume-guard] ${request.agentId.slice(0, 8)} snapshot unreadable, allowing open:`,
        (error as Error)?.message ?? error,
      );
      return undefined;
    }
    if (!requiresClearFirst(request.reason, snapshot, threshold) && !shouldBlockResume(snapshot, threshold)) {
      const tokens = snapshot.lastUsage?.contextWindowUsedTokens;
      console.log(
        `[resume-guard] ${request.agentId.slice(0, 8)} ${request.reason}: allow ` +
          `(status ${String(snapshot.status ?? "unreadable")}, ${typeof tokens === "number" ? approxK(tokens) : "no usage recorded"})`,
      );
      return undefined;
    }
    const tokens = snapshot.lastUsage?.contextWindowUsedTokens ?? 0;
    if ((request.reason === "refresh" || request.reason === "resume") && holdArmed(holdDir, request.agentId)) {
      console.log(`[resume-guard] ${request.agentId.slice(0, 8)} ${request.reason}: allow: clear-first hold armed`);
      return undefined;
    }
    if (request.reason === "refresh") {
      const now = Date.now();
      const allowed = shouldAllowRotation({
        reason: request.reason,
        status: snapshot.status,
        archived: Boolean(ref.archivedAt),
        limitEvidence: await limitEvidence(ref, request.agentId, evidenceTimeoutMs),
        lastAllowedAt: allowedAt.get(request.agentId),
        now,
        windowMs: await rotationWindowMs(),
        retryWindowMs: RETRY_WINDOW_MS,
        retries: retries.get(request.agentId) ?? 0,
        maxRetries: RETRY_MAX,
      });
      if (allowed) {
        const last = allowedAt.get(request.agentId);
        const windowMs = await rotationWindowMs();
        if (last !== undefined && now - last < windowMs) {
          // Re-arm: keep the original timestamp so the 30-min limit still counts from the first allow.
          retries.set(request.agentId, (retries.get(request.agentId) ?? 0) + 1);
          console.log(`[resume-guard] ${request.agentId.slice(0, 8)} rotation re-allow: previous allow did not land`);
        } else {
          retries.delete(request.agentId);
          allowedAt.set(request.agentId, now);
          saveAllowedAt(stateFile, allowedAt);
        }
        console.log(rotationLogLine(request.agentId, tokens));
        return undefined;
      }
    }
    console.log(logLine(request.agentId, tokens, threshold, String(snapshot.status ?? "unreadable")));
    throw new Error(buildDenyMessage());
  });

  return () => off();
}

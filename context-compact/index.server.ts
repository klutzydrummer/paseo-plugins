import { defineAgentTool, type PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import fsNode from "node:fs";
import { createLabelStore } from "./shared/labels";
import { createStow, STOW_MAX_AGE_MS } from "./shared/stow";
import { FAILOVER_TURN_MAX_AGE_MS, hasLimitNotice, shouldClearFirst } from "./shared/hold";
import { createTurnStore } from "./shared/turnrecord";
import { createRotation, makeConfirmClear, pickSessionFile, startsWithClearMarker, timelineUnansweredUserMessages } from "./shared/rotation";
import { logFire, roleOf } from "./server/firelog";
import { loadHandoffContext } from "./server/handoffcontext";
import { compactEnv, contextCompactSettings, type ContextCompactSettings } from "./shared/settings";
import { buildLockText, buildNudgeText, classifyTokens, contextPct, FRESH_NUDGE, isNudgeEcho, lockEligible, providerMatches, safeTask, turnEligible, type NudgeState } from "./shared/decision";
import { createLock, createLockController } from "./shared/lock";

// context-compact — Claude Code auto-compaction threshold for every Claude session Paseo opens, plus an optional
// "update your notes before compaction" nudge.
//
// Two jobs:
//  1. `before("agent.session_open")` — every Claude session Paseo opens (create, resume, refresh, import) gets
//     CLAUDE_AUTOCOMPACT_PCT_OVERRIDE + CLAUDE_CODE_AUTO_COMPACT_WINDOW, so Claude Code compacts in the same chat at
//     compactPct % of windowTokens. Claude Code does the compaction and carries on; nothing is restarted.
//  2. `on("agent.turn_ended")` — reads the context size of the session's LAST API call from its transcript
//     (~/.claude/projects/*/<sessionId>.jsonl, the same source cache-meter reads) and, once it passes handoffPct,
//     sends the agent one prompt asking it to update its durable state before compaction. Re-armed when the
//     context falls back under handoffPct (i.e. after a compaction). Top-level agents, plus child agents carrying the
//     opt-in label (nudgeLabelKey=nudgeLabelValue, default studio.role=mm). Two steps: a soft nudge at handoffPct,
//     a hard one at hardHandoffPct; each fires once per arm.
//
// What it cannot see: a Claude Code chat started outside Paseo (a plain terminal `claude`) never passes through
// session_open — that one is governed by ~/.claude/settings.json `env` alone. And a `env` entry for the same
// variable in ~/.claude/settings.json is applied by Claude Code AFTER launch, overriding this plugin; keep the
// variables out of settings.json while this plugin is the source.

const HOME = os.homedir();
const AGENTS_DIR = path.join(process.env.PASEO_HOME || path.join(HOME, ".paseo"), "agents");
const CLAUDE_PROJECTS = path.join(HOME, ".claude", "projects");
const TAIL_BYTES = 512 * 1024;
const FLUSH_RETRY_MS = 1500;
const STOW_DIR = path.join(process.env.XDG_STATE_HOME || path.join(HOME, ".local", "state"), "paseo-plugins", "context-compact", "stow");

const ROTATION_DIR = path.join(process.env.XDG_STATE_HOME || path.join(HOME, ".local", "state"), "paseo-plugins", "context-compact", "rotation");
const TRANSCRIPT_MAX_BYTES = 50 * 1024 * 1024;
const PLUGIN_STATE_DIR = path.join(process.env.XDG_STATE_HOME || path.join(HOME, ".local", "state"), "paseo-plugins", "context-compact");
// Prompt hold (markers, stash, retry requests) shared with the managed UserPromptSubmit hook, and the flag file that
// tells resume-guard "clear-first is armed" ({pid, at}, refreshed on every poll).
const HOLD_DIR = path.join(PLUGIN_STATE_DIR, "hold");
// Last-turn record per agent (recovery window only): turns/<agentId>.json.
const TURNS_DIR = path.join(PLUGIN_STATE_DIR, "turns");
const CLEAR_FIRST_FLAG = path.join(PLUGIN_STATE_DIR, "clear-first.json");
const HOLD_POLL_MS = 5000;
// Hard-ceiling lock markers, read by a PreToolUse hook outside this plugin (contract: shared/lock.ts).
const LOCK_DIR = path.join(PLUGIN_STATE_DIR, "lock");
const ORCH_ROOT = path.join(HOME, ".cache", "orch");

async function listFiles(dir: string): Promise<string[]> {
  try {
    return (await fs.readdir(dir)).map((n) => path.join(dir, n));
  } catch {
    return [];
  }
}

async function transcriptFor(agentId: string): Promise<string | null> {
  for (const projectDir of await listFiles(AGENTS_DIR)) {
    let rec: any;
    try {
      rec = JSON.parse(await fs.readFile(path.join(projectDir, `${agentId}.json`), "utf8"));
    } catch {
      continue;
    }
    const p = rec?.persistence ?? {};
    const sid: string | undefined = p.sessionId ?? rec?.runtimeInfo?.sessionId ?? p.nativeHandle;
    if (!sid) return null;
    for (const dir of await listFiles(CLAUDE_PROJECTS)) {
      const f = path.join(dir, `${sid}.jsonl`);
      let own: { mtimeMs: number };
      try {
        own = await fs.stat(f);
      } catch {
        continue;
      }
      return (await newestSessionIn(dir, sid, own.mtimeMs, agentId)) ?? f;
    }
    return null;
  }
  return null;
}

/** /clear can start a NEW session file (its first user row is the /clear marker) while the agent record still names
 *  the old id. Look in the same project dir for a newer file that starts with a /clear marker and that no other agent
 *  record claims; the newest such file is the agent's current session. Cheap: only files newer than the recorded one
 *  are opened, and only their first 8 KB is read. */
async function newestSessionIn(dir: string, sid: string, ownMtimeMs: number, agentId: string): Promise<string | null> {
  const cands: { id: string; mtimeMs: number; startsWithClear: boolean }[] = [{ id: sid, mtimeMs: ownMtimeMs, startsWithClear: false }];
  for (const f of await listFiles(dir)) {
    if (!f.endsWith(".jsonl")) continue;
    const id = path.basename(f, ".jsonl");
    if (id === sid) continue;
    try {
      const st = await fs.stat(f);
      if (st.mtimeMs <= ownMtimeMs) continue;
      const fh = await fs.open(f, "r");
      try {
        const buf = Buffer.alloc(8192);
        const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
        cands.push({ id, mtimeMs: st.mtimeMs, startsWithClear: startsWithClearMarker(buf.toString("utf8", 0, bytesRead)) });
      } finally {
        await fh.close();
      }
    } catch {
      /* unreadable: ignore */
    }
  }
  if (cands.length === 1) return null;
  const claimed = new Set<string>();
  for (const projectDir of await listFiles(AGENTS_DIR)) {
    for (const n of await listFiles(projectDir)) {
      if (!n.endsWith(".json") || path.basename(n, ".json") === agentId) continue;
      try {
        const p = JSON.parse(await fs.readFile(n, "utf8"))?.persistence ?? {};
        for (const v of [p.sessionId, p.nativeHandle]) if (typeof v === "string") claimed.add(v);
      } catch {
        /* skip */
      }
    }
  }
  const pick = pickSessionFile(sid, cands, claimed);
  return pick && pick !== sid ? path.join(dir, `${pick}.jsonl`) : null;
}

/** Context tokens of the last API call in the transcript tail (input + cache read + cache write), or null. */
export async function lastContextTokens(file: string): Promise<number | null> {
  const fh = await fs.open(file, "r");
  try {
    const { size } = await fh.stat();
    const start = Math.max(0, size - TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    await fh.read(buf, 0, buf.length, start);
    const lines = buf.toString("utf8").split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (!line || !line.includes('"usage"')) continue;
      let row: any;
      try {
        row = JSON.parse(line);
      } catch {
        continue; // the first line of the tail is usually cut
      }
      if (row?.isSidechain) continue;
      const u = row?.message?.usage;
      if (!u || typeof u !== "object") continue;
      const total = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
      if (total > 0) return total;
    }
    return null;
  } finally {
    await fh.close();
  }
}

// Paseo 0.13.0 (#7477) sends agent.turn_ended with an empty `timeline`; fetch the tail when it is empty.
async function turnTimeline<T>(paseo: any, agentId: string, given: readonly T[], limit: number): Promise<readonly T[]> {
  if (given.length > 0) return given;
  const page = await paseo.agents.ref(agentId).timeline.refetch({ direction: "tail", limit, projection: "canonical" });
  return page.entries.map((entry: { item: T }) => entry.item);
}

/** Raw session jsonl (last 50 MB at most: a cut first line is dropped by the delta parser). */
async function readTranscript(agentId: string): Promise<string | null> {
  const file = await transcriptFor(agentId);
  if (!file) return null;
  const fh = await fs.open(file, "r");
  try {
    const { size } = await fh.stat();
    const start = Math.max(0, size - TRANSCRIPT_MAX_BYTES);
    const buf = Buffer.alloc(size - start);
    await fh.read(buf, 0, buf.length, start);
    return buf.toString("utf8");
  } finally {
    await fh.close();
  }
}

/** Last ~1 MB of the session transcript (a fresh /clear marker is at the tail). Path re-resolved on every call. */
async function readTranscriptTail(agentId: string): Promise<string | null> {
  const file = await transcriptFor(agentId);
  if (!file) return null;
  const fh = await fs.open(file, "r");
  try {
    const { size } = await fh.stat();
    const start = Math.max(0, size - 1024 * 1024);
    const buf = Buffer.alloc(size - start);
    await fh.read(buf, 0, buf.length, start);
    return buf.toString("utf8");
  } finally {
    await fh.close();
  }
}

const IDLE_POLL_MS = 500;
const IDLE_SETTLE_MS = 1000;
const IDLE_TIMEOUT_MS = 60_000;

// After `/clear` the agent may flip running -> idle, or (a local command) never visibly leave idle. Wait a short
// settle period, then require two consecutive idle reads.
async function waitIdle(paseo: any, agentId: string): Promise<void> {
  const ref = paseo.agents.ref(agentId);
  const deadline = Date.now() + IDLE_TIMEOUT_MS;
  await new Promise((r) => setTimeout(r, IDLE_SETTLE_MS));
  let idleReads = 0;
  while (Date.now() < deadline) {
    await ref.refresh();
    idleReads = ref.status === "idle" ? idleReads + 1 : 0;
    if (idleReads >= 2) return;
    await new Promise((r) => setTimeout(r, IDLE_POLL_MS));
  }
  throw new Error("agent did not become idle after /clear");
}

export default function contribute(server: PluginServerContext) {
  const settingsHandle = server.registerSettings(contextCompactSettings);
  const nudged = new Map<string, NudgeState>();
  // Lock markers (contract and fail-open rules: shared/lock.ts). The plugin owns the dir: every marker left by an
  // earlier run is deleted now, before any hook runs.
  const lockCtl = createLockController(createLock(fsNode, LOCK_DIR, Date.now), Date.now, (m) => console.log(`[context-compact] ${m}`));
  try {
    lockCtl.start();
  } catch (error) {
    console.error("[context-compact] clearing lock markers at start failed:", (error as Error)?.message ?? error);
  }
  // Agents whose stow delivery (/clear -> idle -> text) is in flight. The /clear ends a turn, so turn_ended fires again
  // while the transcript is still the stale pre-clear one; a nudge check then would hit the fresh session.
  const delivering = new Set<string>();
  const labelStore = createLabelStore();

  async function current(): Promise<ContextCompactSettings | null> {
    try {
      const s = await settingsHandle.read();
      return s.status === "ready" && s.values ? s.values : null;
    } catch {
      return null;
    }
  }

  // stow_handoff: the plugin sends through `paseo.agents.ref(id).send`, which passes no `sourceAgentId`, so Paseo
  // records no agent provenance and `/clear` reaches Claude as a command (see README).
  let sdk: any = null;
  const stow = createStow({
    sendClear: (id) => sdk.agents.ref(id).send("/clear"),
    waitIdle: (id) => waitIdle(sdk, id),
    sendText: (id, text) => sdk.agents.ref(id).send(text),
  }, {
    dir: STOW_DIR,
    fs: fsNode,
    maxAgeMs: STOW_MAX_AGE_MS,
    log: (m) => console.log(`[context-compact] ${m}`),
  });
  // Paseo's plugin API has no data dir, so notes live under the XDG state dir. Pick up notes left by a restart.
  try {
    const n = stow.load();
    if (n > 0) console.log(`[context-compact] loaded ${n} stowed handoff note(s) from ${STOW_DIR}`);
  } catch (error) {
    console.error("[context-compact] loading stowed notes failed:", (error as Error)?.message ?? error);
  }
  // Rotation seed: see shared/rotation.ts. `sdk` is set by the first hook that carries a `paseo`.
  const rotationStatus = async (id: string) => {
    const ref = sdk.agents.ref(id);
    await ref.refresh();
    return ref.status as string | undefined;
  };
  // confirmClear(agentId, sentAtMs, {timeoutMs = 20000, pollMs = 250}): plain code, no model call. Success iff the
  // transcript has a /clear marker row stamped >= sentAtMs - 1 s AND the agent is idle.
  const confirmClear = makeConfirmClear({ readTail: readTranscriptTail, getStatus: rotationStatus });
  const turns = createTurnStore(fsNode, TURNS_DIR);
  const turnStarts = new Map<string, number>();
  const rotation = createRotation({
    sendClear: (id) => sdk.agents.ref(id).send("/clear"),
    confirmClear: (id, sentAtMs) => confirmClear(id, sentAtMs),
    sendText: (id, text) => sdk.agents.ref(id).send(text),
    getStatus: rotationStatus,
    readTranscript,
    // H5c: handoff file + ledger for orchestrated agents (registry lookup); any failure = the previous seed layout.
    handoffContext: async (id) => {
      const ref = sdk.agents.ref(id);
      await ref.refresh();
      return loadHandoffContext(id, { role: roleOf((ref as { title?: unknown }).title) });
    },
    // Entries are {item: {type: "user_message", text}, timestamp: ISO}; a prompt the /clear race dropped is still here.
    readHeldFromTimeline: async (id, sinceMs) => {
      const page = await sdk.agents.ref(id).timeline.refetch({ direction: "tail", limit: 50, projection: "canonical" });
      return timelineUnansweredUserMessages(page?.entries ?? [], sinceMs);
    },
    lastFailedTurnAt: (id) => turns.read(id)?.failedAt,
  }, {
    error: (m) => console.error(`[context-compact] ${m}`),
    dir: ROTATION_DIR,
    holdDir: HOLD_DIR,
    fs: fsNode,
    log: (m) => console.log(`[context-compact] ${m}`),
  });
  // Flag file for resume-guard + retry watcher. The poll is the backstop for fs.watch.
  function writeFlag() {
    try {
      fsNode.mkdirSync(PLUGIN_STATE_DIR, { recursive: true, mode: 0o700 });
      const tmp = `${CLEAR_FIRST_FLAG}.tmp.${process.pid}`;
      fsNode.writeFileSync(tmp, JSON.stringify({ pid: process.pid, at: Date.now() }), { mode: 0o600 });
      fsNode.renameSync(tmp, CLEAR_FIRST_FLAG);
    } catch (error) {
      console.error("[context-compact] writing the clear-first flag failed:", (error as Error)?.message ?? error);
    }
  }
  // Lock upkeep (no SDK needed): a settings change or the ceiling flag turning off releases every lock at once, and a
  // locked agent past its time cap releases even when no turn ends. Never throws.
  async function lockPoll() {
    try {
      const s = await current();
      if (!s) return;
      if (!lockCtl.sync(s)) lockCtl.expireDue(s);
    } catch (error) {
      console.error("[context-compact] lock upkeep failed:", (error as Error)?.message ?? error);
    }
  }
  async function holdPoll() {
    writeFlag();
    await lockPoll();
    try {
      rotation.sweepStale();
      if (!sdk) return; // no hook has carried a `paseo` yet: nothing can run; the request stays for the next poll
      for (const id of await rotation.failOpenExhausted()) console.log(`[context-compact] ${id.slice(0, 8)} hold released: attempts exhausted, held messages delivered`);
      const s = await current();
      for (const id of rotation.retryRequests()) {
        const out = await rotation.retry(id, { provider: "claude", enabled: !!s?.rotationSeed });
        rotation.removeRetry(id); // consumed or rejected; the hook writes a new one on the next held prompt
        console.log(`[context-compact] ${id.slice(0, 8)} retry request: ${out}`);
      }
    } catch (error) {
      console.error("[context-compact] hold poll failed:", (error as Error)?.message ?? error);
    }
  }
  writeFlag();
  const holdTimer = setInterval(() => void holdPoll(), HOLD_POLL_MS);
  holdTimer.unref?.();
  let holdWatcher: fsNode.FSWatcher | null = null;
  try {
    fsNode.mkdirSync(HOLD_DIR, { recursive: true, mode: 0o700 });
    holdWatcher = fsNode.watch(HOLD_DIR, { persistent: false }, (_evt, name) => {
      if (typeof name === "string" && name.endsWith(".retry")) void holdPoll();
    });
    holdWatcher.on("error", () => {
      /* the 5 s poll still runs */
    });
  } catch {
    /* no watcher: the poll covers it */
  }
  try {
    const n = rotation.load();
    if (n > 0) console.log(`[context-compact] ${n} rotation seed(s) pending from ${ROTATION_DIR}; resuming on the first hook`);
  } catch (error) {
    console.error("[context-compact] loading rotation state failed:", (error as Error)?.message ?? error);
  }
  let resumedPending = false;
  function resumeOnce() {
    if (resumedPending || !sdk) return;
    resumedPending = true;
    rotation.resumePending().catch((e) => console.error("[context-compact] resuming rotation seeds failed:", (e as Error)?.message ?? e));
  }
  const stowHandoff = defineAgentTool({
    name: "stow_handoff",
    title: "Stow handoff",
    description:
      "Stow a handoff note, then end your turn. When your turn ends, Paseo clears your context (/clear) and sends the note back to you as your next prompt. Calling it again replaces the earlier note.",
    input: z.object({ text: z.string().describe("The handoff text to receive after the context is cleared") }),
    execute({ text }, { agent, paseo }) {
      sdk = paseo;
      const r = stow.stow(agent.id, text);
      if (r.ok) rotation.recordHandoff(agent.id, text);
      return { text: r.message, isError: !r.ok };
    },
  });

  const removeTools = server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    // turn_ended's agent carries no labels; record them here (fires on create/resume/refresh/import).
    labelStore.record(request.agentId, request.labels);
    sdk = paseo;
    resumeOnce();
    const s = await current();
    // Landing detection (no agent.open.after exists): a "refresh" open of an agent whose status is "error" is the
    // ZeroSub failover reload (the same discriminator resume-guard uses). The sequence runs detached and polls until the
    // agent is idle again, so this hook returns at once and never awaits a write to the opening agent.
    let armError: string | null = null;
    // An agent that moved off Claude (e.g. to antigravity) mid-refresh: its /clear can never be confirmed, so drop the
    // hold and deliver what it stashed instead of leaving a stale marker behind (detached; never awaits the open).
    if (request.provider !== "claude" && rotation.holdEnabled()) {
      void rotation.releaseHeld(request.agentId, `the agent moved to ${request.provider}`);
    }
    if (s?.rotationSeed && request.reason === "refresh" && request.purpose === "interactive" && request.provider === "claude") {
      try {
        // A snapshot read that throws counts as no evidence: a routine refresh is never held on a guess.
        let status: string | undefined;
        let contextTokens: number | undefined;
        let limitNotice = false;
        try {
          const ref = paseo.agents.ref(request.agentId);
          await ref.refresh();
          status = ref.status;
          contextTokens = ref.lastUsage?.contextWindowUsedTokens;
          limitNotice = hasLimitNotice((ref as { lastError?: unknown }).lastError);
        } catch (error) {
          console.error(`[context-compact] ${request.agentId.slice(0, 8)} snapshot read failed, no failover evidence:`, (error as Error)?.message ?? error);
        }
        let failedAt: number | undefined;
        try {
          failedAt = turns.read(request.agentId)?.failedAt;
        } catch {
          failedAt = undefined;
        }
        const recentFailedTurn = typeof failedAt === "number" && Date.now() - failedAt < FAILOVER_TURN_MAX_AGE_MS;
        const clearFirst = shouldClearFirst({
          rotationSeed: s.rotationSeed,
          provider: request.provider,
          purpose: request.purpose,
          reason: request.reason,
          status,
          contextTokens,
          thresholdTokens: s.clearFirstThresholdTokens,
          limitNotice,
          recentFailedTurn,
        });
        if (clearFirst && rotation.recentlySeeded(request.agentId)) {
          console.log(`[context-compact] ${request.agentId.slice(0, 8)} refresh: failover evidence, but refreshed under 10 min ago; no hold`);
        } else if (clearFirst) {
          // Arm the prompt hold BEFORE returning (the session launches after this hook): any prompt that reaches the
          // agent from now on is stashed by the managed hook until the clear is confirmed and the seed is sent.
          // Fail closed: if the marker cannot be written, nothing starts and the open is refused (resume-guard also
          // refuses an errored large agent without an armed marker).
          try {
            rotation.arm(request.agentId);
          } catch (error) {
            armError = (error as Error)?.message ?? String(error);
          }
          if (armError === null) {
            rotation
              .onReloaded(request.agentId, { provider: request.provider, enabled: true })
              .then((o) => console.log(`[context-compact] ${request.agentId.slice(0, 8)} rotation seed: ${o}`))
              .catch((e) => console.error("[context-compact] rotation seed crashed:", (e as Error)?.message ?? e));
          }
        }
      } catch (error) {
        console.error("[context-compact] rotation status read failed:", (error as Error)?.message ?? error);
      }
      if (armError !== null) {
        console.error(`[context-compact] ${request.agentId.slice(0, 8)} could not arm the prompt hold: ${armError}`);
        throw new Error(`Could not prepare this agent's context refresh (${armError}); nothing was sent to it. Try opening it again.`);
      }
    }
    if (!s || !s.enabled || !s.providers.includes(request.provider)) return undefined;
    if (request.purpose !== "interactive") return undefined;
    return { ...request, tools: [...request.tools, stowHandoff] };
  });

  // A closed agent's labels are re-recorded by agent.open.before on resume, so dropping them here cannot lose data.
  const removeClose = server.on("agent.closed", async ({ agent }) => {
    labelStore.forget(agent.id);
    lockCtl.forget(agent.id, "agent closed");
  });

  // agent.archive.after: the hold marker, stash and retry request of an archived agent go.
  const removeArchive = server.on("agent.archived", ({ agent }) => {
    try {
      rotation.forget(agent.id);
      lockCtl.forget(agent.id, "agent archived");
      nudged.delete(agent.id);
      turns.forget(agent.id);
      turnStarts.delete(agent.id);
    } catch (error) {
      console.error("[context-compact] archive cleanup failed:", (error as Error)?.message ?? error);
    }
  });

  const removeOpen = server.before("agent.session_open", async ({ request }) => {
    const s = await current();
    if (!s || !providerMatches(s, request.provider)) return undefined;
    if (request.purpose !== "interactive") return undefined;
    const env = compactEnv(s);
    console.log(
      `[context-compact] ${request.agentId.slice(0, 8)} ${request.provider} ${request.reason}: compact at ${s.compactPct}% of ${s.windowTokens}`,
    );
    return { ...request, env: { ...request.env, ...env } };
  });

  const removeTurnStart = server.on("agent.turn_started", ({ agent }) => {
    turnStarts.set(agent.id, Date.now());
  });

  const removeTurn = server.on("agent.turn_ended", async (event, { paseo }) => {
    const { agent, outcome } = event;
    sdk = paseo;
    // Log and record every turn end (before any early return). The record only starts the held-message recovery window.
    {
      const endedAt = Date.now();
      const startedAt = turnStarts.get(agent.id);
      turnStarts.delete(agent.id);
      console.log(
        `[context-compact] turn_ended ${agent.id.slice(0, 8)} kind=${outcome.kind} dur=${startedAt === undefined ? "?" : endedAt - startedAt}`,
      );
      try {
        turns.record(agent.id, outcome.kind, endedAt, startedAt);
      } catch (error) {
        console.error(`[context-compact] ${agent.id.slice(0, 8)} turn record not written:`, (error as Error)?.message ?? error);
      }
    }
    // Hooks have a 30 s timeout; run the clear -> idle -> text sequence detached. The entry is deleted
    // synchronously, so a second turn_ended cannot repeat it.
    if (stow.has(agent.id) && outcome.kind === "completed") {
      delivering.add(agent.id); // synchronously, before the /clear can end a turn
      stow
        .onTurnEnded(agent.id, outcome.kind)
        .then((delivered) => {
          // The fresh context starts clean: re-arm. Not on failure, so the next nudge can still recover.
          if (delivered) {
            nudged.delete(agent.id);
            lockCtl.forget(agent.id, "handoff delivered, context cleared"); // the seeded agent must be free to work
          }
        })
        .catch((error) =>
          console.error(`[context-compact] ${agent.id.slice(0, 8)} stow handoff failed:`, (error as Error)?.message ?? error),
        )
        .finally(() => delivering.delete(agent.id));
      return;
    }
    if (delivering.has(agent.id) || rotation.busy(agent.id)) return; // the /clear's own turn end: stale transcript, no nudge check
    try {
      const s = await current();
      if (!s) return;
      const labelled = labelStore.withLabels(agent);
      const nudgeOk = turnEligible(s, labelled, outcome.kind);
      const lockOk = lockEligible(s, labelled, outcome.kind);
      // A settings change or the flag turning off releases every lock before this turn is judged.
      lockCtl.sync(s);
      // Agent no longer eligible (e.g. flag off, label gone) while locked: release it so it is never stuck.
      if (lockCtl.status.has(agent.id) && !lockEligible(s, labelled, "completed")) lockCtl.forget(agent.id, "lock disabled or agent ineligible");
      if (!nudgeOk && !lockOk) return;

      const file = await transcriptFor(agent.id);
      if (!file) return;
      let tokens = await lastContextTokens(file);
      if (tokens === null) {
        await new Promise((r) => setTimeout(r, FLUSH_RETRY_MS));
        tokens = await lastContextTokens(file);
      }
      // Unreadable count: no lock action and no nudge, as before (fail open).
      if (tokens === null) return;
      const pct = contextPct(tokens, s.windowTokens);

      // Lock first: a locked agent gets the lock directive on EVERY turn end (never one-shot, and not suppressed by the
      // echo guard: the previous directive is exactly what it answered). The directive is the floor: marker errors are
      // caught inside the controller and never stop it. At a cap the lock ends and the plain nudges below take over.
      if (lockOk || lockCtl.status.has(agent.id)) {
        const task = safeTask(labelled.labels?.["studio.task"]);
        const orchDir = task ? path.join(ORCH_ROOT, task) : ORCH_ROOT;
        const stowAvail = s.enabled && s.providers.includes(agent.provider);
        const parent = (agent as { parentAgentId?: string | null }).parentAgentId ?? null;
        const out = lockCtl.turn(agent.id, tokens, s, { task, orchDir, stow: stowAvail, parent });
        if (out.action === "unlock") nudged.delete(agent.id);
        if (out.directive) {
          if (out.action === "lock") console.log(`[context-compact] ${agent.id.slice(0, 8)} LOCKED at ${tokens} tokens (ceiling ${s.hardCeilingTokens})`);
          await paseo.agents.ref(agent.id).send(buildLockText(s, { tokens, orchDir, task, parent, stow: stowAvail, minutes: out.minutes }), { activeTurnBehavior: "queue" });
          await logFire({ agentId: agent.id, sessionId: path.basename(file, ".jsonl"), title: (agent as { title?: unknown }).title, verdict: out.action });
          return;
        }
      }
      if (!nudgeOk) return;

      const prev = nudged.get(agent.id) ?? FRESH_NUDGE;
      const st: NudgeState = prev.level >= 1 ? { ...prev, turns: prev.turns + 1 } : prev;
      const verdict = classifyTokens(tokens, s, st);
      if (verdict === "rearm") {
        nudged.delete(agent.id); // compacted (or never got there): re-arm
        return;
      }
      if (verdict === "skip") {
        if (st !== prev) nudged.set(agent.id, st);
        return;
      }
      // The nudge's own turn ends here too; it is covered by `nudged`, but never answer a nudge with a nudge.
      const timeline = await turnTimeline(paseo, agent.id, event.timeline, 50);
      const lastPrompt = [...timeline].reverse().find((item) => item.type === "user_message") as { text?: string } | undefined;
      if (isNudgeEcho(lastPrompt?.text)) {
        if (st !== prev) nudged.set(agent.id, st);
        return;
      }

      nudged.set(agent.id, { level: verdict === "hard" ? 2 : 1, lastTokens: tokens, turns: 0 });
      await paseo.agents.ref(agent.id).send(buildNudgeText(s, pct, verdict, tokens), { activeTurnBehavior: "queue" });
      await logFire({ agentId: agent.id, sessionId: path.basename(file, ".jsonl"), title: (agent as { title?: unknown }).title, verdict });
      console.log(`[context-compact] ${agent.id.slice(0, 8)} at ${pct}% (${tokens} tokens): ${verdict} handoff nudge sent`);
    } catch (error) {
      console.error(`[context-compact] ${agent.id.slice(0, 8)} turn_ended failed:`, (error as Error)?.message ?? error);
    }
  });

  return () => {
    removeOpen();
    removeTools();
    removeTurn();
    removeTurnStart();
    removeClose();
    removeArchive();
    clearInterval(holdTimer);
    holdWatcher?.close();
  };
}

import type { PluginServerContext } from "@getpaseo/plugin/server";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CLOSE_DEBOUNCE_MS, DEFAULT_DELAY_MS, POLL_MS, STARTUP_GRACE_MS, childErrorText, clearOnSuccess, incidentKey,
  isNormalFinish, isWorker, parentOf, parentToAlert, parseDelay, reminderText, seedOnFirstPass, shouldNudge, trimReported,
  type ChildState, type IncidentKind, type Labels, type Reported,
} from "./shared/decision";

// idle-worker-reminder: WARN ONLY. Never archives. After a worker's turn ends and nothing happens for the delay,
// append one timeline row to the worker and send one line to its parent. A new turn re-arms; an archive cancels.
// turn_ended's agent has no labels, so labels are recorded from agent.session_open (same trick as context-compact).

const DELAY_FILE = path.join(
  process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state"),
  "paseo-plugins", "idle-worker-reminder", "delay_ms",
);

// The SDK type comes from the hook context (@getpaseo/client is not installed here).
type HookHandler = Parameters<PluginServerContext["addHook"]>[1];
type PaseoApi = Parameters<HookHandler>[1]["paseo"];

const REPORTED_FILE = path.join(path.dirname(DELAY_FILE), "reported.json");

function loadReported(): Reported {
  try { return JSON.parse(fs.readFileSync(REPORTED_FILE, "utf8")) as Reported; } catch { return {}; }
}
function saveReported(r: Reported) {
  try {
    fs.mkdirSync(path.dirname(REPORTED_FILE), { recursive: true });
    fs.writeFileSync(REPORTED_FILE, JSON.stringify(trimReported(r)));
  } catch (e) { console.error("[idle-worker-reminder] save reported failed:", (e as Error)?.message ?? e); }
}

function delayMs(): number {
  let fromFile: number | null = null;
  try { fromFile = parseDelay(fs.readFileSync(DELAY_FILE, "utf8")); } catch { /* no file */ }
  return fromFile ?? parseDelay(process.env.IDLE_WORKER_REMINDER_MS) ?? DEFAULT_DELAY_MS;
}

export default function contribute(server: PluginServerContext) {
  const labels = new Map<string, Labels>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();

  const cancel = (id: string) => {
    const t = timers.get(id);
    if (t) clearTimeout(t);
    timers.delete(id);
  };

  const removeOpen = server.before("agent.session_open", ({ request }) => {
    labels.set(request.agentId, { ...request.labels });
    return undefined;
  });
  const removeStart = server.on("agent.turn_started", ({ agent }) => cancel(agent.id));
  const removeArchive = server.on("agent.archived", ({ agent }) => { cancel(agent.id); labels.delete(agent.id); });
  const removeClosed = server.on("agent.closed", ({ agent }) => cancel(agent.id));

  const removeEnd = server.on("agent.turn_ended", ({ agent, outcome }, { paseo }) => {
    cancel(agent.id);
    if (outcome.kind !== "completed") return;
    const l = labels.get(agent.id);
    if (!isWorker(agent, l)) return;
    const parent = parentOf(agent, l)!;
    const delay = delayMs();
    const id = agent.id;
    const timer = setTimeout(async () => {
      timers.delete(id); // fires once; only a new turn_ended re-arms
      const text = reminderText(id, delay);
      try {
        await paseo.agents.ref(id).timeline.append({
          type: "plugin", id: "idle-reminder", kind: "idle-worker-reminder", version: 1,
          data: { text, at: new Date().toISOString() },
        });
      } catch (e) { console.error("[idle-worker-reminder] timeline append failed:", (e as Error)?.message ?? e); }
      try {
        await paseo.agents.ref(parent).send(text);
        console.log(`[idle-worker-reminder] ${id.slice(0, 8)} -> ${parent.slice(0, 8)}: ${text}`);
      } catch (e) { console.error("[idle-worker-reminder] send to parent failed:", (e as Error)?.message ?? e); }
    }, delay);
    timers.set(id, timer);
  });

  // ---- child error / unexpected exit alert: ONE nudge to the parent per incident (see shared/decision.ts) ----
  const startedAt = Date.now();
  const reported = loadReported();
  const states = new Map<string, ChildState>();
  const archived = new Set<string>();
  const closeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  let api: PaseoApi | null = null; // hooks hand us the SDK; the poller starts working after the first hook fires
  const meta = new Map<string, { title: string | null; cwd: string | null }>();

  const stateOf = (id: string): ChildState => {
    let st = states.get(id);
    if (!st) { st = { running: false, last: null }; states.set(id, st); }
    return st;
  };

  const nudge = async (
    paseo: PaseoApi,
    id: string, parent: string, kind: IncidentKind, turnId: string | null, error?: string | null,
  ) => {
    if (!shouldNudge(reported, id, kind, turnId)) return;
    reported[id] = incidentKey(kind, turnId); // record first: concurrent hooks and the poller must not double-send
    saveReported(reported);
    const m = meta.get(id);
    const text = childErrorText({ id, title: m?.title ?? null, kind, error, cwd: m?.cwd ?? null });
    try {
      await paseo.agents.ref(parent).send(text);
      console.log(`[idle-worker-reminder] child-error ${id.slice(0, 8)} -> ${parent.slice(0, 8)} (${kind})`);
    } catch (e) { console.error("[idle-worker-reminder] child-error send failed:", (e as Error)?.message ?? e); }
  };

  const removeTurnBefore = server.addHook("agent.turn.before", async ({ agent }, { paseo }) => {
    api = paseo;
    stateOf(agent.id).running = true;
    meta.set(agent.id, { title: agent.title, cwd: agent.cwd });
  });
  const removeTurnAfter = server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, { paseo }) => {
    api = paseo;
    const st = stateOf(agent.id);
    st.running = false;
    st.last = outcome.kind;
    meta.set(agent.id, { title: agent.title, cwd: agent.cwd });
    if (outcome.kind === "completed") { if (reported[agent.id] !== undefined) { clearOnSuccess(reported, agent.id); saveReported(reported); } return; }
    if (outcome.kind !== "failed") return;
    const parent = parentToAlert(agent, labels.get(agent.id));
    if (parent) await nudge(paseo, agent.id, parent, "failed", turnId, outcome.error.message);
  });
  const removeArchive2 = server.addHook("agent.archive.after", async ({ agent }, { paseo }) => {
    api = paseo;
    archived.add(agent.id);
    const t = closeTimers.get(agent.id);
    if (t) clearTimeout(t);
    closeTimers.delete(agent.id);
  });
  const removeClose2 = server.addHook("agent.close.after", async ({ agent }, { paseo }) => {
    api = paseo;
    meta.set(agent.id, { title: agent.title, cwd: agent.cwd });
    if (Date.now() - startedAt < STARTUP_GRACE_MS) return; // daemon / plugin load storm
    const parent = parentToAlert(agent, labels.get(agent.id));
    if (!parent) return;
    const prior = closeTimers.get(agent.id);
    if (prior) clearTimeout(prior);
    const t = setTimeout(() => {
      closeTimers.delete(agent.id);
      if (isNormalFinish(states.get(agent.id), archived.has(agent.id))) return; // archive.after may arrive first
      void nudge(paseo, agent.id, parent, "closed", null);
    }, CLOSE_DEBOUNCE_MS);
    t.unref?.();
    closeTimers.set(agent.id, t);
  });

  let firstPass = true; // the first poll only records incidents already present at load
  // Safety net: catches a status that no hook reported (e.g. error set outside a turn).
  const poll = setInterval(async () => {
    if (!api) return;
    const paseo = api;
    try {
      const page = await paseo.agents.list();
      let seeded = false;
      for (const { agent } of page.entries) {
        if (agent.archivedAt || archived.has(agent.id)) continue;
        const a = agent as unknown as { parentAgentId?: string | null; background?: boolean; labels?: Labels; title?: string | null; cwd?: string | null; lastError?: unknown };
        const parent = parentToAlert({ parentAgentId: a.parentAgentId ?? null, background: a.background }, a.labels ?? labels.get(agent.id));
        if (!parent) continue;
        meta.set(agent.id, { title: a.title ?? null, cwd: a.cwd ?? null });
        const status = String(agent.status);
        if (status === "error") {
          const e = a.lastError as { message?: string } | string | null | undefined;
          if (seedOnFirstPass(reported, agent.id, "error-status", firstPass)) { seeded = true; continue; }
          await nudge(paseo, agent.id, parent, "error-status", null, typeof e === "string" ? e : e?.message ?? null);
        } else if (status === "closed" && !isNormalFinish(states.get(agent.id), false)) {
          if (seedOnFirstPass(reported, agent.id, "closed", firstPass)) { seeded = true; continue; }
          await nudge(paseo, agent.id, parent, "closed", null);
        }
      }
      if (seeded) saveReported(reported);
      firstPass = false;
    } catch (e) { console.error("[idle-worker-reminder] poll failed:", (e as Error)?.message ?? e); }
  }, POLL_MS);
  poll.unref?.();

  return () => {
    for (const id of [...timers.keys()]) cancel(id);
    for (const t of closeTimers.values()) clearTimeout(t);
    closeTimers.clear();
    clearInterval(poll);
    removeOpen(); removeStart(); removeArchive(); removeClosed(); removeEnd();
    removeTurnBefore(); removeTurnAfter(); removeArchive2(); removeClose2();
  };
}

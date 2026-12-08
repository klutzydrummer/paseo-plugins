import type { PluginServerContext } from "@getpaseo/plugin/server";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CLOSE_DEBOUNCE_MS, DEFAULT_DELAY_MS, POLL_MS, STARTUP_GRACE_MS, childErrorText, classifyError, clearOnSuccess,
  decodeStore, deliverOrQueue, encodeStore, failedKey, incidentKey, isNormalFinish, isParentLimited, isWorker, parentOf,
  parentToAlert, parseDelay, reminderText, seedOnFirstPass, shouldNudge, takePending,
  type ChildState, type ErrorCause, type IncidentKind, type Labels, type Pending, type Reported, type Store,
} from "./shared/decision";
import { PING_POLL_MS } from "./shared/ping";
import { RELAY_SCAN_LIMIT, backgroundCountOf, type TimelineEntryLike } from "./shared/relay";
import { newPingState, relayPings } from "./server/ping";
import { createRelay } from "./server/relay";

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

function loadStore(): Store {
  try { return decodeStore(fs.readFileSync(REPORTED_FILE, "utf8")); } catch { return { reported: {}, pending: {}, limited: [] }; }
}
function saveStore(r: Reported, p: Pending, l: Set<string>) {
  try {
    fs.mkdirSync(path.dirname(REPORTED_FILE), { recursive: true });
    fs.writeFileSync(REPORTED_FILE, encodeStore(r, p, l));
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
        await paseo.agents.ref(parent).send(text, { activeTurnBehavior: "queue" });
        console.log(`[idle-worker-reminder] ${id.slice(0, 8)} -> ${parent.slice(0, 8)}: ${text}`);
      } catch (e) { console.error("[idle-worker-reminder] send to parent failed:", (e as Error)?.message ?? e); }
    }, delay);
    timers.set(id, timer);
  });

  // ---- child error / unexpected exit alert: ONE nudge to the parent per incident (see shared/decision.ts) ----
  const startedAt = Date.now();
  const store = loadStore();
  const { reported, pending } = store;
  // Agents whose last turn failed on an account limit. Only a completed turn or an archive clears an entry.
  const limited = new Set<string>(store.limited);
  const saveReported = (r: Reported) => saveStore(r, pending, limited);
  const lastSentAt = new Map<string, number>(); // parent -> last child-error send (backstop rate cap)
  const states = new Map<string, ChildState>();
  const archived = new Set<string>();
  const closeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  let api: PaseoApi | null = null; // hooks hand us the SDK; the poller starts working after the first hook fires
  const meta = new Map<string, { title: string | null; cwd: string | null }>();

  // Final-reply relay (server/relay.ts): a child that ends a turn without messaging its parent has its last reply
  // forwarded to the parent after RELAY_GRACE_MS. It does not replace the idle reminder above: that one asks the
  // parent to archive a worker that stayed quiet for the full delay; this one delivers what the worker said.
  const relay = createRelay({
    refetch: async (id) => {
      if (!api) throw new Error("no SDK handle yet");
      const r = await api.agents.ref(id).timeline.refetch({ direction: "tail", limit: RELAY_SCAN_LIMIT, projection: "projected" });
      return { entries: r.entries as unknown as TimelineEntryLike[] };
    },
    listAgents: async () => { if (!api) throw new Error("no SDK handle yet"); return (await api.agents.list()).entries; },
    send: async (parent, text) => { if (!api) throw new Error("no SDK handle yet"); await api.agents.ref(parent).send(text, { activeTurnBehavior: "queue" }); },
    isLimited: (parent, p) => isParentLimited(limited, parent, p),
    // backgroundWork is not in the SDK typings: read it from the list entry, else from a refreshed ref; unknown => null (relay).
    backgroundCount: async (id, listed) => {
      const fromList = backgroundCountOf(listed);
      if (fromList !== null || !api) return fromList;
      const ref = api.agents.ref(id) as unknown as { refresh?: () => Promise<unknown>; backgroundWork?: unknown; agent?: unknown; snapshot?: unknown };
      await ref.refresh?.();
      return backgroundCountOf(ref) ?? backgroundCountOf(ref.agent) ?? backgroundCountOf(ref.snapshot);
    },
    log: (m) => console.log(`[idle-worker-reminder] ${m}`),
  });

  const stateOf = (id: string): ChildState => {
    let st = states.get(id);
    if (!st) { st = { running: false, last: null }; states.set(id, st); }
    return st;
  };

  const nudge = async (
    paseo: PaseoApi,
    id: string, parent: string, kind: IncidentKind, turnId: string | null, error?: string | null,
    cause: ErrorCause = "other",
  ) => {
    if (!shouldNudge(reported, id, kind, turnId, cause)) return;
    // record first: concurrent hooks and the poller must not double-send
    reported[id] = kind === "failed" ? failedKey(turnId, cause) : incidentKey(kind, turnId);
    saveReported(reported);
    const m = meta.get(id);
    const full = childErrorText({ id, title: m?.title ?? null, kind, error, cwd: m?.cwd ?? null });
    // A parent at its limit cannot act; a send would only fail its turn (and its finish notice can wake the child).
    let atLimit = limited.has(parent);
    if (!atLimit) {
      try {
        const page = await paseo.agents.list();
        const p = page.entries.find((e: { agent: { id: string } }) => e.agent.id === parent)?.agent as unknown as { status?: string; lastError?: unknown } | undefined;
        atLimit = p ? isParentLimited(limited, parent, p) : false;
      } catch { /* unknown: send */ }
    }
    const text = deliverOrQueue(pending, parent, full, { atLimit, lastSentAt: lastSentAt.get(parent), now: Date.now() });
    const what = `child-error ${id.slice(0, 8)} -> ${parent.slice(0, 8)} (${kind})`;
    if (text === null) {
      saveReported(reported);
      console.log(`[idle-worker-reminder] ${what} queued${atLimit ? ": parent at limit" : ""}`);
      return;
    }
    await sendNotice(paseo, parent, text, what);
  };

  // Parent-bound sends use activeTurnBehavior "queue": the default steers a running turn and aborts its in-flight tool call.
  const sendNotice = async (paseo: PaseoApi, parent: string, text: string, what: string) => {
    lastSentAt.set(parent, Date.now());
    saveReported(reported);
    try {
      await paseo.agents.ref(parent).send(text, { activeTurnBehavior: "queue" });
      console.log(`[idle-worker-reminder] ${what}`);
    } catch (e) { console.error("[idle-worker-reminder] child-error send failed:", (e as Error)?.message ?? e); }
  };

  const removeTurnBefore = server.addHook("agent.turn.before", async ({ agent }, { paseo }) => {
    api = paseo;
    stateOf(agent.id).running = true;
    relay.turnStarted(agent.id);
    meta.set(agent.id, { title: agent.title, cwd: agent.cwd });
  });
  const removeTurnAfter = server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, { paseo }) => {
    api = paseo;
    const st = stateOf(agent.id);
    st.running = false;
    st.last = outcome.kind;
    meta.set(agent.id, { title: agent.title, cwd: agent.cwd });
    if (outcome.kind === "failed" && classifyError(outcome.error.message) === "limit") {
      if (!limited.has(agent.id)) { limited.add(agent.id); saveReported(reported); }
    } else if (outcome.kind === "completed" && limited.delete(agent.id)) saveReported(reported);
    if (outcome.kind === "completed") {
      relay.arm({ id: agent.id, parent: parentToAlert(agent, labels.get(agent.id)), title: agent.title, turnId });
    }
    if (outcome.kind === "completed") { if (reported[agent.id] !== undefined) { clearOnSuccess(reported, agent.id); saveReported(reported); } return; }
    if (outcome.kind !== "failed") return;
    const parent = parentToAlert(agent, labels.get(agent.id));
    const msg = outcome.error.message;
    if (parent) await nudge(paseo, agent.id, parent, "failed", turnId, msg, classifyError(msg));
  });
  const removeArchive2 = server.addHook("agent.archive.after", async ({ agent }, { paseo }) => {
    api = paseo;
    archived.add(agent.id);
    relay.cancel(agent.id);
    const hadPending = pending[agent.id] !== undefined;
    delete pending[agent.id];
    if (limited.delete(agent.id) || hadPending) saveReported(reported);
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
      // Deliver each queued notice once, after the parent left its limit: a reset or rotation is followed by a
      // seed or resume turn that completes. A status that merely is not error does not count.
      for (const parent of Object.keys(pending)) {
        const p = page.entries.find((e: { agent: { id: string } }) => e.agent.id === parent)?.agent as unknown as { status?: string; lastError?: unknown; archivedAt?: unknown } | undefined;
        if (!p || p.archivedAt) { delete pending[parent]; limited.delete(parent); saveReported(reported); continue; }
        const atLimit = isParentLimited(limited, parent, p);
        const text = takePending(pending, parent, { atLimit, lastSentAt: lastSentAt.get(parent), now: Date.now() });
        if (text !== null) await sendNotice(paseo, parent, text, `child-error queued -> ${parent.slice(0, 8)} delivered`);
      }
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

  // Sandbox PING relay (see server/ping.ts): guests drop a PING file; the parent gets it as labelled data.
  const pingState = newPingState();
  const orchRoot = path.join(os.homedir(), ".cache", "orch");
  let pinging = false;
  const pingPoll = setInterval(async () => {
    if (!api || pinging) return;
    pinging = true;
    const paseo = api;
    try {
      const page = await paseo.agents.list();
      const sent = await relayPings({
        entries: page.entries, root: orchRoot, state: pingState,
        send: (parent, text) => paseo.agents.ref(parent).send(text, { activeTurnBehavior: "queue" }).then(() => undefined),
        log: (m) => console.log(`[idle-worker-reminder] ${m}`),
      });
      for (const id of sent) relay.pinged(id);
      for (const id of sent) console.log(`[idle-worker-reminder] ping ${id.slice(0, 8)} relayed`);
    } catch (e) { console.error("[idle-worker-reminder] ping poll failed:", (e as Error)?.message ?? e); }
    finally { pinging = false; }
  }, PING_POLL_MS);
  pingPoll.unref?.();

  return () => {
    clearInterval(pingPoll);
    relay.close();
    for (const id of [...timers.keys()]) cancel(id);
    for (const t of closeTimers.values()) clearTimeout(t);
    closeTimers.clear();
    clearInterval(poll);
    removeOpen(); removeStart(); removeArchive(); removeClosed(); removeEnd();
    removeTurnBefore(); removeTurnAfter(); removeArchive2(); removeClose2();
  };
}

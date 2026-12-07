export type Labels = Record<string, string>;
export const DEFAULT_DELAY_MS = 10 * 60 * 1000;

export function parentOf(agent: { parentAgentId: string | null }, labels: Labels | undefined): string | null {
  return agent.parentAgentId ?? labels?.["paseo.parent-agent-id"] ?? null;
}

/** A worker has a parent, a studio.task or studio.readonly label, and is not a manager. */
export function isWorker(agent: { parentAgentId: string | null }, labels: Labels | undefined): boolean {
  if (!labels || !parentOf(agent, labels)) return false;
  if (labels["studio.role"] === "mm") return false;
  return Boolean(labels["studio.task"]) || Boolean(labels["studio.readonly"]);
}

export function parseDelay(raw: string | undefined | null): number | null {
  if (raw == null) return null;
  const n = Number(String(raw).trim());
  return Number.isFinite(n) && n >= 1000 ? Math.floor(n) : null;
}

export function reminderText(id: string, delayMs: number): string {
  const min = delayMs >= 60_000 ? Math.round(delayMs / 60_000) : delayMs / 1000;
  const unit = delayMs >= 60_000 ? "min" : "s";
  return `worker ${id.slice(0, 8)} idle ~${min} ${unit}: archive if accepted`;
}

// ---- child error / unexpected exit alert ----

export type IncidentKind = "failed" | "closed" | "error-status";
export type LastOutcome = "completed" | "failed" | "canceled" | null;
/** What the plugin has seen of a child's turns; `running` is true between turn.before and turn.after. */
export interface ChildState { running: boolean; last: LastOutcome }

export const CLOSE_DEBOUNCE_MS = 3000;
export const STARTUP_GRACE_MS = 10_000;
export const POLL_MS = 60_000;
export const ERROR_TEXT_MAX = 300;

/** Skip background agents; otherwise any child with a parent (label or agent.parentAgentId), managers included. */
export function parentToAlert(
  agent: { parentAgentId: string | null; background?: boolean },
  labels: Labels | undefined,
): string | null {
  if (agent.background) return null;
  return parentOf(agent, labels);
}

/**
 * A close is a normal finish when the child was archived, or when it was sitting idle after a completed turn
 * (or a canceled one: the parent did that). It is an incident when a turn was running, or the last turn failed.
 * A child that was never seen running or finishing is not an incident: nothing says it was mid-work.
 */
export function isNormalFinish(state: ChildState | undefined, archived: boolean): boolean {
  if (archived) return true;
  if (!state) return true;
  if (state.running) return false;
  return state.last !== "failed";
}

/** In-memory + persisted record of the incident already reported for each child (one entry per child). */
export type Reported = Record<string, string>;

export function incidentKey(kind: IncidentKind, turnId: string | null): string {
  return `${kind}:${turnId ?? "-"}`;
}

/** CLI limit notices (copied from resume-guard/shared/decision.ts; plugins do not share code). */
const LIMIT_NOTICE = /\byou['’]ve (?:hit|reached) your [^\n]{0,60}?limit\b|\busage limit has been reached\b/i;
/** The process was killed (a ZeroSub rotation ends it with exit 143) or stopped without a reason. */
const KILLED = /\bexit code 143\b|\bstopped unexpectedly\b/i;

export type ErrorCause = "limit" | "killed" | "other";

export function classifyError(msg: string | null | undefined): ErrorCause {
  if (!msg) return "other";
  if (LIMIT_NOTICE.test(msg)) return "limit";
  if (KILLED.test(msg)) return "killed";
  return "other";
}

/** Recorded key of a failed turn: a limit failure is one incident whatever its turnId; others key on the turn. */
export function failedKey(turnId: string | null, cause: ErrorCause): string {
  return cause === "limit" ? incidentKey("failed", "limit") : incidentKey("failed", turnId);
}

/**
 * One nudge per child per incident. A failed turn is a new incident when its key differs from the reported one,
 * except that an open limit record also absorbs later limit and killed failures (a child at its limit fails once
 * per wake, each wake with a new turnId; a rotation then kills it with exit 143) until a completed turn clears it.
 * Closed / error-status reports never repeat while any incident is still recorded for the child.
 */
export function shouldNudge(
  reported: Reported, id: string, kind: IncidentKind, turnId: string | null, cause: ErrorCause = "other",
): boolean {
  const prior = reported[id];
  if (prior === undefined) return true;
  if (kind !== "failed") return false;
  if (prior === failedKey(null, "limit") && cause !== "other") return false;
  return prior !== failedKey(turnId, cause);
}

// ---- parent at its limit: queue instead of sending ----

/** One queued notice per parent; lines merge, newest kept. */
export type Pending = Record<string, string>;
export const PENDING_MAX = 2000;
export const PARENT_SEND_GAP_MS = 60_000;

/** The parent cannot act on a notice: its status is error because of an account limit. */
export function parentAtLimit(p: { status?: string | null; lastError?: unknown }): boolean {
  if (String(p.status) !== "error") return false;
  const e = p.lastError as { message?: string } | string | null | undefined;
  return classifyError(typeof e === "string" ? e : e?.message ?? null) === "limit";
}

export function queueNotice(pending: Pending, parent: string, text: string, max = PENDING_MAX): void {
  const lines = pending[parent] ? pending[parent]!.split("\n") : [];
  if (!lines.includes(text)) lines.push(text);
  while (lines.length > 1 && lines.join("\n").length > max) lines.shift();
  pending[parent] = lines.join("\n").slice(-max);
}

export interface SendGate { atLimit: boolean; lastSentAt: number | undefined; now: number }
const tooSoon = (s: SendGate) => s.lastSentAt !== undefined && s.now - s.lastSentAt < PARENT_SEND_GAP_MS;

/**
 * The text to send now, or null after queueing it: queued when the parent is at its limit or got a child-error send
 * less than PARENT_SEND_GAP_MS ago. A notice already queued for the parent goes out with this one.
 */
export function deliverOrQueue(pending: Pending, parent: string, text: string, s: SendGate): string | null {
  if (s.atLimit || tooSoon(s)) { queueNotice(pending, parent, text); return null; }
  if (pending[parent] === undefined) return text;
  queueNotice(pending, parent, text);
  const merged = pending[parent]!;
  delete pending[parent];
  return merged;
}

/** Poll: hand back a parent's queued notice once (and drop it) when the parent is no longer at its limit. */
export function takePending(pending: Pending, parent: string, s: SendGate): string | null {
  const text = pending[parent];
  if (text === undefined || s.atLimit || tooSoon(s)) return null;
  delete pending[parent];
  return text;
}

/** reported.json holds { reported, pending }. An older file is a bare reported map. */
/**
 * A parent is at its limit when its last turn failed on the limit (only a completed turn or an archive clears that;
 * a rotation or reset is followed by a seed or resume turn that completes) or its status says so.
 */
export function isParentLimited(limited: ReadonlySet<string>, parent: string, p: { status?: string | null; lastError?: unknown }): boolean {
  return limited.has(parent) || parentAtLimit(p);
}

export interface Store { reported: Reported; pending: Pending; limited: string[] }

/** reported.json holds { reported, pending, limited }. An older file is a bare reported map or lacks fields. */
export function encodeStore(reported: Reported, pending: Pending, limited: Iterable<string> = []): string {
  return JSON.stringify({ reported: trimReported(reported), pending: trimReported(pending), limited: [...limited].slice(-500) });
}
export function decodeStore(raw: string): Store {
  const empty = (): Store => ({ reported: {}, pending: {}, limited: [] });
  try {
    const o = JSON.parse(raw) as Record<string, unknown> | null;
    if (!o || typeof o !== "object") return empty();
    const r = o.reported;
    if (r && typeof r === "object" && !Array.isArray(r)) {
      const l = Array.isArray(o.limited) ? o.limited.filter((x): x is string => typeof x === "string") : [];
      return { reported: r as Reported, pending: (o.pending as Pending | undefined) ?? {}, limited: l };
    }
    return { reported: o as Reported, pending: {}, limited: [] };
  } catch { return empty(); }
}

/**
 * First poll after plugin load: record an already-present incident without sending, so only incidents that start
 * after load nudge. Returns true when it seeded (caller must not send). Never overwrites an existing record.
 */
export function seedOnFirstPass(reported: Reported, id: string, kind: IncidentKind, firstPass: boolean): boolean {
  if (!firstPass) return false;
  if (reported[id] === undefined) reported[id] = incidentKey(kind, null);
  return true;
}

/** A successful turn ends the incident. */
export function clearOnSuccess(reported: Reported, id: string): void { delete reported[id]; }

export function trimReported(reported: Reported, max = 500): Reported {
  const keys = Object.keys(reported);
  if (keys.length <= max) return reported;
  return Object.fromEntries(keys.slice(keys.length - max).map((k) => [k, reported[k]!]));
}

export interface ChildErrorInfo {
  id: string;
  title: string | null;
  kind: IncidentKind;
  error?: string | null;
  cwd?: string | null;
}

const REASON: Record<IncidentKind, string> = {
  failed: "its turn failed",
  "error-status": "its status is error",
  closed: "it closed or its process died before finishing",
};

export function childErrorText(i: ChildErrorInfo): string {
  const err = i.error ? ` Last error: ${i.error.replace(/\s+/g, " ").trim().slice(0, ERROR_TEXT_MAX)}.` : "";
  const cwd = i.cwd ? ` cwd: ${i.cwd}.` : "";
  return `Child agent ${i.id} (${i.title ?? "untitled"}): ${REASON[i.kind]}.${err}${cwd} ` +
    "Do not resume an errored worker over the resume-guard limit; make a new workspace + fresh worker from its handoff/commit.";
}

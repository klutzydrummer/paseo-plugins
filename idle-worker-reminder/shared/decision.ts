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

/**
 * One nudge per child per incident. A failed turn is a new incident when its turnId differs from the reported one.
 * Closed / error-status reports never repeat while any incident is still recorded for the child.
 */
export function shouldNudge(reported: Reported, id: string, kind: IncidentKind, turnId: string | null): boolean {
  const prior = reported[id];
  if (prior === undefined) return true;
  if (kind === "failed") return prior !== incidentKey(kind, turnId);
  return false;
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

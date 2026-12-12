// Pure decision logic for context-compact, extracted from index.server.ts (no behaviour change) so it can be unit
// tested without Paseo. Imports are type-only so Node can run this file directly.
import type { ContextCompactSettings } from "./settings";

export const PREFIX = "[context-compact]";

export const fill = (template: string, values: Record<string, string>): string =>
  template.replace(/\{(\w+)\}/g, (m, k: string) => values[k] ?? m);

/** session_open: does this provider get the compaction env? */
export const providerMatches = (s: Pick<ContextCompactSettings, "enabled" | "providers">, provider: string): boolean =>
  s.enabled && s.providers.includes(provider);

type EligibleSettings = Pick<ContextCompactSettings, "enabled" | "providers"> &
  Partial<Pick<ContextCompactSettings, "nudgeLabelKey" | "nudgeLabelValue">>;
type EligibleAgent = { provider: string; parentAgentId?: string | null; labels?: Record<string, string> | null };

/** Provider and parent/label eligibility shared by nudges and the lock (top-level always; children by opt-in label). */
function agentEligible(s: EligibleSettings, agent: EligibleAgent): boolean {
  if (!s.enabled || !s.providers.includes(agent.provider)) return false;
  if (agent.parentAgentId) {
    // Child agents are nudged only with the opt-in label (default studio.role=mm); workers stay unnudged.
    const key = s.nudgeLabelKey ?? "studio.role";
    const value = s.nudgeLabelValue ?? "mm";
    if (!key || agent.labels?.[key] !== value) return false;
  }
  return true;
}

type LimitSettings = Pick<ContextCompactSettings, "handoffPct" | "hardHandoffPct" | "windowTokens"> &
  Partial<Pick<ContextCompactSettings, "softTokens" | "hardTokens">>;

/** Soft limit in tokens: softTokens, else handoffPct of windowTokens; 0 = no nudges. */
export const softLimitTokens = (s: LimitSettings): number =>
  (s.softTokens ?? 0) > 0 ? s.softTokens! : Math.round((s.handoffPct / 100) * s.windowTokens);

/** Hard nudge limit in tokens: hardTokens, else hardHandoffPct of windowTokens; 0 = no hard nudge. */
export const hardLimitTokens = (s: LimitSettings): number =>
  (s.hardTokens ?? 0) > 0 ? s.hardTokens! : Math.round((s.hardHandoffPct / 100) * s.windowTokens);

/** turn_ended: is this turn even eligible for a nudge check (before any transcript read)? */
export function turnEligible(
  s: EligibleSettings & Pick<ContextCompactSettings, "handoffPct"> & Partial<Pick<ContextCompactSettings, "softTokens">>,
  agent: EligibleAgent,
  outcomeKind: string,
): boolean {
  if (s.handoffPct <= 0 && (s.softTokens ?? 0) <= 0) return false;
  return agentEligible(s, agent) && outcomeKind === "completed";
}

/** turn_ended: is this turn eligible for a lock check? Same agents as nudges; needs the flag and a ceiling. */
export function lockEligible(
  s: EligibleSettings & Partial<Pick<ContextCompactSettings, "hardCeilingEnabled" | "hardCeilingTokens">>,
  agent: EligibleAgent,
  outcomeKind: string,
): boolean {
  if (!s.hardCeilingEnabled || (s.hardCeilingTokens ?? 0) <= 0) return false;
  return agentEligible(s, agent) && outcomeKind === "completed";
}

export const contextPct = (tokens: number, windowTokens: number): number => Math.round((100 * tokens) / windowTokens);

/** How far an agent has been nudged in the current arm: 0 none, 1 soft sent, 2 hard sent. */
export type NudgeLevel = 0 | 1 | 2;

/**
 * "rearm": below handoffPct (clear the level); "skip": at/over compactPct or nothing new to send;
 * "soft": at/over handoffPct, not yet nudged; "hard": at/over hardHandoffPct (>0), hard not yet sent.
 */
export function classifyPct(
  pct: number,
  s: Pick<ContextCompactSettings, "handoffPct" | "compactPct" | "hardHandoffPct">,
  level: NudgeLevel,
): "rearm" | "skip" | "soft" | "hard" {
  if (pct < s.handoffPct) return "rearm";
  if (pct >= s.compactPct) return "skip";
  if (s.hardHandoffPct > 0 && pct >= s.hardHandoffPct && level < 2) return "hard";
  if (level < 1) return "soft";
  return "skip";
}

/** Never answer a nudge with a nudge. */
export const isNudgeEcho = (lastUserText: string | undefined): boolean => (lastUserText ?? "").startsWith(PREFIX);

/** Nudge state for one agent in the current arm. `turns` counts eligible turn ends since the last nudge was sent. */
export interface NudgeState {
  level: NudgeLevel;
  lastTokens: number;
  turns: number;
}
export const FRESH_NUDGE: NudgeState = { level: 0, lastTokens: 0, turns: 0 };

/**
 * Single hard threshold. With the ceiling lock live (flag on and a ceiling > 0) the lock's first directive IS the hard
 * message, so the separate hard nudge never fires (no double fire at one crossing). With the lock off, the hard nudge
 * (hardTokens, else hardHandoffPct) stays as before.
 */
export const hardNudgeSuppressed = (s: Partial<Pick<ContextCompactSettings, "hardCeilingEnabled" | "hardCeilingTokens">>): boolean =>
  !!s.hardCeilingEnabled && (s.hardCeilingTokens ?? 0) > 0;

const usesTokenLimits = (s: LimitSettings): boolean => (s.softTokens ?? 0) > 0 || (s.hardTokens ?? 0) > 0;

/**
 * Token-based nudge verdict. With no softTokens/hardTokens set it is classifyPct (legacy percent settings unchanged);
 * otherwise each limit is its token value, falling back to its percent. Verdicts as classifyPct; "soft" is also
 * returned for a REPEAT of the soft reminder: level 1 and softRepeatTokens more tokens, or softRepeatTurns more turn
 * ends, since the last nudge (repeat stops once the hard nudge was sent, and at/over compactPct).
 */
export function classifyTokens(
  tokens: number,
  s: Pick<ContextCompactSettings, "handoffPct" | "compactPct" | "hardHandoffPct" | "windowTokens"> &
    Partial<
      Pick<ContextCompactSettings, "softTokens" | "hardTokens" | "softRepeatTokens" | "softRepeatTurns" | "hardCeilingEnabled" | "hardCeilingTokens">
    >,
  st: NudgeState,
): "rearm" | "skip" | "soft" | "hard" {
  const noHard = hardNudgeSuppressed(s);
  let v: "rearm" | "skip" | "soft" | "hard";
  let atCompact = false;
  if (usesTokenLimits(s)) {
    const soft = softLimitTokens(s);
    const hard = noHard ? 0 : hardLimitTokens(s);
    atCompact = tokens >= Math.round((s.compactPct / 100) * s.windowTokens);
    if (tokens < soft) v = "rearm";
    else if (atCompact) v = "skip";
    else if (hard > 0 && tokens >= hard && st.level < 2) v = "hard";
    else if (st.level < 1) v = "soft";
    else v = "skip";
  } else {
    const pct = contextPct(tokens, s.windowTokens);
    v = classifyPct(pct, noHard ? { ...s, hardHandoffPct: 0 } : s, st.level);
    atCompact = pct >= s.compactPct;
  }
  if (v === "skip" && st.level === 1 && !atCompact) {
    const byTokens = (s.softRepeatTokens ?? 0) > 0 && tokens - st.lastTokens >= s.softRepeatTokens!;
    const byTurns = (s.softRepeatTurns ?? 0) > 0 && st.turns >= s.softRepeatTurns!;
    if (byTokens || byTurns) return "soft";
  }
  return v;
}

/** Lock state of one agent: "locked" (directive + marker) or "expired" (a cap was hit; plain reminders only). */
export interface LockStatus {
  status: "locked" | "expired";
  startedMs: number;
  /** Lock directives sent so far in this lock. */
  turns: number;
}

/**
 * Lock evaluation at an eligible turn end with a readable count: "lock" (newly locked), "lock-directive" (already
 * locked: every turn), "expire" (time or turn cap hit: stop locking, back to plain nudges), "unlock" (below the soft
 * limit, or the flag/ceiling went away; also clears an expired state so the agent re-arms), "none". Flag off and no
 * state = "none". An expired agent stays "none" until its context drops below the soft limit.
 */
export function lockVerdict(
  tokens: number,
  s: LimitSettings & Pick<ContextCompactSettings, "hardCeilingEnabled" | "hardCeilingTokens" | "lockMaxMinutes" | "lockMaxTurns">,
  st: LockStatus | undefined,
  nowMs: number,
): "lock" | "lock-directive" | "expire" | "unlock" | "none" {
  if (!s.hardCeilingEnabled || s.hardCeilingTokens <= 0) return st ? "unlock" : "none";
  const soft = softLimitTokens(s);
  if (tokens < (soft > 0 ? soft : s.hardCeilingTokens)) return st ? "unlock" : "none";
  if (st?.status === "expired") return "none";
  if (st?.status === "locked") {
    return nowMs - st.startedMs >= s.lockMaxMinutes * 60_000 || st.turns >= s.lockMaxTurns ? "expire" : "lock-directive";
  }
  return tokens >= s.hardCeilingTokens ? "lock" : "none";
}

/** Marker-dir name for a task label: a plain slug only (it becomes a path component under ~/.cache/orch). */
export const safeTask = (v: unknown): string | null =>
  typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(v) && !v.includes("..") ? v : null;

export function buildLockText(
  s: ContextCompactSettings,
  i: { tokens: number; orchDir: string; task: string | null; parent: string | null; stow: boolean; minutes: number },
): string {
  const text = fill(i.stow ? s.lockPrompt : s.lockPromptNoStow, {
    tokens: i.tokens.toLocaleString("en-US"),
    ceiling: s.hardCeilingTokens.toLocaleString("en-US"),
    pct: String(contextPct(i.tokens, s.windowTokens)),
    window: s.windowTokens.toLocaleString("en-US"),
    compact: String(s.compactPct),
    orchDir: i.orchDir,
    task: i.task ?? "",
    parent: i.parent ?? "the user",
    minutes: String(i.minutes),
  });
  return text.startsWith(PREFIX) ? text : `${PREFIX} ${text}`;
}

export function buildNudgeText(s: ContextCompactSettings, pct: number, kind: "soft" | "hard" = "soft", tokens?: number): string {
  const text = fill(kind === "hard" ? s.hardHandoffPrompt : s.handoffPrompt, {
    pct: String(pct),
    tokens: (tokens ?? Math.round((pct / 100) * s.windowTokens)).toLocaleString("en-US"),
    window: s.windowTokens.toLocaleString("en-US"),
    compact: String(s.compactPct),
  });
  return text.startsWith(PREFIX) ? text : `${PREFIX} ${text}`;
}

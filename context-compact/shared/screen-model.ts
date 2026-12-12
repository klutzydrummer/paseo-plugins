// Pure helpers behind the settings screen (no React), so the field mapping is unit tested.
import { hardLimitTokens, hardNudgeSuppressed, softLimitTokens } from "./decision.ts";
import type { ContextCompactSettings } from "./settings";

export type RepeatMode = "once" | "turns" | "tokens" | "both";

/** The one "Repeat the reminder" choice, derived from the two stored repeat keys. */
export function repeatMode(s: Pick<ContextCompactSettings, "softRepeatTokens" | "softRepeatTurns">): RepeatMode {
  if (s.softRepeatTokens > 0 && s.softRepeatTurns > 0) return "both";
  if (s.softRepeatTurns > 0) return "turns";
  if (s.softRepeatTokens > 0) return "tokens";
  return "once";
}

/** Stored keys for a chosen mode and N. "both" keeps the existing pair untouched. */
export function applyRepeat(
  s: Pick<ContextCompactSettings, "softRepeatTokens" | "softRepeatTurns">,
  mode: RepeatMode,
  n: number,
): Pick<ContextCompactSettings, "softRepeatTokens" | "softRepeatTurns"> {
  const v = Math.max(0, Math.round(n));
  if (mode === "once") return { softRepeatTokens: 0, softRepeatTurns: 0 };
  if (mode === "turns") return { softRepeatTokens: 0, softRepeatTurns: Math.min(v, 1000) };
  if (mode === "tokens") return { softRepeatTokens: Math.min(v, 2_000_000), softRepeatTurns: 0 };
  return { softRepeatTokens: s.softRepeatTokens, softRepeatTurns: s.softRepeatTurns };
}

/** N shown next to the repeat choice. */
export const repeatN = (s: Pick<ContextCompactSettings, "softRepeatTokens" | "softRepeatTurns">): number =>
  s.softRepeatTurns > 0 ? s.softRepeatTurns : s.softRepeatTokens;

/**
 * The single hard-limit field. Stored in BOTH hardCeilingTokens (the lock, when on) and hardTokens (the stronger
 * reminder, when the lock is off), so flipping the switch never moves the number. Read: the ceiling when set, else hardTokens.
 */
export const hardFieldValue = (s: Pick<ContextCompactSettings, "hardCeilingTokens" | "hardTokens">): number =>
  s.hardCeilingTokens > 0 ? s.hardCeilingTokens : s.hardTokens;
export const applyHardField = (n: number): Pick<ContextCompactSettings, "hardCeilingTokens" | "hardTokens"> => ({
  hardCeilingTokens: n,
  hardTokens: n,
});

/** Warning shown beside the hard field, or null. The effective soft limit includes the percent fallback. */
export function hardWarning(s: ContextCompactSettings, hard: number): string | null {
  if (hard <= 0) return null;
  const soft = softLimitTokens(s);
  if (soft > 0 && hard <= soft) {
    return `The hard limit (${hard.toLocaleString("en-US")}) is not above the soft limit (${soft.toLocaleString("en-US")}): agents go straight to the hard step.`;
  }
  return null;
}

/** Effective thresholds at the settings level; used by the migration proof. */
export function effective(s: ContextCompactSettings) {
  const lock = hardNudgeSuppressed(s);
  return {
    soft: softLimitTokens(s),
    hardReminder: lock ? 0 : hardLimitTokens(s),
    lock: lock ? s.hardCeilingTokens : 0,
    repeatTokens: s.softRepeatTokens,
    repeatTurns: s.softRepeatTurns,
  };
}

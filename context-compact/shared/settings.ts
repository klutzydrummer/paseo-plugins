import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

// context-compact — settings document. Edited from Settings → Plugins → Context Compact, or by hand in
// <paseoHome>/plugin-settings/context-compact/config.json (store envelope `{ "version": 1, "values": { ... } }`).
//
// Claude Code compacts when the context reaches compactPct % of windowTokens. The plugin hands both to every Claude
// session it opens as CLAUDE_AUTOCOMPACT_PCT_OVERRIDE and CLAUDE_CODE_AUTO_COMPACT_WINDOW. A value changed here
// reaches a chat on its NEXT open (new agent, resume, refresh) — a running Claude process keeps the env it started with.

export const ContextCompactSettingsSchema = z.object({
  enabled: z.boolean().default(true),
  /** Paseo provider ids whose sessions get the env (each must run Claude Code). */
  providers: z.array(z.string()).default(["claude"]),
  /** Compact at this % of windowTokens. */
  compactPct: z.number().int().min(10).max(100).default(60),
  /** The window the % applies to. 1,000,000 = the 1M models' full window. */
  windowTokens: z.number().int().min(50_000).max(2_000_000).default(1_000_000),
  /**
   * Soft nudge: once an eligible agent's context passes this % of windowTokens, ask it to finish its current step and
   * hand off at the next clean stopping point (0 = no nudges at all). BEST-EFFORT: checked at turn end only, so a
   * single long turn (large tool outputs) can cross this, hardHandoffPct and the compaction threshold before it is
   * checked. Pair it with a Claude Code PostCompact/SessionStart hook if you need a guarantee.
   */
  handoffPct: z.number().int().min(0).max(100).default(50),
  /** Hard nudge: past this % of windowTokens, tell the agent to hand off now. Fires once per arm, like the soft one. */
  hardHandoffPct: z.number().int().min(0).max(100).default(75),
  /**
   * Opt-in label for child agents: a child (parentAgentId set) is nudged only when it carries this label key with
   * this value (e.g. middle managers spawned with `studio.role=mm`). Top-level agents are always eligible; children
   * without the label never are. Empty nudgeLabelKey disables the child opt-in.
   */
  nudgeLabelKey: z.string().default("studio.role"),
  nudgeLabelValue: z.string().default("mm"),
  /**
   * After a ZeroSub failover reload lands on a Claude agent, /clear it in place and seed it with its last stowed handoff
   * plus a capped transcript delta (see README "Rotation seed"). Turn off to leave rotated agents alone.
   */
  rotationSeed: z.boolean().default(true),
  /**
   * Opening (refresh or resume) an agent whose status is "error" and whose context is above this many tokens arms the
   * prompt hold and /clears it in place before it can take a turn on the full context. Keep it equal to resume-guard's
   * thresholdTokens (default 30000): plugins cannot read each other's settings, so this is its own copy with the same default.
   */
  clearFirstThresholdTokens: z.number().int().min(1).max(2_000_000).default(30_000),
  /**
   * Absolute token limits. 0 = unset: the limit falls back to handoffPct / hardHandoffPct of windowTokens, so a config
   * with only the percent keys behaves exactly as before. A non-zero value wins over the percent.
   */
  softTokens: z.number().int().min(0).max(2_000_000).default(0),
  hardTokens: z.number().int().min(0).max(2_000_000).default(0),
  /** Re-send the soft reminder every N tokens past the last one (0 = once). Either repeat rule firing is enough. */
  softRepeatTokens: z.number().int().min(0).max(2_000_000).default(0),
  /** Re-send the soft reminder every N eligible turn ends since the last one (0 = once). */
  softRepeatTurns: z.number().int().min(0).max(1000).default(0),
  /**
   * Optional hard ceiling LOCK (off by default). When on, an eligible agent that ends a turn at or over
   * hardCeilingTokens is locked: a marker file is written and a lock directive is sent on EVERY turn end until its
   * context drops under the soft limit. The plugin cannot deny tool calls itself; a separate PreToolUse hook in
   * ~/.claude reads the marker (see README "Hard ceiling lock"). hardCeilingTokens 0 = no ceiling.
   */
  hardCeilingEnabled: z.boolean().default(false),
  hardCeilingTokens: z.number().int().min(0).max(2_000_000).default(0),
  /**
   * Fail-open caps: a lock ends by itself after this many minutes or this many lock directives, whichever comes first.
   * The marker is deleted (its `expires` also makes the hook ignore it) and the agent gets plain reminders only until
   * its context drops under the soft limit and it re-arms.
   */
  lockMaxMinutes: z.number().int().min(1).max(1440).default(30),
  lockMaxTurns: z.number().int().min(1).max(1000).default(10),
  /** Soft nudge text. {pct} {window} {compact} {tokens} are substituted. */
  handoffPrompt: z
    .string()
    .default(
      "[context-compact] Your context is at {pct}% of {window} tokens; auto-compaction runs at {compact}%. " +
        "Finish the current step, start no new phase, and self-hand off at the next clean stopping point without " +
        "asking the user: write your state file and a handoff file, call stow_handoff(<short pointer text>) saying " +
        "the handoff file is the source of truth and wins on any conflict, then end your turn. If stow_handoff is " +
        "unavailable, write the handoff file and report its path to your parent (the user, if you are top level).",
    ),
  /** Hard nudge text (same substitutions). */
  hardHandoffPrompt: z
    .string()
    .default(
      "[context-compact] Your context is at {pct}% of {window} tokens; auto-compaction runs at {compact}%. " +
        "Hand off now without asking the user: write your state file and a handoff file, call " +
        "stow_handoff(<short pointer text>) saying the handoff file is the source of truth and wins on any " +
        "conflict, then end your turn. If stow_handoff is unavailable, write the handoff file and report its path " +
        "to your parent (the user, if you are top level).",
    ),
  /**
   * Lock directive, sent on every turn end while locked. {tokens} {ceiling} {pct} {window} {compact} {orchDir} {task}
   * {parent} {minutes} are substituted. Used when the agent has stow_handoff; lockPromptNoStow otherwise.
   */
  lockPrompt: z
    .string()
    .default(
      "[context-compact] LOCKED: your context is {tokens} tokens, over the hard ceiling of {ceiling}. STOP ALL OTHER " +
        "WORK NOW: do not start, continue or finish anything else. Do exactly this and nothing else: (1) write or " +
        "update your handoff file and your state files under {orchDir}; (2) call stow_handoff(<short pointer text>) " +
        "saying the handoff file is the source of truth and wins on any conflict; (3) end your turn. Only those " +
        "actions are permitted. Every other tool call is denied until your context is cleared; this lock " +
        "auto-releases in {minutes} min. Do not ask the user.",
    ),
  /** Lock directive for an agent without stow_handoff (same substitutions). */
  lockPromptNoStow: z
    .string()
    .default(
      "[context-compact] LOCKED: your context is {tokens} tokens, over the hard ceiling of {ceiling}. STOP ALL OTHER " +
        "WORK NOW: do not start, continue or finish anything else. Do exactly this and nothing else: (1) write or " +
        "update your handoff file and your state files under {orchDir}; (2) send ONE message to your parent " +
        "({parent}) giving the handoff file path; (3) end your turn. Only those actions are permitted. Every other " +
        "tool call is denied until your context is cleared; this lock auto-releases in {minutes} min. Do not ask the user.",
    ),
});

export type ContextCompactSettings = z.output<typeof ContextCompactSettingsSchema>;

export const contextCompactSettings = defineSettings({
  id: "config",
  scope: "host",
  version: 1,
  schema: ContextCompactSettingsSchema,
  migrate: (values) => values,
});

export const DEFAULT_SETTINGS: ContextCompactSettings = ContextCompactSettingsSchema.parse({});

/** The env a Claude session gets. */
export function compactEnv(s: ContextCompactSettings): Record<string, string> {
  return {
    CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: String(s.compactPct),
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(s.windowTokens),
  };
}

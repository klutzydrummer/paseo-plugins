import type { PluginClientContext, PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useSettings } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  TextInput,
} from "@getpaseo/plugin/client/ui";
import { useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import { applyHardField, applyRepeat, hardFieldValue, hardWarning, repeatMode, repeatN, type RepeatMode } from "./shared/screen-model";
import { ContextCompactSettingsSchema, contextCompactSettings, DEFAULT_SETTINGS, type ContextCompactSettings } from "./shared/settings";

// context-compact — client entry: Settings → Plugins → Context Compact. Same host-scoped document the server reads
// on every session open and turn end; a change reaches a chat on its next open.
//
// Framework limits (Paseo plugin settings kit): no multi-line SettingsInput, no per-group save, no collapsible group,
// no reset-to-default. So: texts use the kit's TextInput (multiline), each section has ONE Save that applies that
// section's drafted fields, a "Reset to default" action per text, and Advanced is a switch that shows/hides its rows.
// Switches and dropdowns save at once (they are single choices, not typed values).

type NumKey =
  | "compactPct"
  | "windowTokens"
  | "handoffPct"
  | "hardHandoffPct"
  | "softTokens"
  | "lockMaxMinutes"
  | "lockMaxTurns";
type TextKey = "handoffPrompt" | "hardHandoffPrompt" | "lockPrompt" | "lockPromptNoStow";
type Draft = Partial<Record<NumKey | "hard" | "repeatN" | "providers", string>> & Partial<Record<TextKey, string>>;

const num = (t: string): number => Number(t.replace(/[,_\s]/g, ""));
const fmt = (n: number): string => n.toLocaleString("en-US");

function TextArea(props: { label: string; hint?: string; value: string; defaultValue: string; onDraft: (t: string) => void; color: string; border: string }) {
  const [nonce, setNonce] = useState(0);
  const [initial, setInitial] = useState(props.value);
  return (
    <>
      <SettingsRow label={props.label} hint={props.hint}>
        <TextInput
          key={nonce}
          multiline
          defaultValue={initial}
          onChangeText={props.onDraft}
          style={{ minHeight: 120, color: props.color, borderColor: props.border, borderWidth: 1, borderRadius: 8, padding: 8, textAlignVertical: "top" }}
        />
      </SettingsRow>
      <SettingsAction
        label={`${props.label}: default text`}
        actionLabel="Reset to default"
        onPress={() => {
          setInitial(props.defaultValue);
          props.onDraft(props.defaultValue);
          setNonce((n) => n + 1);
        }}
      />
    </>
  );
}

function SettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(contextCompactSettings);
  const muted = useMemo(() => ({ color: theme.colors.foregroundMuted, fontSize: 13 }), [theme]);
  const gap = useMemo(() => ({ gap: layout.compact ? 12 : 16 }), [layout.compact]);
  const draft = useRef<Draft>({});
  const [advanced, setAdvanced] = useState(false);
  const [hardLive, setHardLive] = useState<string | null>(null);
  const [sectionError, setSectionError] = useState<string | null>(null);

  if (settings.status === "loading") return <Text style={muted}>Loading…</Text>;
  if (settings.status !== "ready") {
    return (
      <SettingsSection title="Context Compact">
        <SettingsCard>
          <SettingsAction
            label="Stored settings are unreadable — the plugin does nothing until they are fixed"
            hint={settings.error}
            actionLabel="Reset to defaults"
            onPress={() => void settings.reset()}
          />
        </SettingsCard>
      </SettingsSection>
    );
  }

  const values = settings.values;
  const commit = (next: ContextCompactSettings, keys: Draft) => {
    const parsed = ContextCompactSettingsSchema.safeParse(next);
    if (!parsed.success) {
      setSectionError(`Not saved: ${parsed.error.issues[0]?.path.join(".") ?? ""} ${parsed.error.issues[0]?.message ?? "invalid value"}`);
      return;
    }
    setSectionError(null);
    for (const k of Object.keys(keys) as (keyof Draft)[]) delete draft.current[k];
    void settings.save(parsed.data, settings.revision);
  };
  const save = (patch: Partial<ContextCompactSettings>) => commit({ ...values, ...patch }, {});
  const d = draft.current;
  const setD = (k: keyof Draft) => (t: string) => {
    d[k] = t;
  };
  const numPatch = (keys: NumKey[]): Partial<ContextCompactSettings> => {
    const out: Partial<ContextCompactSettings> = {};
    for (const k of keys) if (d[k] !== undefined) out[k] = Math.round(num(d[k] as string));
    return out;
  };
  const textPatch = (keys: TextKey[]): Partial<ContextCompactSettings> => {
    const out: Partial<ContextCompactSettings> = {};
    for (const k of keys) if (d[k] !== undefined && d[k]!.trim()) out[k] = d[k]!.trim();
    return out;
  };
  const taken = (keys: (keyof Draft)[]): Draft => Object.fromEntries(keys.filter((k) => d[k] !== undefined).map((k) => [k, d[k]])) as Draft;

  const mode = repeatMode(values);
  const modeOptions: { label: string; value: RepeatMode }[] = [
    { label: "Once", value: "once" },
    { label: "Every N turns", value: "turns" },
    { label: "Every N tokens", value: "tokens" },
    ...(mode === "both" ? [{ label: "Both (set by hand)", value: "both" as const }] : []),
  ];
  const hardShown = hardFieldValue(values);
  const hardInput = hardLive !== null ? num(hardLive) : hardShown;
  const warn = hardWarning(values, Number.isFinite(hardInput) ? hardInput : 0);
  const threshold = Math.round((values.compactPct / 100) * values.windowTokens);

  const saveHandoff = () => {
    const patch: Partial<ContextCompactSettings> = { ...numPatch(["softTokens"]), ...textPatch(["handoffPrompt"]) };
    if (d.repeatN !== undefined) Object.assign(patch, applyRepeat(values, mode, Math.round(num(d.repeatN))));
    commit({ ...values, ...patch }, taken(["softTokens", "handoffPrompt", "repeatN"]));
  };
  const saveHard = () => {
    const patch: Partial<ContextCompactSettings> = values.hardCeilingEnabled
      ? { ...numPatch(["lockMaxMinutes", "lockMaxTurns"]), ...textPatch(["lockPrompt", "lockPromptNoStow"]) }
      : textPatch(["hardHandoffPrompt"]);
    if (d.hard !== undefined) Object.assign(patch, applyHardField(Math.round(num(d.hard))));
    commit(
      { ...values, ...patch },
      taken(["hard", "lockMaxMinutes", "lockMaxTurns", "lockPrompt", "lockPromptNoStow", "hardHandoffPrompt"]),
    );
  };
  const saveAdvanced = () => {
    const patch: Partial<ContextCompactSettings> = numPatch(["handoffPct", "hardHandoffPct", "compactPct", "windowTokens"]);
    if (d.providers !== undefined) patch.providers = d.providers.split(",").map((p) => p.trim()).filter(Boolean);
    commit({ ...values, ...patch }, taken(["handoffPct", "hardHandoffPct", "compactPct", "windowTokens", "providers"]));
  };

  const Num = (p: { label: string; hint: string; k: NumKey; value: number }) => (
    <SettingsInput label={p.label} hint={p.hint} initialValue={String(p.value)} onChangeText={setD(p.k)} />
  );
  const ta = (label: string, key: TextKey, hint?: string) => (
    <TextArea
      label={label}
      hint={hint}
      value={values[key]}
      defaultValue={DEFAULT_SETTINGS[key]}
      onDraft={setD(key)}
      color={theme.colors.foreground}
      border={theme.colors.foregroundMuted}
    />
  );

  return (
    <View style={gap}>
      <SettingsSection
        title="Auto-compaction"
        info={
          <Text style={muted}>
            Claude Code compacts the chat in place at {values.compactPct}% of {fmt(values.windowTokens)} tokens (≈{fmt(threshold)}). Applies to a chat on its next open. Keep these variables out of ~/.claude/settings.json, which would override them.
          </Text>
        }
      >
        <SettingsCard>
          <SettingsSwitch label="Enabled" value={values.enabled} onValueChange={(enabled) => save({ enabled })} />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="Handoff before compaction"
        info={
          <Text style={muted}>
            An agent whose context passes the soft limit is asked to hand off at its next clean stopping point. Best-effort: checked at turn end. 0 = use the percent in Advanced. Placeholders: {"{pct} {window} {compact} {tokens}"}.
          </Text>
        }
      >
        <SettingsCard>
          <Num label="Remind agents at (tokens)" hint="Soft limit. 0 = use the percent in Advanced" k="softTokens" value={values.softTokens} />
          <SettingsSelect
            label="Repeat the reminder"
            value={mode}
            options={modeOptions}
            onValueChange={(m) => save(applyRepeat(values, m, repeatN(values) || (m === "tokens" ? 20_000 : 2)))}
          />
          {mode === "turns" || mode === "tokens" ? (
            <SettingsInput
              label={mode === "turns" ? "N (turns)" : "N (tokens)"}
              initialValue={String(repeatN(values))}
              onChangeText={setD("repeatN")}
            />
          ) : null}
          {ta("Reminder text", "handoffPrompt")}
          <SettingsAction label="Save this section" actionLabel="Save" onPress={saveHandoff} />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="Hard ceiling"
        info={
          <Text style={muted}>
            One hard limit. On: agents over it are locked (first message = the lock text; with the ~/.claude ceiling-lock hook only handoff writes and stow_handoff are allowed). Off: one stronger hard reminder at the same limit. Placeholders: {"{tokens} {ceiling} {pct} {window} {compact} {orchDir} {task} {parent} {minutes}"}.
          </Text>
        }
      >
        <SettingsCard>
          <SettingsSwitch label="Hard ceiling lock" value={values.hardCeilingEnabled} onValueChange={(hardCeilingEnabled) => save({ hardCeilingEnabled })} />
          <SettingsInput
            label={values.hardCeilingEnabled ? "Lock agents at (tokens)" : "Hard reminder at (tokens)"}
            hint="0 = off (reminder falls back to the hard percent in Advanced)"
            initialValue={String(hardShown)}
            onChangeText={(t) => {
              d.hard = t;
              setHardLive(t);
            }}
            error={warn}
          />
          {values.hardCeilingEnabled ? (
            <>
              <Num label="Release lock after (minutes)" hint="1–1440" k="lockMaxMinutes" value={values.lockMaxMinutes} />
              <Num label="Release lock after (reminders)" hint="1–1000 lock messages" k="lockMaxTurns" value={values.lockMaxTurns} />
              {ta("Lock text", "lockPrompt")}
              {ta("Lock text (no stow_handoff)", "lockPromptNoStow")}
            </>
          ) : (
            ta("Hard reminder text", "hardHandoffPrompt")
          )}
          <SettingsAction label="Save this section" actionLabel="Save" onPress={saveHard} />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Advanced">
        <SettingsCard>
          <SettingsSwitch label="Show advanced" value={advanced} onValueChange={setAdvanced} />
          {advanced ? (
            <>
              <Num label="Soft limit, % of window (legacy)" hint="Used when the soft token field is 0. 0–100, 0 = no reminders" k="handoffPct" value={values.handoffPct} />
              <Num label="Hard limit, % of window (legacy)" hint="Used when the hard token field is 0 and the lock is off. 0–100, 0 = off" k="hardHandoffPct" value={values.hardHandoffPct} />
              <Num label="Compact at %" hint="10–100" k="compactPct" value={values.compactPct} />
              <Num label="Window tokens" hint="50,000–2,000,000; 1,000,000 = full 1M window" k="windowTokens" value={values.windowTokens} />
              <SettingsInput label="Providers" hint="Comma-separated Paseo provider ids" initialValue={values.providers.join(", ")} onChangeText={setD("providers")} />
              <SettingsRow label="Placeholders" hint="Reminder: {pct} {window} {compact} {tokens}. Lock: {tokens} {ceiling} {pct} {window} {compact} {orchDir} {task} {parent} {minutes}." />
              <SettingsAction label="Save this section" actionLabel="Save" onPress={saveAdvanced} />
            </>
          ) : null}
        </SettingsCard>
      </SettingsSection>

      {sectionError ? <Text style={{ color: theme.colors.statusDanger }}>{sectionError}</Text> : null}
      {settings.saveError ? <Text style={{ color: theme.colors.statusDanger }}>{settings.saveError}</Text> : null}
    </View>
  );
}

export default function contribute(client: PluginClientContext) {
  client.addSettingsScreen({
    id: "settings",
    title: "Context Compact",
    icon: "Minimize2",
    Component: SettingsScreen,
  });
  return () => {};
}

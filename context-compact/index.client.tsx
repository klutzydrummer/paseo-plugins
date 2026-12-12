import type { PluginClientContext, PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useSettings } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsSection,
  SettingsSwitch,
  type SettingsInputHandle,
} from "@getpaseo/plugin/client/ui";
import { useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import { contextCompactSettings, type ContextCompactSettings } from "./shared/settings";

// context-compact — client entry: Settings → Plugins → Context Compact. Same host-scoped document the server reads
// on every session open and turn end; a change reaches a chat on its next open.

type NumberKey =
  | "compactPct"
  | "windowTokens"
  | "handoffPct"
  | "hardHandoffPct"
  | "softTokens"
  | "hardTokens"
  | "softRepeatTokens"
  | "softRepeatTurns"
  | "hardCeilingTokens"
  | "lockMaxMinutes"
  | "lockMaxTurns";
type TextKey = "handoffPrompt" | "hardHandoffPrompt" | "lockPrompt" | "lockPromptNoStow";

function TextRow(props: { label: string; value: string; onSave: (text: string) => void }) {
  const input = useRef<SettingsInputHandle>(null);
  return (
    <>
      <SettingsInput label={props.label} initialValue={props.value} onChangeText={() => {}} ref={input} />
      <SettingsAction
        label={props.label}
        actionLabel="Save"
        onPress={() => {
          const text = input.current?.getText().trim() ?? "";
          if (text) props.onSave(text);
        }}
      />
    </>
  );
}

function NumberRow(props: {
  label: string;
  hint: string;
  value: number;
  onSave: (n: number) => void;
}) {
  const input = useRef<SettingsInputHandle>(null);
  return (
    <>
      <SettingsInput label={props.label} hint={props.hint} initialValue={String(props.value)} onChangeText={() => {}} ref={input} />
      <SettingsAction
        label={`${props.label}: ${props.value.toLocaleString("en-US")}`}
        actionLabel="Save"
        onPress={() => {
          const n = Number((input.current?.getText() ?? "").replace(/[,_\s]/g, ""));
          if (Number.isFinite(n)) props.onSave(Math.round(n));
        }}
      />
    </>
  );
}

function SettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(contextCompactSettings);
  const muted = useMemo(() => ({ color: theme.colors.foregroundMuted, fontSize: 13 }), [theme]);
  const gap = useMemo(() => ({ gap: layout.compact ? 12 : 16 }), [layout.compact]);
  const [providersText, setProvidersText] = useState<string | null>(null);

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
  const save = (next: ContextCompactSettings) => void settings.save(next, settings.revision);
  const setNumber = (key: NumberKey) => (n: number) => save({ ...values, [key]: n });
  const setText = (key: TextKey) => (text: string) => save({ ...values, [key]: text });
  const threshold = Math.round((values.compactPct / 100) * values.windowTokens).toLocaleString("en-US");

  return (
    <View style={gap}>
      <SettingsSection
        title="Auto-compaction"
        info={
          <Text style={muted}>
            Claude Code compacts the chat in place at {values.compactPct}% of {values.windowTokens.toLocaleString("en-US")} tokens
            (≈{threshold}). Applies to a chat on its next open — new agent, resume or refresh. Keep these variables out of
            ~/.claude/settings.json, which would override them.
          </Text>
        }
      >
        <SettingsCard>
          <SettingsSwitch label="Enabled" value={values.enabled} onValueChange={(enabled) => save({ ...values, enabled })} />
          <NumberRow label="Compact at %" hint="10–100" value={values.compactPct} onSave={setNumber("compactPct")} />
          <NumberRow
            label="Window tokens"
            hint="50,000–2,000,000; 1,000,000 = full 1M window"
            value={values.windowTokens}
            onSave={setNumber("windowTokens")}
          />
          <SettingsInput
            label="Providers"
            hint="Comma-separated Paseo provider ids"
            initialValue={values.providers.join(", ")}
            onChangeText={setProvidersText}
          />
          <SettingsAction
            label={`Providers: ${values.providers.join(", ") || "(none)"}`}
            actionLabel="Save"
            onPress={() => {
              if (providersText === null) return;
              save({ ...values, providers: providersText.split(",").map((p) => p.trim()).filter(Boolean) });
            }}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="Handoff before compaction"
        info={
          <Text style={muted}>
            Once a top-level agent's context passes this %, it gets one prompt asking it to update its handoff. 0 = off. Best-effort: checked at turn end, so one long turn can skip it. For a guarantee, add a "# Compact instructions" section to CLAUDE.md and a Claude Code PostCompact hook.
            Placeholders: {"{pct} {window} {compact} {tokens}"}.
          </Text>
        }
      >
        <SettingsCard>
          <NumberRow label="Nudge at %" hint="0–100, below the compact %" value={values.handoffPct} onSave={setNumber("handoffPct")} />
          <NumberRow label="Soft limit (tokens)" hint="0 = use the % above" value={values.softTokens} onSave={setNumber("softTokens")} />
          <NumberRow label="Hard nudge at %" hint="0–100, 0 = off" value={values.hardHandoffPct} onSave={setNumber("hardHandoffPct")} />
          <NumberRow label="Hard nudge limit (tokens)" hint="0 = use the % above" value={values.hardTokens} onSave={setNumber("hardTokens")} />
          <NumberRow label="Repeat soft every N tokens" hint="0 = once" value={values.softRepeatTokens} onSave={setNumber("softRepeatTokens")} />
          <NumberRow label="Repeat soft every N turns" hint="0 = once" value={values.softRepeatTurns} onSave={setNumber("softRepeatTurns")} />
          <TextRow label="Nudge text" value={values.handoffPrompt} onSave={setText("handoffPrompt")} />
          <TextRow label="Hard nudge text" value={values.hardHandoffPrompt} onSave={setText("hardHandoffPrompt")} />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="Hard ceiling lock"
        info={
          <Text style={muted}>
            Off by default. When on, an agent that ends a turn at or over the ceiling is locked: it gets the lock text every turn and, with the ~/.claude ceiling-lock PreToolUse hook installed, may only write its handoff files and call stow_handoff. Unlocks when its context falls under the soft limit. Placeholders: {"{tokens} {ceiling} {pct} {window} {compact} {orchDir} {task} {parent} {minutes}"}.
          </Text>
        }
      >
        <SettingsCard>
          <SettingsSwitch
            label="Hard ceiling enabled"
            value={values.hardCeilingEnabled}
            onValueChange={(hardCeilingEnabled) => save({ ...values, hardCeilingEnabled })}
          />
          <NumberRow label="Ceiling (tokens)" hint="0 = no ceiling" value={values.hardCeilingTokens} onSave={setNumber("hardCeilingTokens")} />
          <NumberRow label="Lock auto-releases after (minutes)" hint="1–1440" value={values.lockMaxMinutes} onSave={setNumber("lockMaxMinutes")} />
          <NumberRow label="Lock auto-releases after (lock directives)" hint="1–1000" value={values.lockMaxTurns} onSave={setNumber("lockMaxTurns")} />
          <TextRow label="Lock text" value={values.lockPrompt} onSave={setText("lockPrompt")} />
          <TextRow label="Lock text (no stow_handoff)" value={values.lockPromptNoStow} onSave={setText("lockPromptNoStow")} />
        </SettingsCard>
      </SettingsSection>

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

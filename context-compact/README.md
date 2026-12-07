# Context Compact

Sets the Claude Code auto-compaction threshold (a percent of a token window) for every Claude session Paseo opens, with an optional nudge to save notes before compaction.

See [OVERVIEW.md](OVERVIEW.md) for what it shows, how it works, its limits and the data it touches.

## Install

```bash
paseo plugin add git:sbhas2k/paseo-plugins:context-compact
```

Requires Paseo >=0.15.0.

## Nudges

Two nudges per arm, sent at turn end once the context passes a share of `windowTokens`:

- **Soft** at `handoffPct` (default 50): finish the current step, start no new phase, self-hand off at the next clean stopping point (`handoffPrompt`).
- **Hard** at `hardHandoffPct` (default 75, 0 = off): hand off now (`hardHandoffPrompt`).

Each fires at most once; both re-arm when the context drops back under `handoffPct` (after a compaction or `/clear`). Nothing is sent at or over `compactPct`, which is unchanged. If the context jumps past `hardHandoffPct` in one turn, only the hard nudge is sent. `handoffPct` 0 turns all nudges off. Both prompts accept `{pct}`, `{window}`, `{compact}`.

Both texts tell the agent to hand off by itself, without asking the user: write its state file and a handoff file, call `stow_handoff(<short pointer text>)` (the pointer says the handoff file is the source of truth and wins on conflict), then end its turn. Without `stow_handoff`, it writes the handoff file and reports the path to its parent (the user, if top level). A `handoffPrompt` already saved in the plugin settings overrides the soft default; a config without `hardHandoffPct` / `hardHandoffPrompt` gets their defaults.

## Which agents are nudged

Top-level agents always. A child agent (one with a parent) only if it carries an opt-in label: `nudgeLabelKey` = `nudgeLabelValue`, default `studio.role` = `mm` (e.g. a middle manager spawned with `--label studio.role=mm`). Children without that label (workers) are never nudged. Labels are not on the `agent.turn_ended` event, so the plugin records them from the `agent.open.before` request (create/resume/refresh/import) and looks them up at turn end; an agent whose labels were never recorded counts as unlabelled. An empty `nudgeLabelKey` turns the child opt-in off. Existing saved configs keep working: the new keys take their defaults.

## stow_handoff tool

Agents get `stow_handoff(text)` (Paseo >= 0.15.0), top-level or child; it does not depend on the nudge label. The calling agent's id comes from the tool context (`context.agent.id`), never a parameter. On that agent's next completed `agent.turn_ended` the plugin sends `/clear`, waits for idle (settle 1 s, two idle reads, 60 s timeout), then sends the text; the note is deleted before sending. Notes are persisted one file per agent id (mode 0600, directory 0700, atomic write) under `$XDG_STATE_HOME/paseo-plugins/context-compact/stow/` (default `~/.local/state/...`), since Paseo's plugin API has no data directory; they are loaded at plugin startup, so a daemon restart does not lose a pending note, and notes older than 24 h are dropped. The sequence runs detached because hooks time out after 30 s. Sends go through `paseo.agents.ref(id).send(...)` without `sourceAgentId`, the only SDK option that carries agent provenance (`SendMessageOptions` in `@getpaseo/client`), so no caller header is expected. Verified live on 2026-11-10 (plain claude haiku-5-5, plugin loaded from this branch): the agent called `stow_handoff` and ended its turn, `/clear` ran as a command ("Claude switched to a new session"), the stowed text arrived as the next user message, the agent had lost earlier memory and kept its Paseo ID, and no caller header arrived.

## Develop

```bash
npm install
npm run typecheck
npm test
npm run bundle-check   # builds the plugin offline with the same compiler Paseo runs on reload (catches shared/ Node imports); run before merge
paseo plugin add ./context-compact    # from a clone of this repository
```

## License

MIT

## Rotation seed

When a ZeroSub failover reload lands on a Claude agent, the plugin `/clear`s the agent in place and sends it a seed: its
last stowed handoff text (recorded when `stow_handoff` is called) plus a delta of its Claude session transcript since the
last `/clear` row. Tool results in the delta are shortened to 500 chars; user and assistant text is kept. The seed is
capped at 40,000 chars; over the cap the full delta is written to
`$XDG_STATE_HOME/paseo-plugins/context-compact/rotation/delta/<agentId>.md` (0600, removed after 24 h) and the seed asks the
agent to read it in 20k-char pieces and fold missing facts into its handoff.md. An agent that never stowed gets the delta
with a statement that no handoff exists.

- Landing detection: `agent.open.before` with reason `refresh` for an agent whose status is `error` starts a detached
  poll until the agent is `idle`. A `running` agent is skipped (never cleared under a turn). No ZeroSub hook is used.
- Needs ZeroSub `autoContinue` off (or it can win the race and prompt the agent first) and resume-guard's one-shot
  exemption for the reload.
- Claude agents only; at most one seed per agent per 10 minutes; the pending seed is persisted before the `/clear`, so a
  daemon restart re-delivers it. Setting `rotationSeed` (default on) turns the feature off.

### Open hold (clear-first open of an agent above the threshold)

Opening (`refresh` or `resume`) an agent whose context is above `clearFirstThresholdTokens` (default 30,000, keep it equal to
resume-guard's threshold) clears and seeds it before it can take a turn, whatever its live status (the status races: a message
sent during a reload can make an errored agent read `idle`). Unreadable context size counts as above. Below the threshold only a
`refresh` of an errored agent still takes this path.

- **Turn record:** every `agent.turn_ended` is logged (`turn_ended <id8> kind=<kind> dur=<ms>`) and recorded in
  `$XDG_STATE_HOME/paseo-plugins/context-compact/turns/<agentId>.json` (`{kind, at, startedAt?, failedAt?}`, 0600, atomic; deleted on
  archive). It never affects the clear decision; it only starts the held-message recovery window: the last failed or canceled
  turn's time when it is newer than 30 min before the arm, else 10 min before the arm. Timeline user messages in that window that
  no assistant item follows are added to the seed's held section (de-duplicated with the stash).

- **Marker:** before `agent.open.before` returns, the plugin writes `$XDG_STATE_HOME/paseo-plugins/context-compact/hold/<agentId>.json`
  (`{epoch, nonce, state: "armed", attempts, maxAttempts}`, 0600, atomic). If it cannot be written, the open is refused with
  a plain message and nothing is sent to the agent. `clear-first.json` beside the hold dir is refreshed every 5 s so resume-guard can tell the plugin is alive.
- **Hook dependency:** the managed UserPromptSubmit hook (outside this repo) reads the marker, stashes every prompt that does
  not carry the nonce into `<agentId>.stash` and blocks it. Without that hook the marker holds nothing. The seed's first line is
  `[context-compact seed <nonce>]`, which the hook lets through; stashed messages are appended at its end.
- **Success:** after a confirmed `/clear` (read from the newest session transcript) and the seed send, the marker, stash and retry
  request are deleted. Archiving the agent deletes them too.
- **Failure:** no seed is sent. The marker becomes `failed` with a plain reason and `attempts` + 1, the stash is kept, and the
  agent stays held. A held prompt makes the hook write `<agentId>.retry`; the plugin retries (at most one in flight, 60 s apart,
  3 attempts). After that, reopen the agent (resets the count) or archive it. An armed marker older than 10 minutes becomes failed; it is never released by age.

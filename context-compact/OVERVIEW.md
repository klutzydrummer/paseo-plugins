# Context Compact

A long Claude Code chat sends its whole context with every request, so a session that grows to most of a 1M-token window gets expensive and burns plan usage quickly. Context Compact lets you choose when Claude Code compacts the chat in place, for every Claude session Paseo opens. It can also ask an agent to save its notes shortly before that happens.

## Settings

Open Settings, then Plugins, then Context Compact.

| Setting | Default | Effect |
|---|---|---|
| Enabled | on | Turns the plugin on or off |
| Remind agents at (tokens) | 0 | Soft limit. 0 uses the percent in Advanced (Soft limit, % of window) |
| Repeat the reminder | Once | Once, every N turns, or every N tokens |
| Reminder text | editable | Multi-line, with Reset to default. Placeholders `{pct}`, `{window}`, `{compact}` and `{tokens}` |
| Hard ceiling lock | off | On: agents over the hard limit are locked and get the lock text every turn. Off: one stronger hard reminder at the same limit |
| Lock agents at / Hard reminder at (tokens) | 0 | The single hard limit; 0 = off (the reminder then uses the hard percent in Advanced). A warning shows when it is not above the soft limit |
| Release lock after | 30 min / 10 lock messages | Fail-open caps; then plain reminders only (lock on) |
| Hard reminder text | editable | Shown when the lock is off |
| Lock text, Lock text (no stow_handoff) | editable | Shown when the lock is on. Placeholders `{tokens} {ceiling} {pct} {window} {compact} {orchDir} {task} {parent} {minutes}` |
| Advanced (switch) | hidden | Soft and hard limit as % of window (legacy; used when the token field is 0), Compact at %, Window tokens, Providers, placeholders list |

With the defaults, Claude Code compacts at 60% of 1M tokens (about 600k; Claude Code itself keeps a small buffer).

## How it works

- Before a Claude session opens (new agent, resume, refresh or import), the plugin adds the two environment variables to it. Claude Code then compacts the chat in place when the threshold is reached and carries on; nothing is restarted.
- At the end of each turn, it reads the size of the last request from the agent's transcript and sends the nudge once when the context passes the nudge percentage. The nudge re-arms after the context drops back below it, which happens after a compaction.

- Agents also get a `stow_handoff(text)` tool. An agent calls it with a handoff note and ends its turn; the plugin then sends `/clear` to that agent, waits until it is idle, and sends the note as its next prompt. The note is used once, a second call replaces the first, and an empty note is rejected. This lets an agent restart from a clean context without you doing it by hand.

![An agent receives the nudge at 58%, saves its handoff and carries on (custom nudge text)](assets/nudge.png)

## Hard ceiling lock

Off by default. When on, an agent that ends a turn over the ceiling is told every turn to stop everything, write its handoff files, call `stow_handoff` and end the turn. The plugin writes a marker file per locked agent (`<state>/paseo-plugins/context-compact/lock/<agentId>.json`: `epoch`, `expires`, `task`, `orchDir`, `stow`, `parent`; see the README for the exact contract). A plugin cannot deny tool calls, so actual denial needs a separate PreToolUse hook in the Claude config hooks dir that reads that marker; without it the lock is a directive only. It fails open: marker errors never stop the directive, the lock auto-releases after 30 minutes or 10 directives, and every marker is deleted at plugin start, on a settings change and when the flag turns off.

## Limits

- `stow_handoff` needs Paseo 0.15.0 or newer. It is attached when a session opens, and sessions that are already running get it after `paseo plugin reload` (verified live). A pending note is saved to disk (`~/.local/state/paseo-plugins/context-compact/stow/`, one private file per agent) and reloaded at startup, so a daemon restart does not lose it; it is deleted before delivery, and notes older than 24 hours are dropped. If the agent no longer exists, the note is simply never delivered and expires. `/clear` is sent without agent-origin markup, but that depends on the daemon; check it on your setup.
- A change applies to a chat the next time it opens. A running Claude process keeps the settings it started with.
- Claude Code chats started outside Paseo are not affected.
- An `env` entry for the same variables in `~/.claude/settings.json` is applied by Claude Code after launch and overrides this plugin.
- The nudge is best-effort: it is checked at turn end, so one long turn with large tool outputs can pass both the nudge and the compaction threshold before it is checked. Sub-agents are not nudged.

## Data and permissions

It reads Paseo's agent records and Claude Code transcripts on the daemon host, sets two environment variables on Claude sessions, and sends the nudge prompt, `/clear` and stowed handoff notes to agents. It makes no network requests.

## Open hold

When you open an errored agent whose context is large, the plugin writes a hold marker, clears the agent in place and sends it a seed (its last handoff, a capped transcript delta and any messages that arrived meanwhile). A managed prompt hook outside this plugin stashes incoming prompts while the marker exists; without it nothing is held. If the clear cannot be confirmed, no seed is sent, the agent stays held, and the plugin retries up to three times; reopen the agent to try again or archive it. If the marker cannot be written the open is refused. Details: README, "Open hold".

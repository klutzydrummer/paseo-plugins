// Seed context from the agent's own handoff FILE and the task ledger (H5c). Pure lookup on node built-ins; every
// failure returns null / omits the piece (fail-open: the rotation seed then falls back to the previous behaviour).
// Registry: AGENT_TASKS_FILE (default ~/.local/state/hook-fires/agent-tasks.json) = {"<agent id>": "<task slug>"}.
// Task dir: ~/.cache/orch/<slug>/. Ledger: <task dir>/ledger.md. Handoff file by role (title prefix BB/MM/W/R).

import * as nodeFs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** Inline bound for the handoff file (the whole seed cap is 40 000 chars; the file gets at most 12 000 of them). */
export const HANDOFF_FILE_CAP_CHARS = 12_000;
/** Ledger: last lines only, and never more than this many chars (a very long line cannot blow the seed). */
export const LEDGER_MAX_LINES = 40;
export const LEDGER_CAP_CHARS = 8_000;

export interface HandoffContext {
  slug: string;
  /** Null: this role has no handoff file (or none exists yet); the chat part then stays "since the last /clear". */
  handoffFile: { path: string; content: string; mtimeMs: number; truncated: boolean } | null;
  ledger: { path: string; text: string } | null;
}

export interface LookupOptions {
  home?: string;
  tasksFile?: string;
  /** Role prefix of the agent title: "BB" | "MM" | "W" | "R" | null. */
  role: string | null;
}

const SAFE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function tasksFilePath(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
  return env.AGENT_TASKS_FILE || path.join(home, ".local", "state", "hook-fires", "agent-tasks.json");
}

function newestFile(files: string[]): { path: string; mtimeMs: number } | null {
  let best: { path: string; mtimeMs: number } | null = null;
  for (const f of files) {
    try {
      const st = nodeFs.statSync(f);
      if (st.isFile() && (!best || st.mtimeMs > best.mtimeMs)) best = { path: f, mtimeMs: st.mtimeMs };
    } catch {
      /* gone */
    }
  }
  return best;
}

function listDir(dir: string): string[] {
  try {
    return nodeFs.readdirSync(dir);
  } catch {
    return [];
  }
}

/** The handoff file for this agent's role, or null. */
export function resolveHandoffFile(agentId: string, slug: string, role: string | null, home: string): { path: string; mtimeMs: number } | null {
  const orch = path.join(home, ".cache", "orch");
  const taskDir = path.join(orch, slug);
  if (role === "BB") {
    const a = listDir(orch).filter((n) => n.startsWith("bigboss-handoff-") && n.endsWith(".md") && n.includes(slug)).map((n) => path.join(orch, n));
    const b = listDir(taskDir).filter((n) => n.startsWith("bigboss-handoff") && n.endsWith(".md")).map((n) => path.join(taskDir, n));
    return newestFile([...a, ...b]);
  }
  if (role === "MM") return newestFile([path.join(taskDir, "mm-state.md")]);
  if (role === "W") return newestFile([path.join(taskDir, "workers", agentId, "handoff.md")]);
  return null;
}

/** Last `maxLines` non-empty lines, then the last `capChars` chars (cut at a line start where possible). */
export function ledgerTail(text: string, maxLines = LEDGER_MAX_LINES, capChars = LEDGER_CAP_CHARS): string {
  let t = text.split("\n").filter((l) => l.trim() !== "").slice(-maxLines).join("\n");
  if (t.length > capChars) {
    t = t.slice(-capChars);
    const nl = t.indexOf("\n");
    if (nl >= 0 && nl < t.length - 1) t = t.slice(nl + 1);
  }
  return t;
}

/** Never throws. Null = no registry entry / unusable registry (previous seed behaviour). */
export function loadHandoffContext(agentId: string, o: LookupOptions): HandoffContext | null {
  try {
    const home = o.home ?? os.homedir();
    const reg = JSON.parse(nodeFs.readFileSync(o.tasksFile ?? tasksFilePath(process.env, home), "utf8"));
    const slug = reg && typeof reg === "object" ? (reg as Record<string, unknown>)[agentId] : undefined;
    if (typeof slug !== "string" || !SAFE.test(slug) || !SAFE.test(agentId)) return null;
    let handoffFile: HandoffContext["handoffFile"] = null;
    try {
      const f = resolveHandoffFile(agentId, slug, o.role, home);
      if (f) {
        const raw = nodeFs.readFileSync(f.path, "utf8");
        const truncated = raw.length > HANDOFF_FILE_CAP_CHARS;
        handoffFile = { path: f.path, content: truncated ? raw.slice(0, HANDOFF_FILE_CAP_CHARS) : raw, mtimeMs: f.mtimeMs, truncated };
      }
    } catch {
      handoffFile = null;
    }
    let ledger: HandoffContext["ledger"] = null;
    try {
      const lp = path.join(home, ".cache", "orch", slug, "ledger.md");
      const text = ledgerTail(nodeFs.readFileSync(lp, "utf8"));
      if (text) ledger = { path: lp, text };
    } catch {
      ledger = null;
    }
    return { slug, handoffFile, ledger };
  } catch {
    return null;
  }
}

import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

export type FireEntry = { agentId: string; sessionId: string | null; title?: unknown; verdict?: string };

/** Role prefix of an agent title ("MM: x" -> "MM"); null when absent or not one of BB/MM/W/R. */
export function roleOf(title: unknown): string | null {
  return typeof title === "string" ? (/^(BB|MM|W|R):/.exec(title)?.[1] ?? null) : null;
}

/** Appends one JSONL line (ids and role only, never nudge text) to the hook-fires log. Never throws. */
export async function logFire(e: FireEntry): Promise<void> {
  try {
    const file = process.env.FIRES_LOG || path.join(os.homedir(), ".local", "state", "hook-fires", "fires.jsonl");
    const line = JSON.stringify({
      ts: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
      hook: "context-compact-nudge",
      agent_id: e.agentId,
      session_id: e.sessionId,
      role: roleOf(e.title),
      ...(e.verdict ? { verdict: e.verdict } : {}),
    });
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.appendFile(file, line + "\n", { flag: "a" });
  } catch {
    // logging is best-effort
  }
}

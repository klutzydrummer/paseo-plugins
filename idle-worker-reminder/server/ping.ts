import fs from "node:fs";
import path from "node:path";
import { PING_READ_MAX, PING_RETRY_GAP_MS, formatPing, pingTargets } from "../shared/ping.ts";

// Reads PING files written by sandbox guests and relays them to the worker's host-resolved parent.
// The guest controls workers/<id>/, so nothing under it is trusted or followed.

export interface PingState { lastTry: Map<string, number>; warned: Set<string> }
export const newPingState = (): PingState => ({ lastTry: new Map(), warned: new Set() });

export interface PingDeps {
  entries: Array<{ agent: unknown }>;
  root: string; // the orch cache root
  send: (parent: string, text: string) => Promise<void>;
  state: PingState;
  now?: number;
  log?: (m: string) => void;
}

/** Returns the PING text, or null when absent. Throws a string reason when the path is unsafe. */
export function readPingSafe(root: string, task: string, id: string): string | null {
  const realRoot = fs.realpathSync(root);
  const taskDir = path.join(root, task);
  const idDir = path.join(taskDir, "workers", id);
  const file = path.join(idDir, "PING");
  for (const dir of [taskDir, path.join(taskDir, "workers"), idDir]) {
    let st: fs.Stats;
    try { st = fs.lstatSync(dir); } catch { return null; }
    if (!st.isDirectory() || st.isSymbolicLink()) throw "symlinked or non-directory path component";
  }
  const realId = fs.realpathSync(idDir);
  if (!realId.startsWith(realRoot + path.sep)) throw "workers dir escapes root";
  let st: fs.Stats;
  try { st = fs.lstatSync(file); } catch { return null; }
  if (!st.isFile()) throw "PING is not a regular file";
  let fd: number;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); }
  catch { throw "PING could not be opened (symlink?)"; }
  try {
    if (!fs.fstatSync(fd).isFile()) throw "PING is not a regular file";
    const buf = Buffer.alloc(PING_READ_MAX);
    const n = fs.readSync(fd, buf, 0, PING_READ_MAX, 0);
    return buf.toString("utf8", 0, n);
  } finally { fs.closeSync(fd); }
}

/** One pass: forward each live sandbox child's PING to its parent. Returns ids forwarded. */
export async function relayPings(d: PingDeps): Promise<string[]> {
  const now = d.now ?? Date.now();
  const sent: string[] = [];
  for (const t of pingTargets(d.entries)) {
    let raw: string | null;
    try { raw = readPingSafe(d.root, t.task, t.id); }
    catch (e) {
      if (!d.state.warned.has(t.id)) { d.state.warned.add(t.id); d.log?.(`ping ${t.id.slice(0, 8)} ignored: ${String(e)}`); }
      continue;
    }
    if (raw === null) continue;
    const last = d.state.lastTry.get(t.id);
    if (last !== undefined && now - last < PING_RETRY_GAP_MS) continue;
    d.state.lastTry.set(t.id, now);
    try {
      await d.send(t.parent, formatPing(t.id, raw));
    } catch (e) { d.log?.(`ping ${t.id.slice(0, 8)} send failed, will retry: ${(e as Error)?.message ?? e}`); continue; }
    try { fs.unlinkSync(path.join(d.root, t.task, "workers", t.id, "PING")); } catch { /* already gone */ }
    d.state.lastTry.delete(t.id);
    sent.push(t.id);
  }
  return sent;
}

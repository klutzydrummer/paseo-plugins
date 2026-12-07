import { test } from "node:test";
import assert from "node:assert/strict";
import fsReal from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

// Drives the real plugin entry (index.server.ts) with a fake Paseo server. The SDK packages are devDependencies that
// may not be installed; when a bare import fails to resolve, a permissive stub stands in (the handler under test
// uses only defineAgentTool, and the settings schema is never evaluated because the fake serves the settings).
const stub = (): any => new Proxy(function () {}, { get: (_t, k) => (k === "then" ? undefined : stub()), apply: () => stub() });
registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context);
    } catch (e) {
      if (specifier.startsWith(".") && !path.extname(specifier)) return next(`${specifier}.ts`, context);
      if (!specifier.startsWith(".") && !specifier.startsWith("node:")) return { url: `stub:${specifier}`, shortCircuit: true };
      throw e;
    }
  },
  load(url, context, next) {
    if (url.startsWith("stub:")) {
      return {
        format: "module",
        shortCircuit: true,
        source:
          "const s = globalThis.__ccStub; export const defineAgentTool = (t) => t; export const defineSettings = (t) => t; export const z = s; export default s;",
      };
    }
    return next(url, context);
  },
});
(globalThis as any).__ccStub = stub();

const ID = "0a1b2c3d-1111-2222-3333-444455556666";
const SESSION = "sess-1";

// The plugin reads HOME/PASEO_HOME at import time, so every test shares one home (the transcript is rewritten per test).
const home = fsReal.mkdtempSync(path.join(os.tmpdir(), "cc-fire-"));
process.env.HOME = home;
const paseoHome = path.join(home, ".paseo");
process.env.PASEO_HOME = paseoHome;
process.env.XDG_STATE_HOME = path.join(home, "state");

async function setup(tokens: number, firesLog: string) {
  process.env.FIRES_LOG = firesLog;
  fsReal.mkdirSync(path.join(paseoHome, "agents", "proj"), { recursive: true });
  fsReal.writeFileSync(path.join(paseoHome, "agents", "proj", `${ID}.json`), JSON.stringify({ persistence: { sessionId: SESSION } }));
  fsReal.mkdirSync(path.join(home, ".claude", "projects", "p"), { recursive: true });
  fsReal.writeFileSync(
    path.join(home, ".claude", "projects", "p", `${SESSION}.jsonl`),
    JSON.stringify({ message: { usage: { input_tokens: 1, cache_read_input_tokens: tokens } } }) + "\n",
  );
  const settings = {
    enabled: true, providers: ["claude"], compactPct: 90, windowTokens: 1_000_000, handoffPct: 50, hardHandoffPct: 75,
    nudgeLabelKey: "studio.role", nudgeLabelValue: "mm", handoffPrompt: "SECRET-SOFT {pct}", hardHandoffPrompt: "SECRET-HARD {pct}",
  };
  const sent: string[] = [];
  const ref = { status: "idle", refresh: async () => {}, send: async (t: string) => void sent.push(t), timeline: { refetch: async () => ({ entries: [] }) } };
  const paseo = { agents: { ref: () => ref } };
  const hooks: Record<string, (e: any, ctx: any) => Promise<any>> = {};
  const server: any = {
    registerSettings: () => ({ read: async () => ({ status: "ready", values: settings }) }),
    addHook: (n: string, fn: any) => ((hooks[n] = fn), () => {}),
    on: (n: string, fn: any) => ((hooks[n] = fn), () => {}),
    before: (n: string, fn: any) => ((hooks[n] = fn), () => {}),
  };
  const { default: contribute } = await import(pathToFileURL(path.resolve(import.meta.dirname, "../index.server.ts")).href);
  contribute(server);
  const event = { agent: { id: ID, provider: "claude", title: "MM: lean" }, outcome: { kind: "completed" }, timeline: [{ type: "assistant_message" }] };
  return { hooks, paseo, event, sent };
}

test("a sent nudge appends exactly one JSONL line without nudge text", async () => {
  const log = path.join(fsReal.mkdtempSync(path.join(os.tmpdir(), "cc-fl-")), "sub", "fires.jsonl");
  const { hooks, paseo, event, sent } = await setup(800_000, log);
  await hooks["agent.turn_ended"](event, { paseo });
  assert.equal(sent.length, 1);
  const raw = fsReal.readFileSync(log, "utf8");
  const lines = raw.trimEnd().split("\n");
  assert.equal(lines.length, 1);
  const rec = JSON.parse(lines[0]);
  assert.match(rec.ts, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  const { ts: _ts, ...rest } = rec;
  assert.deepEqual(rest, { hook: "context-compact-nudge", agent_id: ID, session_id: SESSION, role: "MM", verdict: "hard" });
  assert.ok(!/SECRET|hard 80/.test(raw));
  console.log("PROOF " + lines[0]);
});

test("a skipped turn (below threshold) writes nothing", async () => {
  const log = path.join(fsReal.mkdtempSync(path.join(os.tmpdir(), "cc-fl-")), "fires.jsonl");
  const { hooks, paseo, event, sent } = await setup(100_000, log);
  await hooks["agent.turn_ended"](event, { paseo });
  assert.equal(sent.length, 0);
  assert.equal(fsReal.existsSync(log), false);
});

test("an unwritable FIRES_LOG leaves nudge behaviour unchanged", async () => {
  const dir = fsReal.mkdtempSync(path.join(os.tmpdir(), "cc-fl-"));
  fsReal.writeFileSync(path.join(dir, "file"), "x"); // a file where a directory is needed
  const { hooks, paseo, event, sent } = await setup(800_000, path.join(dir, "file", "fires.jsonl"));
  await hooks["agent.turn_ended"](event, { paseo });
  assert.equal(sent.length, 1);
  assert.match(sent[0], /SECRET-HARD 80/);
});

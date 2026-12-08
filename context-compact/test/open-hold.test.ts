import { test } from "node:test";
import assert from "node:assert/strict";
import fsReal from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import { isArmedMarker } from "../shared/hold.ts";

// Same loader stub as stow-race.test.ts: the SDK packages may not be installed.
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
      return { format: "module", shortCircuit: true, source: "const s = globalThis.__ccStub; export const defineAgentTool = (t) => t; export const defineSettings = (t) => t; export const z = s; export default s;" };
    }
    return next(url, context);
  },
});
(globalThis as any).__ccStub = stub();

const ID = "0a1b2c3d-1111-2222-3333-444455556666";

test("isArmedMarker: armed + nonce only", () => {
  assert.equal(isArmedMarker({ state: "armed", nonce: "ab" }), true);
  assert.equal(isArmedMarker({ state: "failed", nonce: "ab" }), false);
  assert.equal(isArmedMarker({ state: "armed" }), false);
  assert.equal(isArmedMarker({ state: "armed", nonce: "" }), false);
  assert.equal(isArmedMarker(null), false);
  assert.equal(isArmedMarker("armed"), false);
});

test("arm fails -> the open hook throws a plain sentence and the seed sequence never starts; an armed open writes the marker first", async () => {
  const home = fsReal.mkdtempSync(path.join(os.tmpdir(), "cc-open-"));
  process.env.HOME = home;
  process.env.PASEO_HOME = path.join(home, ".paseo");
  process.env.XDG_STATE_HOME = path.join(home, "state");
  const pluginState = path.join(home, "state", "paseo-plugins", "context-compact");
  fsReal.mkdirSync(pluginState, { recursive: true });
  fsReal.writeFileSync(path.join(pluginState, "hold"), "not a directory"); // arm() cannot create the marker here

  const settings = { enabled: true, providers: ["claude"], rotationSeed: true, clearFirstThresholdTokens: 30_000, compactPct: 60, windowTokens: 1_000_000, handoffPct: 0, hardHandoffPct: 0, nudgeLabelKey: "", nudgeLabelValue: "" };
  const hooks: Record<string, (e: any, ctx: any) => Promise<any>> = {};
  const server: any = {
    registerSettings: () => ({ read: async () => ({ status: "ready", values: settings }) }),
    addHook: (name: string, fn: any) => ((hooks[name] = fn), () => {}),
    on: (name: string, fn: any) => ((hooks[name] = fn), () => {}),
    before: (name: string, fn: any) => ((hooks[name] = fn), () => {}),
  };
  const calls: string[] = [];
  const ref = {
    status: "error",
    lastUsage: { contextWindowUsedTokens: 92_000 },
    refresh: async () => {},
    send: async (t: string) => void calls.push(`send:${t}`),
  };
  const paseo = { agents: { ref: () => ref } };
  const { default: contribute } = await import(pathToFileURL(path.resolve(import.meta.dirname, "../index.server.ts")).href);
  const origErr = console.error;
  console.error = () => {};
  try {
    contribute(server);
    const req = { agentId: ID, labels: null, provider: "claude", purpose: "interactive", reason: "refresh", tools: [] };
    await assert.rejects(
      hooks["agent.open.before"]({ request: req }, { paseo }),
      (e: Error) => /^Could not prepare this agent's context refresh \(.+\); nothing was sent to it\. Try opening it again\.$/.test(e.message),
    );
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(calls, [], "onReloaded must not start: no /clear, no seed");
  } finally {
    console.error = origErr;
  }
});

test("turn_ended logs and records every turn; an instant completed turn keeps the failure time; archive deletes the record", async () => {
  const state = path.join(process.env.XDG_STATE_HOME!, "paseo-plugins", "context-compact", "turns");
  const settings = { enabled: false, providers: ["claude"], rotationSeed: true, clearFirstThresholdTokens: 30_000, compactPct: 60, windowTokens: 1_000_000, handoffPct: 0, hardHandoffPct: 0, nudgeLabelKey: "", nudgeLabelValue: "" };
  const hooks: Record<string, (e: any, ctx: any) => any> = {};
  const server: any = {
    registerSettings: () => ({ read: async () => ({ status: "ready", values: settings }) }),
    addHook: (name: string, fn: any) => ((hooks[name] = fn), () => {}),
    on: (name: string, fn: any) => ((hooks[name] = fn), () => {}),
    before: (name: string, fn: any) => ((hooks[name] = fn), () => {}),
  };
  const { default: contribute } = await import(pathToFileURL(path.resolve(import.meta.dirname, "../index.server.ts")).href);
  const lines: string[] = [];
  const origLog = console.log;
  console.log = (...a: unknown[]) => void lines.push(a.join(" "));
  try {
    contribute(server);
    const paseo = { agents: { ref: () => ({}) } };
    const agent = { id: ID };
    const file = path.join(state, `${ID}.json`);
    await hooks["agent.turn_ended"]({ agent, outcome: { kind: "failed" }, timeline: [] }, { paseo });
    const failed = JSON.parse(fsReal.readFileSync(file, "utf8"));
    assert.equal(failed.kind, "failed");
    assert.equal(failed.failedAt, failed.at);
    assert.equal(fsReal.statSync(file).mode & 0o777, 0o600);
    assert.equal(fsReal.statSync(state).mode & 0o777, 0o700);
    hooks["agent.turn_started"]({ agent }, { paseo });
    await hooks["agent.turn_ended"]({ agent, outcome: { kind: "completed" }, timeline: [] }, { paseo });
    const after = JSON.parse(fsReal.readFileSync(file, "utf8"));
    assert.equal(after.kind, "completed");
    assert.equal(after.failedAt, failed.at, "the instant completed turn keeps the failure time");
    assert.ok(typeof after.startedAt === "number");
    assert.ok(lines.some((l) => /turn_ended 0a1b2c3d kind=failed dur=\?/.test(l)), lines.join("\n"));
    assert.ok(lines.some((l) => /turn_ended 0a1b2c3d kind=completed dur=\d+/.test(l)), lines.join("\n"));
    assert.deepEqual(fsReal.readdirSync(state).filter((n) => n.includes(".tmp.")), []);
    await hooks["agent.archived"]({ agent }, { paseo });
    assert.equal(fsReal.existsSync(file), false, "archive deletes the turn record");
  } finally {
    console.log = origLog;
  }
});

test("snapshot read throws on refresh/resume: no failover evidence, so no hold and no clear", async () => {
  const pluginState = path.join(process.env.XDG_STATE_HOME!, "paseo-plugins", "context-compact");
  fsReal.rmSync(path.join(pluginState, "hold"), { recursive: true, force: true }); // an earlier test blocked it with a file
  const settings = { enabled: true, providers: ["claude"], rotationSeed: true, clearFirstThresholdTokens: 30_000, compactPct: 60, windowTokens: 1_000_000, handoffPct: 0, hardHandoffPct: 0, nudgeLabelKey: "", nudgeLabelValue: "" };
  const hooks: Record<string, (e: any, ctx: any) => Promise<any>> = {};
  const server: any = {
    registerSettings: () => ({ read: async () => ({ status: "ready", values: settings }) }),
    addHook: (name: string, fn: any) => ((hooks[name] = fn), () => {}),
    on: (name: string, fn: any) => ((hooks[name] = fn), () => {}),
    before: (name: string, fn: any) => ((hooks[name] = fn), () => {}),
  };
  const ref = { status: "idle", lastUsage: null, refresh: async () => { throw new Error("SDK unreachable"); }, send: async () => {} };
  const paseo = { agents: { ref: () => ref } };
  const { default: contribute } = await import(pathToFileURL(path.resolve(import.meta.dirname, "../index.server.ts")).href);
  const origErr = console.error, origLog = console.log;
  console.error = () => {};
  console.log = () => {};
  try {
    contribute(server);
    for (const reason of ["refresh", "resume"]) {
      const id = reason === "refresh" ? ID : "0a1b2c3d-1111-2222-3333-777788889999";
      const req = { agentId: id, labels: null, provider: "claude", purpose: "interactive", reason, tools: [] };
      await hooks["agent.open.before"]({ request: req }, { paseo });
      assert.equal(fsReal.existsSync(path.join(pluginState, "hold", `${id}.json`)), false, `${reason}: no marker`);
    }
    // a non-refresh reason does not arm
    const other = "0a1b2c3d-1111-2222-3333-aaaabbbbcccc";
    await hooks["agent.open.before"]({ request: { agentId: other, labels: null, provider: "claude", purpose: "interactive", reason: "create", tools: [] } }, { paseo });
    assert.equal(fsReal.existsSync(path.join(pluginState, "hold", `${other}.json`)), false);
  } finally {
    console.error = origErr;
    console.log = origLog;
  }
});

// The 2026-12-08 incident: a Paseo restart resumed every Claude agent (usage unknown, big contexts) and a plugin
// reload refreshed agents seconds after their rotation; each one armed the hold and blocked every prompt for minutes.
test("routine opens never hold: restart resume (unknown or big usage) and a healthy plugin-reload/model-switch refresh", async () => {
  const pluginState = path.join(process.env.XDG_STATE_HOME!, "paseo-plugins", "context-compact");
  fsReal.rmSync(path.join(pluginState, "hold"), { recursive: true, force: true });
  const settings = { enabled: true, providers: ["claude"], rotationSeed: true, clearFirstThresholdTokens: 30_000, compactPct: 60, windowTokens: 1_000_000, handoffPct: 0, hardHandoffPct: 0, nudgeLabelKey: "", nudgeLabelValue: "" };
  const hooks: Record<string, (e: any, ctx: any) => Promise<any>> = {};
  const server: any = {
    registerSettings: () => ({ read: async () => ({ status: "ready", values: settings }) }),
    addHook: (name: string, fn: any) => ((hooks[name] = fn), () => {}),
    on: (name: string, fn: any) => ((hooks[name] = fn), () => {}),
    before: (name: string, fn: any) => ((hooks[name] = fn), () => {}),
  };
  const { default: contribute } = await import(pathToFileURL(path.resolve(import.meta.dirname, "../index.server.ts")).href);
  const origErr = console.error, origLog = console.log;
  console.error = () => {};
  console.log = () => {};
  try {
    contribute(server);
    const cases: [string, string, unknown][] = [
      ["resume", "idle", null],
      ["resume", "idle", { contextWindowUsedTokens: 410_000 }],
      ["resume", "error", { contextWindowUsedTokens: 410_000 }],
      ["refresh", "idle", { contextWindowUsedTokens: 410_000 }],
      ["refresh", "idle", null],
      ["refresh", "running", { contextWindowUsedTokens: 410_000 }],
    ];
    let n = 0;
    for (const [reason, status, lastUsage] of cases) {
      const id = `0a1b2c3d-1111-2222-3333-${String(++n).padStart(12, "0")}`;
      const ref = { status, lastUsage, lastError: undefined, refresh: async () => {}, send: async () => {} };
      await hooks["agent.open.before"]({ request: { agentId: id, labels: null, provider: "claude", purpose: "interactive", reason, tools: [] } }, { paseo: { agents: { ref: () => ref } } });
      assert.equal(fsReal.existsSync(path.join(pluginState, "hold", `${id}.json`)), false, `${reason} ${status} ${JSON.stringify(lastUsage)}: no marker`);
    }
    // a real failover still arms: errored refresh, and an idle refresh whose lastError is a limit notice
    for (const [status, lastError] of [["error", undefined], ["idle", "You've hit your 5-hour limit · resets 3pm"]] as const) {
      const id = `0a1b2c3d-1111-2222-3333-${String(++n).padStart(12, "0")}`;
      const ref = { status, lastUsage: { contextWindowUsedTokens: 10_000 }, lastError, refresh: async () => {}, send: async () => {} };
      await hooks["agent.open.before"]({ request: { agentId: id, labels: null, provider: "claude", purpose: "interactive", reason: "refresh", tools: [] } }, { paseo: { agents: { ref: () => ref } } });
      assert.equal(fsReal.existsSync(path.join(pluginState, "hold", `${id}.json`)), true, `failover (${status}, ${lastError ?? "no lastError"}): marker armed`);
    }
  } finally {
    console.error = origErr;
    console.log = origLog;
  }
});

test("an agent that moves off Claude with an armed hold: marker released at once, stash delivered on the current context", async () => {
  const pluginState = path.join(process.env.XDG_STATE_HOME!, "paseo-plugins", "context-compact");
  const holdDir = path.join(pluginState, "hold");
  fsReal.rmSync(holdDir, { recursive: true, force: true });
  fsReal.mkdirSync(holdDir, { recursive: true });
  const id = "0a1b2c3d-1111-2222-3333-dddddddddddd";
  fsReal.writeFileSync(path.join(holdDir, `${id}.json`), JSON.stringify({ epoch: Date.now() / 1000, nonce: "n".repeat(32), state: "armed", attempts: 0, maxAttempts: 3 }));
  fsReal.writeFileSync(path.join(holdDir, `${id}.stash`), JSON.stringify({ at: 1, sender: "user", text: "are you there?" }) + "\n");
  const settings = { enabled: true, providers: ["claude"], rotationSeed: true, clearFirstThresholdTokens: 30_000, compactPct: 60, windowTokens: 1_000_000, handoffPct: 0, hardHandoffPct: 0, nudgeLabelKey: "", nudgeLabelValue: "" };
  const hooks: Record<string, (e: any, ctx: any) => Promise<any>> = {};
  const server: any = {
    registerSettings: () => ({ read: async () => ({ status: "ready", values: settings }) }),
    addHook: (name: string, fn: any) => ((hooks[name] = fn), () => {}),
    on: (name: string, fn: any) => ((hooks[name] = fn), () => {}),
    before: (name: string, fn: any) => ((hooks[name] = fn), () => {}),
  };
  const sent: string[] = [];
  const ref = { status: "idle", lastUsage: null, refresh: async () => {}, send: async (t: string) => void sent.push(t) };
  const { default: contribute } = await import(pathToFileURL(path.resolve(import.meta.dirname, "../index.server.ts")).href);
  const origErr = console.error, origLog = console.log;
  console.error = () => {};
  console.log = () => {};
  try {
    contribute(server);
    await hooks["agent.open.before"]({ request: { agentId: id, labels: null, provider: "antigravity", purpose: "interactive", reason: "refresh", tools: [] } }, { paseo: { agents: { ref: () => ref } } });
    for (let i = 0; i < 50 && fsReal.existsSync(path.join(holdDir, `${id}.stash`)); i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(fsReal.existsSync(path.join(holdDir, `${id}.json`)), false, "marker released");
    assert.equal(fsReal.existsSync(path.join(holdDir, `${id}.stash`)), false, "stash delivered and removed");
    assert.equal(sent.length, 1);
    assert.match(sent[0], /moved to antigravity/);
    assert.match(sent[0], /are you there\?/);
  } finally {
    console.error = origErr;
    console.log = origLog;
  }
});

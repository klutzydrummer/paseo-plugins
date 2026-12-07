import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

// Guard: a plugin message to a running agent must queue, not steer (steering aborts its in-flight tool call).
test("every agent send in index.server.ts passes activeTurnBehavior queue unless it is a /clear or stow send", () => {
  const src = fs.readFileSync(new URL("../index.server.ts", import.meta.url), "utf8");
  const sends = [...src.matchAll(/\.send\(([^\n]*)/g)].map((m) => m[1]);
  assert.ok(sends.length > 0);
  for (const call of sends) {
    if (call.startsWith('"/clear"') || call.startsWith("text)")) continue;
    assert.match(call, /activeTurnBehavior: "queue"/, call);
  }
});

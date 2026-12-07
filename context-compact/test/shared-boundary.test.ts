import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { builtinModules } from "node:module";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

// shared/ is bundled into both the daemon and the app, so it may hold plain values and Zod contracts only: no Node
// builtin and no import of server/ or client/ (type imports count too). Paseo's compiler enforces this on
// `paseo plugin reload`; this test enforces it on every `npm test`.
const root = path.resolve(import.meta.dirname, "..");
const sharedDir = path.join(root, "shared");
const IMPORT = /(?:^|\n)\s*(?:import|export)\b[^"'`;]*?\bfrom\s*["']([^"']+)["']|(?:^|\n)\s*import\s*["']([^"']+)["']|\b(?:import|require)\(\s*["']([^"']+)["']\s*\)/g;

function violations(file: string, seen = new Set<string>()): string[] {
  if (seen.has(file)) return [];
  seen.add(file);
  const out: string[] = [];
  for (const m of readFileSync(file, "utf8").matchAll(IMPORT)) {
    const spec = m[1] ?? m[2] ?? m[3]!;
    const rel = path.relative(root, file);
    if (spec.startsWith("node:") || builtinModules.includes(spec.split("/")[0]!)) {
      out.push(`${rel}: Node builtin "${spec}"`);
    } else if (spec.startsWith(".")) {
      const target = path.resolve(path.dirname(file), spec);
      if (/^(server|client)(\/|$)/.test(path.relative(root, target)) || /^index\.(server|client)/.test(path.relative(root, target))) {
        out.push(`${rel}: imports ${path.relative(root, target)} (server/client code)`);
      } else if (existsSync(target) && target.endsWith(".ts")) {
        out.push(...violations(target, seen));
      }
    }
  }
  return out;
}

test("shared/ imports no Node builtin and no server/ or client/ module (transitively, types included)", () => {
  const seen = new Set<string>();
  const found = readdirSync(sharedDir).filter((f) => f.endsWith(".ts")).flatMap((f) => violations(path.join(sharedDir, f), seen));
  assert.deepEqual(found, []);
});

test("Paseo's own compiler builds the plugin (tools/bundle-check.mjs)", (t) => {
  const tool = path.resolve(root, "../tools/bundle-check.mjs");
  try {
    execFileSync("node", [tool, root], { encoding: "utf8", stdio: "pipe" });
  } catch (e) {
    const out = `${(e as { stdout?: string }).stdout ?? ""}${(e as { stderr?: string }).stderr ?? ""}`;
    if (/compiler-build\.js not found|which: no paseo|Command failed: which/.test(out) || (e as { code?: string }).code === "ENOENT") {
      t.skip("Paseo's compiler is not installed here (set PASEO_COMPILER_BUILD)");
      return;
    }
    assert.fail(out);
  }
});

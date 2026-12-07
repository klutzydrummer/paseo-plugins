#!/usr/bin/env node
// Offline gate: builds a plugin directory with the same function the Paseo daemon runs on
// `paseo plugin reload/install` (compileDirectoryPlugin in server/plugins/compiler-build.js),
// including the shared-bundle rule (no Node builtins under shared/). Touches no daemon.
// Usage: node tools/bundle-check.mjs [plugin-dir ...]   (default: current directory)
// Override the compiler location with PASEO_COMPILER_BUILD=/path/to/compiler-build.js.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

function locateCompiler() {
  if (process.env.PASEO_COMPILER_BUILD) return process.env.PASEO_COMPILER_BUILD;
  const bin = realpathSync(execFileSync("which", ["paseo"], { encoding: "utf8" }).trim());
  const root = path.resolve(path.dirname(bin), "..");
  const rel = "packages/server/dist/server/server/plugins/compiler-build.js";
  for (const base of [path.join(root, "lib/paseo"), root]) {
    if (existsSync(path.join(base, rel))) return path.join(base, rel);
  }
  throw new Error(`compiler-build.js not found under ${root}; set PASEO_COMPILER_BUILD`);
}

const compilerPath = locateCompiler();
const lib = path.resolve(path.dirname(compilerPath), "../../../../../..");
const version = JSON.parse(readFileSync(path.join(lib, "package.json"), "utf8")).version;
const { compileDirectoryPlugin } = await import(pathToFileURL(compilerPath).href);

const dirs = process.argv.slice(2);
if (!dirs.length) dirs.push(process.cwd());
let failed = 0;
for (const dir of dirs.map((d) => path.resolve(d))) {
  const name = path.basename(dir);
  try {
    const r = await compileDirectoryPlugin(dir, version);
    console.log(`PASS ${name} (paseo ${version}): client ${r.clientBundle ? r.clientBundle.length : 0} B, server ${r.serverBundle ? r.serverBundle.length : 0} B`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name} (paseo ${version}): ${e instanceof Error ? e.message : e}`);
  }
}
process.exit(failed ? 1 : 0);

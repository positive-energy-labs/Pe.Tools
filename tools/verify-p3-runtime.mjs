// Exercise the candidate archive with the installed extractor, away from both source trees.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { extractArchiveOnce, sha256File } from "../ts/packages/mcps/src/shared/archive-cache.ts";

const [checkout, archive, sha256] = process.argv.slice(2);
const json = (file) => JSON.parse(readFileSync(file, "utf8"));
const server = json(resolve(checkout, "apps/server/package.json"));
const { selectCliRuntimeExternalDependencies } = await import(
  pathToFileURL(resolve(checkout, "scripts/lib/cli-external-packages.ts")).href
);

function verifyDependencies(tree) {
  const visited = new Set();
  function visit(from, name) {
    const paths = createRequire(join(from, "index.js")).resolve.paths(name);
    const dir = paths
      .filter((path) => path.startsWith(tree + sep))
      .map((path) => join(path, name))
      .find((path) => existsSync(join(path, "package.json")));
    assert(dir, `Missing ${name} required by ${from}`);
    if (visited.has(dir)) return;
    visited.add(dir);
    const pkg = json(join(dir, "package.json"));
    for (const dep of Object.keys({ ...pkg.peerDependencies, ...pkg.dependencies })) {
      if (pkg.optionalDependencies?.[dep] || pkg.peerDependenciesMeta?.[dep]?.optional) continue;
      visit(dir, dep);
    }
  }
  for (const name of Object.keys(selectCliRuntimeExternalDependencies(server.dependencies))) {
    visit(join(tree, "dist"), name);
  }
  console.log(`Resolved ${visited.size} required packages inside the archive`);
}

const root = mkdtempSync(join(tmpdir(), "p3-proof-"));
const state = join(root, "userdata");
try {
  const tree = await extractArchiveOnce(archive, sha256, root, ["dist/bin.mjs"]);
  assert.match(readFileSync(join(tree, "dist/client/index.html"), "utf8"), /src="\/_t3\/assets\//);
  verifyDependencies(tree);
  const monitor = "resource-monitor/t3-resource-monitor.exe";
  for (const file of [monitor, "node_modules/node-pty/prebuilds/win32-x64/conpty.node"]) {
    const binary = readFileSync(join(tree, file));
    const header = binary.readUInt32LE(0x3c);
    assert.equal(binary.readUInt32LE(header), 0x4550, file);
    assert.equal(binary.readUInt16LE(header + 4), 0x8664, file);
  }
  console.log("Verified x64 monitor and ConPTY binaries");
  assert(process.platform === "win32" && process.arch === "x64", "Startup requires Windows x64");
  const builtMonitor = resolve(
    checkout, "native/resource-monitor/target/x86_64-pc-windows-msvc/release/t3-resource-monitor.exe",
  );
  assert.equal(await sha256File(join(tree, monitor)), await sha256File(builtMonitor));
  // serve prints pairing details. Keep its output off the public build log.
  const child = spawn(process.execPath, [
    "--no-global-search-paths", join(tree, "dist/bin.mjs"), "serve",
    "--base-dir", root, "--host", "127.0.0.1",
  ], { cwd: root, stdio: "ignore" });
  const closed = once(child, "close");
  try {
    const receipt = join(state, "server-runtime.json");
    const deadline = Date.now() + 90000;
    while (!existsSync(receipt)) {
      assert(child.exitCode === null && !child.signalCode, `p3 exited early (${child.exitCode})`);
      assert(Date.now() < deadline, "No p3 runtime receipt within 90 seconds");
      await sleep(250);
    }
    const { pid, origin, port } = json(receipt);
    assert.equal(pid, child.pid);
    assert.equal(origin, `http://127.0.0.1:${port}`);
    const response = await fetch(origin + "/.well-known/t3/environment", {
      redirect: "error", signal: AbortSignal.timeout(10000),
    });
    assert(response.ok);
    const descriptor = await response.json();
    assert.equal(descriptor.environmentId, readFileSync(join(state, "environment-id"), "utf8").trim());
    assert.equal(descriptor.serverVersion, server.version);
    assert.equal(await sha256File(archive), sha256);
    console.log(`Verified p3 ${descriptor.serverVersion} from ${sha256}`);
  } finally {
    child.kill();
    await closed;
  }
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}

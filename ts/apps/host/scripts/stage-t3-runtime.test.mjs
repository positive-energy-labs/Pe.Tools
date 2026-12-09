import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { stageT3Runtime } from "./stage-t3-runtime.mjs";

test("the checkout and its hash-pinned archive stage the same complete tree", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pe-stage-t3-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const checkout = join(root, "fork");
  const server = join(checkout, "apps/server");
  function write(path, content) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  write(join(server, "dist/bin.mjs"), "server");
  write(join(server, "dist/sibling.mjs"), "loaded by bin.mjs");
  write(join(server, "dist/client/index.html"), "client");
  write(join(server, "dist/client/index.js.map"), "private map");
  write(join(server, "dist/resource-monitor/win32-x64/t3-resource-monitor.exe"), "monitor");
  write(join(server, "package.json"), '{"dependencies":{"node-pty":"1"}}');
  write(
    join(server, "node_modules/node-pty/package.json"),
    '{"dependencies":{"native-child":"1"}}',
  );
  write(join(server, "node_modules/node-pty/prebuilds/win32-x64/conpty.node"), "native");
  write(join(server, "node_modules/node-pty/prebuilds/linux-x64/pty.node"), "foreign native");
  write(join(server, "node_modules/native-child/package.json"), "{}");
  write(
    join(checkout, "scripts/lib/cli-external-packages.ts"),
    "export const selectCliRuntimeExternalDependencies = (deps: object) => deps;",
  );
  const fromCheckout = join(root, "staged-checkout");
  const fromArchive = join(root, "staged-archive");
  await stageT3Runtime(fromCheckout, { checkout });
  const archive = join(root, "release.tar.gz");
  execFileSync("tar", ["-czf", "../release.tar.gz", "dist", "node_modules", "resource-monitor"], {
    cwd: fromCheckout,
  });
  const sha256 = createHash("sha256").update(readFileSync(archive)).digest("hex");
  await stageT3Runtime(fromArchive, { archive, sha256 });
  const files = (path) =>
    readdirSync(path, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) =>
        join(entry.parentPath, entry.name)
          .slice(path.length + 1)
          .replaceAll("\\", "/"),
      )
      .sort();
  assert.deepEqual(files(fromArchive), files(fromCheckout));
  assert.deepEqual(files(fromArchive), [
    "dist/bin.mjs",
    "dist/client/index.html",
    "dist/sibling.mjs",
    "node_modules/native-child/package.json",
    "node_modules/node-pty/package.json",
    "node_modules/node-pty/prebuilds/win32-x64/conpty.node",
    "resource-monitor/t3-resource-monitor.exe",
  ]);
  for (const file of files(fromArchive))
    assert.deepEqual(readFileSync(join(fromArchive, file)), readFileSync(join(fromCheckout, file)));
  await assert.rejects(
    stageT3Runtime(fromArchive, { archive, sha256: "0".repeat(64) }),
    /SHA-256 mismatch/,
  );
  assert.deepEqual(files(fromArchive), files(fromCheckout));
});

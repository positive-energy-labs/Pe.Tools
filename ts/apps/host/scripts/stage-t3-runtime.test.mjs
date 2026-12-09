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

test("stageT3Runtime defaults to product.payloads.json archive pin and treats env as explicit override", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pe-stage-t3-pin-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const payload = join(root, "seed");
  for (const [rel, content] of [
    ["dist/bin.mjs", "server"],
    ["dist/client/index.html", "client"],
    ["resource-monitor/t3-resource-monitor.exe", "monitor"],
    ["node_modules/node-pty/package.json", "{}"],
    ["node_modules/node-pty/prebuilds/win32-x64/conpty.node", "native"],
  ]) {
    const file = join(payload, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  const archive = join(root, "pinned.tar.gz");
  execFileSync("tar", ["-czf", archive, "dist", "node_modules", "resource-monitor"], {
    cwd: payload,
  });
  const sha256 = createHash("sha256").update(readFileSync(archive)).digest("hex");
  const manifest = join(root, "product.payloads.json");
  writeFileSync(
    manifest,
    JSON.stringify({
      payloads: [
        { type: "VersionedApp", name: "t3", source: "x", entry: "dist/bin.mjs", archive, sha256 },
      ],
    }),
  );
  const out = join(root, "out-pinned");
  await stageT3Runtime(out, { manifest });
  assert.equal(readFileSync(join(out, "dist/bin.mjs"), "utf8"), "server");

  // Explicit archive override without an explicit SHA must not silently reuse the manifest SHA.
  await assert.rejects(stageT3Runtime(join(root, "out-mixed"), { manifest, archive }), /SHA-?256/i);
  // Explicit manifest with null pin fails clearly when no override is set.
  const unpinned = join(root, "unpinned.json");
  writeFileSync(
    unpinned,
    JSON.stringify({
      payloads: [
        {
          type: "VersionedApp",
          name: "t3",
          source: "x",
          entry: "dist/bin.mjs",
          archive: null,
          sha256: null,
        },
      ],
    }),
  );
  await assert.rejects(
    stageT3Runtime(join(root, "out-none"), { manifest: unpinned }),
    /product\.payloads\.json|T3CODE_PE_ARCHIVE/i,
  );
});

test("stageT3Runtime rejects tar archives with .., absolute paths, or link entries before extracting", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pe-stage-t3-tar-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));

  const makeTar = (name, entrySpec) => {
    const archive = join(root, name);
    execFileSync(
      "python3",
      [
        "-c",
        `
import io, json, sys, tarfile
archive, spec = sys.argv[1], json.loads(sys.argv[2])
with tarfile.open(archive, "w:gz") as tf:
    for item in spec:
        ti = tarfile.TarInfo(item["name"])
        kind = item.get("kind", "file")
        if kind == "symlink":
            ti.type = tarfile.SYMTYPE
            ti.linkname = item["target"]
            tf.addfile(ti)
        elif kind == "hardlink":
            ti.type = tarfile.LNKTYPE
            ti.linkname = item["target"]
            tf.addfile(ti)
        else:
            data = item.get("data", "x").encode()
            ti.size = len(data)
            tf.addfile(ti, io.BytesIO(data))
`,
        archive,
        JSON.stringify(entrySpec),
      ],
      { stdio: "inherit" },
    );
    const sha256 = createHash("sha256").update(readFileSync(archive)).digest("hex");
    return { archive, sha256 };
  };

  for (const [label, spec, pattern] of [
    ["parent traversal", [{ name: "../escaped.txt", data: "evil" }], /unsafe|traversal|\.\./i],
    [
      "nested traversal",
      [{ name: "dist/../../escaped.txt", data: "evil" }],
      /unsafe|traversal|\.\./i,
    ],
    ["windows traversal", [{ name: "..\\escaped.txt", data: "evil" }], /unsafe|traversal|\.\./i],
    ["absolute unix path", [{ name: "/tmp/abs-evil.txt", data: "evil" }], /unsafe|absolute/i],
    ["absolute drive path", [{ name: "C:/evil.txt", data: "evil" }], /unsafe|absolute/i],
    [
      "symlink entry",
      [
        { name: "dist/bin.mjs", data: "ok" },
        { name: "dist/link.mjs", kind: "symlink", target: "/etc/passwd" },
      ],
      /unsafe|link|regular file/i,
    ],
    [
      "hardlink entry",
      [
        { name: "dist/bin.mjs", data: "ok" },
        { name: "dist/hard.mjs", kind: "hardlink", target: "dist/bin.mjs" },
      ],
      /unsafe|link|regular file/i,
    ],
  ]) {
    const { archive, sha256 } = makeTar(`${label.replaceAll(" ", "-")}.tar.gz`, spec);
    const dest = join(root, `out-${label.replaceAll(" ", "-")}`);
    await assert.rejects(
      stageT3Runtime(dest, { archive, sha256 }),
      pattern,
      `expected ${label} archive to be rejected before extraction`,
    );
  }
});

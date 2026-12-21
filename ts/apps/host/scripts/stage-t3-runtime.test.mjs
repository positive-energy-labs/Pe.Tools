import assert from "node:assert/strict";
import { execFile, execFileSync, fork } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { stageT3Runtime } from "./stage-t3-runtime.mjs";

// The installed payload is runtime.tar.gz plus its bootstrapper; return the runtime it carries.
function extracted(staged) {
  const tree = mkdtempSync(join(dirname(staged), "x-"));
  execFileSync("tar", ["-xzf", join("..", basename(staged), "runtime.tar.gz")], { cwd: tree });
  return tree;
}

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
  const checkoutTree = extracted(fromCheckout);
  execFileSync("tar", ["-czf", "../release.tar.gz", "dist", "node_modules", "resource-monitor"], {
    cwd: checkoutTree,
  });
  const sha256 = createHash("sha256").update(readFileSync(archive)).digest("hex");
  await stageT3Runtime(fromArchive, { archive, sha256 });
  assert.deepEqual(
    readdirSync(fromArchive, { recursive: true }).sort(),
    ["dist", "dist\\archive-cache.mts", "dist\\bin.mjs", "runtime.tar.gz"].map((p) =>
      p.replaceAll("\\", process.platform === "win32" ? "\\" : "/"),
    ),
  );
  assert.deepEqual(readFileSync(join(fromArchive, "runtime.tar.gz")), readFileSync(archive));
  const archiveTree = extracted(fromArchive);
  const files = (path) =>
    readdirSync(path, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) =>
        join(entry.parentPath, entry.name)
          .slice(path.length + 1)
          .replaceAll("\\", "/"),
      )
      .sort();
  assert.deepEqual(files(archiveTree), files(checkoutTree));
  assert.deepEqual(files(archiveTree), [
    "dist/bin.mjs",
    "dist/client/index.html",
    "dist/sibling.mjs",
    "node_modules/native-child/package.json",
    "node_modules/node-pty/package.json",
    "node_modules/node-pty/prebuilds/win32-x64/conpty.node",
    "resource-monitor/t3-resource-monitor.exe",
  ]);
  for (const file of files(archiveTree))
    assert.deepEqual(readFileSync(join(archiveTree, file)), readFileSync(join(checkoutTree, file)));
  await assert.rejects(stageT3Runtime(fromArchive, { archive, sha256: "0".repeat(64) }), /SHA-256/);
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
  execFileSync("tar", ["-czf", "../pinned.tar.gz", "dist", "node_modules", "resource-monitor"], {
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
  assert.equal(readFileSync(join(extracted(out), "dist/bin.mjs"), "utf8"), "server");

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

test("stageT3Runtime refuses unsafe archives and nothing escapes the extraction directory", async (t) => {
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

  for (const [label, spec] of [
    ["parent traversal", [{ name: "../escaped.txt", data: "evil" }]],
    ["nested traversal", [{ name: "dist/../../escaped.txt", data: "evil" }]],
    ["windows traversal", [{ name: "..\\escaped.txt", data: "evil" }]],
    ["absolute unix path", [{ name: "/tmp/abs-evil.txt", data: "evil" }]],
    ["absolute drive path", [{ name: "C:/evil.txt", data: "evil" }]],
    [
      "symlink entry",
      [
        { name: "dist/bin.mjs", data: "ok" },
        { name: "dist/link.mjs", kind: "symlink", target: "/etc/passwd" },
      ],
    ],
    [
      "hardlink entry",
      [
        { name: "dist/bin.mjs", data: "ok" },
        { name: "dist/hard.mjs", kind: "hardlink", target: "dist/bin.mjs" },
      ],
    ],
  ]) {
    const { archive, sha256 } = makeTar(`${label.replaceAll(" ", "-")}.tar.gz`, spec);
    const dest = join(root, `out-${label.replaceAll(" ", "-")}`);
    await assert.rejects(stageT3Runtime(dest, { archive, sha256 }), `${label} must be refused`);
    assert(!existsSync(join(root, "escaped.txt")), `${label} escaped the extraction directory`);
  }
});

async function stageEntry(root, name, bin) {
  const runtime = join(root, "runtime");
  for (const [rel, content] of [
    ["dist/bin.mjs", bin],
    ["dist/sibling.mjs", 'export const sibling = "lazy";'],
    ["dist/client/index.html", "client"],
    ["resource-monitor/t3-resource-monitor.exe", "monitor"],
    ["node_modules/node-pty/package.json", "{}"],
    ["node_modules/node-pty/prebuilds/win32-x64/conpty.node", "native"],
  ]) {
    mkdirSync(dirname(join(runtime, rel)), { recursive: true });
    writeFileSync(join(runtime, rel), content);
  }
  const archive = join(root, name + ".tar.gz");
  execFileSync(
    "tar",
    ["-czf", "../" + name + ".tar.gz", "dist", "node_modules", "resource-monitor"],
    {
      cwd: runtime,
    },
  );
  const sha256 = createHash("sha256").update(readFileSync(archive)).digest("hex");
  const install = join(root, "install");
  const payload = join(install, "bin", name);
  await stageT3Runtime(payload, { archive, sha256 });
  writeFileSync(join(install, "package.json"), JSON.stringify({ type: "commonjs" }));
  const cache = join(install, "cache", "t3-runtime");
  const tree = join(cache, "managed", sha256);
  return { entry: join(payload, "dist", "bin.mjs"), install, sha256, tree, cache, archive };
}

test("the installed bootstrapper extracts once under <root>/cache and enters the unmodified p3 bin.mjs", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pe-stage-t3-boot-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  // Same entry gate p3 ships: the CLI runs only when bin.mjs is the process entry.
  const bin = `import { sibling } from "./sibling.mjs";
if (import.meta.main) console.log(JSON.stringify([sibling, ...process.argv.slice(1)]));`;
  const { install, tree, sha256 } = await stageEntry(root, "t3", bin);
  const launch = () =>
    execFileSync(
      process.execPath,
      [join(install, "bin", "t3", "dist", "bin.mjs"), "serve", "--port", "1"],
      {
        encoding: "utf8",
      },
    );
  assert.deepEqual(JSON.parse(launch()), [
    "lazy",
    join(install, "bin", "t3", "dist", "bin.mjs"),
    "serve",
    "--port",
    "1",
  ]);
  assert.equal(readFileSync(join(tree, "dist", "bin.mjs"), "utf8"), bin);
  rmSync(join(tree, "dist", "client", "index.html"));
  rmSync(join(tree, "resource-monitor"), { recursive: true });
  launch();
  assert.equal(readFileSync(join(tree, "dist", "client", "index.html"), "utf8"), "client");
  assert.ok(existsSync(join(tree, "resource-monitor", "t3-resource-monitor.exe")));
  assert.deepEqual(readdirSync(dirname(tree)).sort(), [sha256, sha256 + ".lock"]);
  rmSync(join(install, "bin", "t3", "runtime.tar.gz"));
  assert.deepEqual(JSON.parse(launch()), [
    "lazy",
    join(install, "bin", "t3", "dist", "bin.mjs"),
    "serve",
    "--port",
    "1",
  ]);
});

test(
  "installed and checkout readers keep their tree through a concurrent upgrade and lazy import",
  { timeout: 30000 },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), "pe-stage-t3-race-"));
    const children = new Set();
    t.after(async () => {
      for (const child of children) {
        const exit = once(child, "exit");
        child.kill();
        await exit;
      }
      rmSync(root, { force: true, recursive: true });
    });
    const old = await stageEntry(
      root,
      "old",
      `
    import { once } from "node:events";
    process.send(import.meta.dirname);
    await once(process, "message");
    process.send((await import("./sibling.mjs")).sibling);
    process.disconnect();
  `,
    );
    const next = await stageEntry(root, "t3", "console.log(import.meta.dirname)");
    const hold = (entry, args = [], execArgv = []) => {
      const child = fork(entry, args, { execArgv, windowsHide: true });
      children.add(child);
      const exit = once(child, "exit").then(([code]) => {
        children.delete(child);
        return code;
      });
      const message = () => Promise.race([once(child, "message").then(([value]) => value), exit]);
      return { child, message, exit };
    };
    const checkout = join(root, "checkout.mjs");
    writeFileSync(
      checkout,
      `
    import { useT3Runtime } from "${import.meta.resolve("../../../packages/mcps/src/shared/archive-cache.ts")}";
    import { copyFile } from "node:fs/promises";
    import { once } from "node:events";
    import { join } from "node:path";
    import { pathToFileURL } from "node:url";
    const [cache, pin, archive] = process.argv.slice(2);
    const tree = await useT3Runtime(cache, pin, ["dist/bin.mjs"], async (path) => {
      await copyFile(archive, path);
      process.send("downloading");
      await once(process, "message");
    });
    await import(pathToFileURL(join(tree, "dist/bin.mjs")));
  `,
    );
    const dev = hold(checkout, [old.cache, old.sha256.toUpperCase(), old.archive]);
    assert.equal(await dev.message(), "downloading");
    const installed = hold(old.entry);
    const readers = [dev.message(), installed.message()];
    const publish = () =>
      promisify(execFile)(process.execPath, [next.entry], { windowsHide: true });
    await publish();
    assert.ok(readdirSync(dirname(old.tree)).some((name) => name.startsWith(".x-")));
    dev.child.send("publish");
    assert.deepEqual(await Promise.all(readers), Array(2).fill(join(old.tree, "dist")));
    const original = statSync(old.tree).ino;
    const legacy = join(old.cache, old.sha256);
    // An old launcher can publish a second tree after the supervisor has selected managed/.
    renameSync(extracted(dirname(dirname(old.entry))), legacy);
    const outsiders = [".x-active", ".d-active", "my-data", "b".repeat(64), "c".repeat(64)];
    for (const name of outsiders) {
      const path = join(dirname(old.tree), name);
      cpSync(old.tree, path, { recursive: true });
      writeFileSync(path + ".lock", "");
      if (name.startsWith("c")) {
        writeFileSync(join(path, "dist", ".pe-runtime"), name);
        rmSync(join(path, "dist", "client", "index.html"));
      }
    }
    for (const reader of [dev, installed]) {
      await Promise.all([publish(), publish()]);
      assert.equal(statSync(old.tree).ino, original);
      const lazy = reader.message();
      reader.child.send("import");
      assert.equal(await lazy, "lazy");
      assert.equal(await reader.exit, 0);
    }
    // The supervisor is gone. Drive the actual --import hook in the serving child.
    const preload = new URL("./stage-t3-runtime.mjs", import.meta.url);
    const lease = (directory) => {
      preload.search = new URLSearchParams({ cache: old.cache, sha256: old.sha256, directory });
      return ["--import", preload.href];
    };
    const orphan = hold(join(old.tree, "dist", "bin.mjs"), [], lease(old.tree));
    assert.equal(await orphan.message(), join(old.tree, "dist"));
    await publish();
    assert.equal(statSync(old.tree).ino, original);
    orphan.child.kill("SIGKILL");
    await orphan.exit;
    await Promise.all([publish(), publish()]);
    assert.equal(existsSync(old.tree), false);
    assert.ok(existsSync(join(next.tree, "dist", "bin.mjs")));
    assert.ok(existsSync(join(legacy, "dist", "bin.mjs")));
    for (const name of outsiders)
      assert.ok(existsSync(join(dirname(old.tree), name, "dist", "bin.mjs")));

    // With only the legacy extraction left, every launcher must use it in place, even offline.
    const legacyEntry = join(legacy, "dist", "bin.mjs");
    const before = statSync(legacyEntry).ino;
    rmSync(join(dirname(old.entry), "..", "runtime.tar.gz"));
    await assert.rejects(
      promisify(execFile)(process.execPath, [...lease(old.tree), legacyEntry]),
      /Prepared T3 runtime changed/,
    );
    const active = [
      hold(legacyEntry),
      hold(old.entry),
      hold(checkout, [old.cache, old.sha256, old.archive]),
      hold(legacyEntry, [], lease(legacy)),
    ];
    await Promise.all(
      active.map(async (reader) => assert.equal(await reader.message(), join(legacy, "dist"))),
    );
    await Promise.all([publish(), publish()]);
    assert.equal(statSync(legacyEntry).ino, before);
    assert.ok(!existsSync(old.tree));
    assert.ok(!existsSync(join(legacy, "dist", ".pe-runtime")));
    await Promise.all(
      active.map(async (reader) => {
        const lazy = reader.message();
        reader.child.send("import");
        assert.equal(await lazy, "lazy");
        assert.equal(await reader.exit, 0);
      }),
    );
  },
);

test("the bootstrap refuses incomplete or linked legacy trees without repairing them", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pe-stage-t3-links-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const { entry, tree, cache, sha256 } = await stageEntry(root, "t3", 'console.log("entered")');
  const legacy = join(cache, sha256);
  const outside = extracted(dirname(dirname(entry)));
  const refuse = async (reason) => {
    await assert.rejects(promisify(execFile)(process.execPath, [entry]), reason);
    assert.ok(!existsSync(tree));
    assert.ok(existsSync(join(outside, "dist", "bin.mjs")));
  };
  symlinkSync(outside, dirname(cache), "junction");
  await refuse(/Invalid T3 cache/);
  assert.ok(!existsSync(join(outside, "t3-runtime")));
  rmSync(dirname(cache));
  mkdirSync(cache, { recursive: true });
  symlinkSync(outside, legacy, "junction");
  await refuse(/Non-portable T3 runtime entry/);
  rmSync(legacy);
  cpSync(outside, legacy, { recursive: true });
  const client = join(legacy, "dist", "client");
  rmSync(client, { recursive: true });
  await refuse(/Incomplete T3 runtime/);
  assert.ok(!existsSync(client));
  symlinkSync(join(outside, "dist", "client"), client, "junction");
  await refuse(/Non-portable T3 runtime entry/);
  rmSync(client);
  cpSync(join(outside, "dist", "client"), client, { recursive: true });
  const lazy = join(legacy, "dist", "sibling.mjs");
  rmSync(lazy);
  linkSync(join(outside, "dist", "sibling.mjs"), lazy);
  await refuse(/Non-portable T3 runtime entry/);
  assert.equal(statSync(lazy).nlink, 2);
});

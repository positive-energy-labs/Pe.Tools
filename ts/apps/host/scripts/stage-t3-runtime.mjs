import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  createReadStream,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const monitor = "t3-resource-monitor.exe";
const required = [
  "dist/bin.mjs",
  "dist/client/index.html",
  `resource-monitor/${monitor}`,
  "node_modules/node-pty/package.json",
  "node_modules/node-pty/prebuilds/win32-x64/conpty.node",
];

function ancestors(directory) {
  const dirs = [directory];
  while (directory !== dirname(directory)) dirs.push((directory = dirname(directory)));
  return dirs;
}

const matchesPlatform = (values, target) =>
  !values ||
  (!values.includes(`!${target}`) &&
    (values.includes(target) || values.every((value) => value.startsWith("!"))));

// Copy the checkout's exact locked external dependency graph into regular files for MSI.
// The fork decides which direct dependencies are external, and Node resolves their transitive versions.
function stageExternals(server, destination, names) {
  const installed = new Map();
  const packageAt = (from, name, staged = false) => {
    assert(/^(?:@[\w.-]+\/)?[\w-][\w.-]*$/.test(name), `Invalid package name: ${name}`);
    return ancestors(from)
      .map((dir) => join(dir, "node_modules", name))
      .find((path) => (staged ? installed.has(path) : existsSync(join(path, "package.json"))));
  };
  function place(source, target) {
    source = realpathSync(source);
    installed.set(target, source);
    const manifest = readJson(join(source, "package.json"));
    copyTree(source, target);
    const modules = {
      ...manifest.peerDependencies,
      ...manifest.dependencies,
      ...manifest.optionalDependencies,
    };
    for (const name of Object.keys(modules).sort()) {
      const optional =
        name in (manifest.optionalDependencies ?? {}) ||
        manifest.peerDependenciesMeta?.[name]?.optional;
      const dependency = packageAt(source, name);
      if (!dependency && optional) continue;
      assert(dependency, `${manifest.name} needs ${name}; install the fork's pinned dependencies`);
      const { os, cpu } = readJson(join(dependency, "package.json"));
      if (optional && (!matchesPlatform(os, "win32") || !matchesPlatform(cpu, "x64"))) continue;
      const topLevel = join(destination, "node_modules", name);
      const current = packageAt(target, name, true);
      if (current && installed.get(current) === realpathSync(dependency)) continue;
      place(dependency, current ? join(target, "node_modules", name) : topLevel);
    }
  }
  // Reserve the server's own resolutions before hoisting any transitive dependency.
  for (const name of names) {
    const source = packageAt(server, name);
    assert(source, `T3 needs ${name}; install the fork's pinned dependencies`);
    installed.set(join(destination, "node_modules", name), realpathSync(source));
  }
  for (const name of names) {
    const target = join(destination, "node_modules", name);
    place(installed.get(target), target);
  }
}

function copyTree(source, destination) {
  cpSync(source, destination, {
    recursive: true,
    filter(path) {
      const parts = relative(source, path).split(sep);
      if (
        parts.some((part) => part === "node_modules" || part === ".bin" || part === ".git") ||
        path.endsWith(".map")
      )
        return false;
      // pnpm package roots are resolved before copying. Files within a package must stand alone.
      assert(!lstatSync(path).isSymbolicLink(), `T3 runtime contains a symlink: ${path}`);
      return true;
    },
  });
}

async function stageCheckout(checkout, destination) {
  const server = join(checkout, "apps", "server");
  const dist = join(server, "dist");
  assert(existsSync(join(dist, "bin.mjs")), "Build the fork with vp run --filter t3 build first");
  const monitorSource = [
    join(dist, "resource-monitor", "win32-x64", monitor),
    join(dist, "resource-monitor", monitor),
    join(checkout, "native/resource-monitor/target/x86_64-pc-windows-msvc/release", monitor),
    join(checkout, "native/resource-monitor/target/release", monitor),
  ].find(existsSync);
  assert(monitorSource, "Build the fork's Windows x64 resource monitor first");
  copyTree(dist, join(destination, "dist"));
  rmSync(join(destination, "dist", "resource-monitor"), { recursive: true, force: true });
  mkdirSync(join(destination, "resource-monitor"));
  cpSync(monitorSource, join(destination, "resource-monitor", monitor));
  const { selectCliRuntimeExternalDependencies } = await import(
    pathToFileURL(join(checkout, "scripts/lib/cli-external-packages.ts")).href
  );
  const names = Object.keys(
    selectCliRuntimeExternalDependencies(readJson(join(server, "package.json")).dependencies),
  );
  stageExternals(server, destination, names.sort());
  const ptyPrebuilds = join(destination, "node_modules", "node-pty", "prebuilds");
  for (const name of readdirSync(ptyPrebuilds))
    if (name !== "win32-x64") rmSync(join(ptyPrebuilds, name), { recursive: true, force: true });
}

async function stageArchive(input, sha256, scratch, destination) {
  assert(
    /^[0-9a-f]{64}$/i.test(sha256 ?? ""),
    "T3CODE_PE_ARCHIVE_SHA256 must pin the release archive",
  );
  const archive = join(scratch, "runtime.tar.gz");
  if (input.startsWith("https://")) {
    const response = await fetch(input);
    assert(response.ok && response.body, `T3 release archive download failed (${response.status})`);
    await pipeline(response.body, createWriteStream(archive));
  } else {
    cpSync(input, archive);
  }
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(archive)) hash.update(chunk);
  assert(hash.digest("hex") === sha256.toLowerCase(), "T3 release archive SHA-256 mismatch");
  const systemTar = join(process.env.SystemRoot ?? "C:/Windows", "System32/tar.exe");
  const tar = process.platform === "win32" && existsSync(systemTar) ? systemTar : "tar";
  execFileSync(tar, ["-xf", "../runtime.tar.gz"], {
    cwd: destination,
    stdio: "inherit",
    windowsHide: true,
  });
}

export async function stageT3Runtime(output, { checkout, archive, sha256 }) {
  assert(
    Boolean(checkout) !== Boolean(archive),
    "Set T3CODE_PE_DIR or T3CODE_PE_ARCHIVE (and its SHA-256)",
  );
  output = resolve(output);
  mkdirSync(dirname(output), { recursive: true });
  const scratch = mkdtempSync(join(dirname(output), ".t3-runtime-"));
  const destination = join(scratch, "payload");
  try {
    mkdirSync(destination);
    if (checkout) await stageCheckout(resolve(checkout), destination);
    else await stageArchive(archive, sha256, scratch, destination);
    assert.deepEqual(readdirSync(destination).sort(), ["dist", "node_modules", "resource-monitor"]);
    for (const file of required)
      assert(statSync(join(destination, file)).isFile(), `Missing T3 runtime file: ${file}`);
    for (const entry of readdirSync(destination, { recursive: true, withFileTypes: true }))
      assert(entry.isFile() || entry.isDirectory(), `Non-portable T3 runtime entry: ${entry.name}`);
    rmSync(output, { recursive: true, force: true });
    renameSync(destination, output);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  assert(process.argv.length === 3, "Usage: node stage-t3-runtime.mjs <payload output directory>");
  const {
    T3CODE_PE_DIR: checkout,
    T3CODE_PE_ARCHIVE: archive,
    T3CODE_PE_ARCHIVE_SHA256: sha256,
  } = process.env;
  await stageT3Runtime(process.argv[2], { checkout, archive, sha256 });
}

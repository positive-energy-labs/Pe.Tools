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
import { defaultManifest, readManifestPin, t3ArchiveRevision } from "./t3-runtime-pin.mjs";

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
    copyTree(source, target, manifest.name);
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

function copyTree(source, destination, packageName) {
  cpSync(source, destination, {
    recursive: true,
    filter(path) {
      const parts = relative(source, path).split(sep);
      // ONNX ships every OS and CPU inside one package, outside npm's platform selection.
      if (
        packageName === "onnxruntime-node" &&
        parts[0] === "bin" &&
        /^napi-v\d+$/.test(parts[1])
      ) {
        if (parts.length >= 3 && parts[2] !== "win32") return false;
        if (parts.length >= 4 && parts[3] !== "x64") return false;
      }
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

function validateTarArchive(tar, archive) {
  const listOptions = { encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 };
  const splitLines = (text) => text.split(/\r?\n/).filter((line) => line.length > 0);
  const names = splitLines(execFileSync(tar, ["-tf", archive], listOptions));
  const verbose = splitLines(execFileSync(tar, ["-tvf", archive], listOptions));
  assert(names.length > 0, "T3 release archive is empty");
  assert(
    names.length === verbose.length,
    "Unsafe tar archive entry count mismatch (possible newline in entry name)",
  );
  for (let index = 0; index < verbose.length; index++) {
    const line = verbose[index];
    const kind = line[0];
    assert(kind !== "l" && kind !== "h", `Unsafe tar link entry: ${line}`);
    assert(
      /^[-d][rwxstST-]{9}[.+@]?\s/.test(line),
      `Unsafe tar entry (only regular files and directories are allowed): ${line}`,
    );
    const name = names[index];
    assert(
      !/[\0-\x1f]/.test(name),
      `Unsafe tar control character in entry: ${JSON.stringify(name)}`,
    );
    assert(
      !name.startsWith("/") && !name.startsWith("\\") && !/^[a-zA-Z]:/.test(name),
      `Unsafe tar absolute path entry: ${name}`,
    );
    assert(!name.split(/[/\\]/).includes(".."), `Unsafe tar traversal entry (..): ${name}`);
  }
}

function resolveRuntimeSource({ checkout, archive, sha256, manifest } = {}) {
  const explicitCheckout = checkout?.trim() || undefined;
  const explicitArchive = archive?.trim() || undefined;
  const explicitSha256 = sha256?.trim() || undefined;
  if (explicitCheckout) {
    assert(
      !explicitArchive && !explicitSha256,
      "Set either T3CODE_PE_DIR or T3CODE_PE_ARCHIVE (and its SHA-256), not both",
    );
    return { checkout: explicitCheckout };
  }
  if (explicitArchive || explicitSha256) {
    assert(
      explicitArchive && explicitSha256,
      "Explicit T3CODE_PE_ARCHIVE override requires both T3CODE_PE_ARCHIVE and T3CODE_PE_ARCHIVE_SHA256",
    );
    return { archive: explicitArchive, sha256: explicitSha256 };
  }
  const pinned = readManifestPin(manifest);
  assert(
    pinned.archive && pinned.sha256,
    "Pin payloads[name=t3].archive and sha256 in product.payloads.json, or pass explicit T3CODE_PE_DIR or T3CODE_PE_ARCHIVE + T3CODE_PE_ARCHIVE_SHA256 overrides",
  );
  return pinned;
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
  validateTarArchive(tar, archive);
  execFileSync(tar, ["-xf", "../runtime.tar.gz"], {
    cwd: destination,
    stdio: "inherit",
    windowsHide: true,
  });
}

function validateRuntimeFiles(directory) {
  for (const file of required)
    assert(
      statSync(join(directory, file), { throwIfNoEntry: false })?.isFile(),
      `Missing T3 runtime file: ${join(directory, file)}`,
    );
}

export async function stageT3Runtime(output, options = {}) {
  const source = resolveRuntimeSource(options);
  output = resolve(output);
  mkdirSync(dirname(output), { recursive: true });
  const scratch = mkdtempSync(join(dirname(output), ".t3-runtime-"));
  const destination = join(scratch, "payload");
  try {
    mkdirSync(destination);
    if (source.checkout) await stageCheckout(resolve(source.checkout), destination);
    else await stageArchive(source.archive, source.sha256, scratch, destination);
    assert.deepEqual(readdirSync(destination).sort(), ["dist", "node_modules", "resource-monitor"]);
    validateRuntimeFiles(destination);
    for (const entry of readdirSync(destination, { recursive: true, withFileTypes: true }))
      assert(entry.isFile() || entry.isDirectory(), `Non-portable T3 runtime entry: ${entry.name}`);
    if (!options.keepExisting) rmSync(output, { recursive: true, force: true });
    try {
      renameSync(destination, output);
    } catch (error) {
      // A concurrent launch may have already published the same verified archive.
      if (!options.keepExisting || !existsSync(output)) throw error;
      validateRuntimeFiles(output);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export async function preparePinnedT3Runtime() {
  const { archive, sha256 } = readManifestPin(defaultManifest);
  const revision = t3ArchiveRevision(archive);
  assert(
    revision &&
      archive?.endsWith(`/t3-win-x64-${revision}.tar.gz`) &&
      /^[0-9a-f]{64}$/i.test(sha256 ?? ""),
    "The T3 payload in product.payloads.json must pin a Windows x64 archive and its SHA-256",
  );
  if (process.platform !== "win32" || process.arch !== "x64") {
    throw new Error(
      `product.payloads.json pins p3 ${revision} for Windows x64. ` +
        `No pinned T3 runtime is published for ${process.platform}/${process.arch}. ` +
        "Pass --t3-dir with a p3 checkout built for this platform.",
    );
  }
  const { osUserProductRoot } = await import("@pe/host-contracts/node/service-identity");
  const output = join(osUserProductRoot(), "cache", "t3-runtime", sha256.toLowerCase());
  if (existsSync(output)) validateRuntimeFiles(output);
  else await stageT3Runtime(output, { archive, sha256, keepExisting: true });
  return { directory: output, revision };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  assert(
    process.argv.length === 3,
    "Usage: node stage-t3-runtime.mjs <payload output directory | --cache>",
  );
  const {
    T3CODE_PE_DIR: checkout,
    T3CODE_PE_ARCHIVE: archive,
    T3CODE_PE_ARCHIVE_SHA256: sha256,
  } = process.env;
  if (process.argv[2] === "--cache") {
    try {
      const { directory, revision } = await preparePinnedT3Runtime();
      console.log(`Pinned p3 ${revision} is ready at ${directory}`);
    } catch (error) {
      console.error(`stage-t3-runtime: ${error.message}`);
      process.exitCode = 1;
    }
  } else {
    await stageT3Runtime(process.argv[2], { checkout, archive, sha256, manifest: defaultManifest });
  }
}

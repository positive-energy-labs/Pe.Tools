import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import {
  extractArchiveOnce,
  sha256File,
  systemTar,
  useT3Runtime,
} from "../../../packages/mcps/src/shared/archive-cache.ts";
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

async function fetchArchive(input, file) {
  if (!input.startsWith("https://")) return cpSync(input, file);
  const response = await fetch(input);
  assert(response.ok && response.body, `T3 release archive download failed (${response.status})`);
  await pipeline(response.body, createWriteStream(file));
}

function validateRuntimeTree(directory) {
  assert.deepEqual(readdirSync(directory).sort(), ["dist", "node_modules", "resource-monitor"]);
  for (const file of required)
    assert(
      statSync(join(directory, file), { throwIfNoEntry: false })?.isFile(),
      `Missing T3 runtime file: ${join(directory, file)}`,
    );
  for (const entry of readdirSync(directory, { recursive: true, withFileTypes: true }))
    assert(entry.isFile() || entry.isDirectory(), `Non-portable T3 runtime entry: ${entry.name}`);
}

// The installed launcher runs bin/t3/dist/bin.mjs. It extracts the shipped archive once into
// the same digest cache as the checkout and enters p3 without changing process identity.
const bootstrapper = (sha256) => `// Generated by Pe.Tools stage-t3-runtime.mjs.
import Module from "node:module";
import { join } from "node:path";
import { useT3Runtime } from "./archive-cache.mts";

const t3 = join(import.meta.dirname, "..");
const tree = await useT3Runtime(join(t3, "..", "..", "cache", "t3-runtime"), ${JSON.stringify(sha256)}, ${JSON.stringify(required)}, join(t3, "runtime.tar.gz"));
// p3 needs to be Node's main module. Keep the launcher's PID, arguments and bootstrap pipe.
// Pe validates argv[1] against the installed launcher entry. Leave that identity intact.
Module.runMain(join(tree, "dist", "bin.mjs"));
`;

/** Stage the installed T3 payload: the runtime archive, its bootstrapper and the shared extractor. */
export async function stageT3Runtime(output, options = {}) {
  const source = resolveRuntimeSource(options);
  output = resolve(output);
  rmSync(output, { recursive: true, force: true });
  mkdirSync(join(output, "dist"), { recursive: true });
  const archive = join(output, "runtime.tar.gz");
  const scratch = mkdtempSync(join(dirname(output), ".t3-runtime-"));
  let sha256 = source.sha256?.toLowerCase();
  try {
    if (source.checkout) {
      const tree = join(scratch, "checkout");
      mkdirSync(tree);
      await stageCheckout(resolve(source.checkout), tree);
      execFileSync(systemTar(), ["-czf", archive, "dist", "node_modules", "resource-monitor"], {
        cwd: tree,
        windowsHide: true,
      });
      sha256 = await sha256File(archive);
    } else {
      assert(
        /^[0-9a-f]{64}$/.test(sha256 ?? ""),
        "T3CODE_PE_ARCHIVE_SHA256 must pin the release archive",
      );
      await fetchArchive(source.archive, archive);
    }
    // Prove the shipped bytes extract to a whole runtime before the installer takes them.
    validateRuntimeTree(
      await extractArchiveOnce(archive, sha256, join(scratch, "probe"), required),
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  cpSync(
    resolve(import.meta.dirname, "../../../packages/mcps/src/shared/archive-cache.ts"),
    join(output, "dist", "archive-cache.mts"),
  );
  writeFileSync(join(output, "dist", "bin.mjs"), bootstrapper(sha256));
}

/** The dev lane runs the pinned p3 archive unmodified, extracted once into the user cache. */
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
  const cache = join(osUserProductRoot(), "cache", "t3-runtime");
  const directory = await useT3Runtime(cache, sha256, required, (file) =>
    fetchArchive(archive, file),
  );
  validateRuntimeTree(directory);
  return {
    directory,
    revision,
    preload: `${import.meta.url}?${new URLSearchParams({ cache, sha256 })}`,
  };
}

// The server can outlive the supervisor. Its --import holds the same pin even if the
// checkout switches branches, and workers inheriting execArgv need no launcher argv.
const lease = new URL(import.meta.url).searchParams;
if (lease.has("cache")) {
  await useT3Runtime(lease.get("cache"), lease.get("sha256"), required);
} else if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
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

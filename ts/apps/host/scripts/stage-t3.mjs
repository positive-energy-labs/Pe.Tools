import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { copyFile, mkdir, mkdtemp, rename, stat, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import manifest from "../../../../product.payloads.json" with { type: "json" };

// Source setup also runs on machines that only build the web packages.
if (process.platform !== "win32") process.exit(0);

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const payload = manifest.payloads.find(({ name }) => name === "t3");
const destination = join(root, payload.source);
const executable = join(destination, payload.entry);
const version = basename(destination);
const archive = `t3-${version}-win32-x64.zip`;
const archiveHash = "691457b9fb0fec2de132a0da1e801997a79e9be9c148981d291c37bf6d312a3e";
const executableHash = "944777a71e85205d79e5c632d6d378d39da8c13118edd255b2dd3e53c4e28a98";
const release = `https://github.com/pingdotgg/t3code/releases/download/v${version}`;
const exec = promisify(execFile);

async function hasExecutable() {
  const info = await stat(executable).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  return info?.isFile() ?? false;
}

async function download(name) {
  const response = await fetch(`${release}/${name}`, { signal: AbortSignal.timeout(180_000) });
  if (!response.ok || !response.body)
    throw Error(`Download of ${name} failed (${response.status})`);
  return response;
}

async function sha256(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

if (!(await hasExecutable())) {
  const sums = await (await download("SHA256SUMS")).text();
  const publishedHash = sums
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/))
    .find(([, file]) => file === archive)?.[0];
  if (publishedHash !== archiveHash)
    throw Error(`Published hash for ${archive} differs from Pe's pin`);

  await mkdir(dirname(destination), { recursive: true });
  const scratch = await mkdtemp(join(dirname(destination), "staging-"));
  const zip = `${scratch}.zip`;
  let published = false;
  try {
    await pipeline((await download(archive)).body, createWriteStream(zip, { flags: "wx" }));
    if ((await sha256(zip)) !== archiveHash) throw Error(`SHA-256 mismatch for ${archive}`);

    await exec(join(process.env.SystemRoot, "System32", "tar.exe"), [
      "-xf",
      zip,
      "-C",
      scratch,
      "--strip-components=1",
    ]);
    const { stdout } = await exec(join(scratch, payload.entry), ["--version"], { timeout: 15_000 });
    if (stdout.trim() !== `t3 v${version}`)
      throw Error(`Expected T3 ${version}, received ${stdout.trim()}`);

    // Expose the full directory only after extraction and validation. Concurrent builds can share
    // the winner's cache. An incomplete destination stays a failure so no user of it is evicted.
    try {
      await rename(scratch, destination);
      published = true;
    } catch (error) {
      if (!(await hasExecutable())) throw error;
    }
    console.log(`Verified ${archive} (SHA-256 ${archiveHash})`);
  } finally {
    await unlink(zip).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!published) await exec("python", [join(root, "tools/clean.py"), scratch]);
  }
}
if ((await sha256(executable)) !== executableHash)
  throw Error(`SHA-256 mismatch for ${executable}`);
await copyFile(new URL("./t3-LICENSE.txt", import.meta.url), join(destination, "LICENSE"));
console.log(`T3 ${version} staged at ${executable}`);

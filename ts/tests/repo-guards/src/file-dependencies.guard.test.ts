import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep, win32 } from "node:path";
import { expect, test } from "vite-plus/test";

const root = realpathSync(resolve(import.meta.dirname, "../../../.."));
const sections = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];

function insideRepo(path: string) {
  const fromRoot = relative(root, path);
  return !isAbsolute(fromRoot) && fromRoot !== ".." && !fromRoot.startsWith(`..${sep}`);
}

function localDependency(manifest: string, targetPath: string) {
  const path = decodeURIComponent(targetPath).replaceAll("\\", "/");
  if (!path || (win32.isAbsolute(path) && !isAbsolute(path)) || /^[a-z]:[^/]/i.test(path))
    return false;
  const target = resolve(dirname(manifest), path);
  if (!insideRepo(target)) return false;
  // Check existing ancestors as well, so junctions and symlinks cannot hide an external target.
  for (let current = target; current !== root; current = dirname(current)) {
    if (existsSync(current)) return insideRepo(realpathSync(current));
  }
  return true;
}

test("package.json file and link dependencies resolve inside the repository", () => {
  const manifests = execFileSync(
    "git",
    [
      "ls-files",
      "-z",
      "--cached",
      "--others",
      "--exclude-standard",
      "--",
      "package.json",
      "*/package.json",
    ],
    { cwd: root, encoding: "utf8" },
  ).split("\0");
  const outside: string[] = [];
  for (const file of new Set(manifests.filter(Boolean))) {
    const manifest = join(root, file);
    if (!existsSync(manifest)) continue;
    const data = JSON.parse(readFileSync(manifest, "utf8")) as Record<
      string,
      Record<string, string>
    >;
    for (const section of sections) {
      for (const [name, version] of Object.entries(data[section] ?? {})) {
        const protocol = /^(?:file|link):/.exec(version)?.[0];
        if (protocol && !localDependency(manifest, version.slice(protocol.length)))
          outside.push(`${file} ${section}.${name} = ${version}`);
      }
    }
  }
  expect(outside, "Keep file and link dependencies inside the repository").toEqual([]);
});

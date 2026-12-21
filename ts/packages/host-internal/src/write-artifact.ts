import { assertStoredFile, storedFiles, type StoredFile } from "@pe/host-contracts/node/kinds";
import { lstat, mkdir } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";

function inside(root: string, path: string) {
  const from = relative(root, path);
  if (from === ".." || from.startsWith(".." + sep) || isAbsolute(from))
    throw Error(`Artifact refuses a path outside its root: ${path}`);
  return from;
}

/** Picture bytes belong to machine state. A link cannot redirect the pool, a child or the leaf. */
export async function writeArtifact(
  root: string,
  file: StoredFile<unknown, "state">,
  source: string | Uint8Array,
): Promise<string> {
  assertStoredFile(file, "state");
  const { path, machine } = file;
  const bytes = Buffer.from(source);
  inside(machine.state, root);
  inside(root, dirname(path));
  let dir: string = machine.state;
  await mkdir(dir, { recursive: true });
  for (const part of inside(dir, dirname(path)).split(sep).filter(Boolean)) {
    dir = join(dir, part);
    await mkdir(dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    if (!(await lstat(dir)).isDirectory()) throw Error(`Expected an artifact directory at ${dir}`);
  }
  try {
    if (!(await lstat(path)).isFile()) throw Error(`Expected a regular artifact at ${path}`);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
  storedFiles.publishArtifact(file, bytes);
  return path;
}

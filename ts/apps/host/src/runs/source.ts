import { execHostFile } from "@pe/host-internal/host-child";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

export async function sourceSlice(
  ref: string,
  root: string,
  commit?: string,
  installed = Boolean(commit),
) {
  const match = /^((?:ts|dotnet)\/(?:[\w.-]+\/)*[\w.-]+\.(?:cs|ts|js)):([1-9]\d{0,7})$/.exec(ref);
  if (!match || match[1]!.split("/").includes("..")) throw Error("Expected source path:line");
  const path = match[1]!;
  const line = Number(match[2]);
  const options = {
    encoding: "utf8",
    cwd: root,
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
  } as const;
  let source: string;
  if (installed) {
    if (!commit) throw Error("Missing build commit");
    const manifest = z
      .object({ commit: z.literal(commit), sha256: z.string() })
      .parse(JSON.parse(await readFile(join(root, "src-manifest.json"), "utf8")));
    const archive = join(root, "src.tar.gz");
    if (
      createHash("sha256")
        .update(await readFile(archive))
        .digest("hex") !== manifest.sha256
    )
      throw Error("Source archive digest mismatch");
    source = (await execHostFile("tar", ["-xOzf", archive, path], options)).stdout.toString();
  } else {
    commit =
      commit ??
      (await execHostFile("git", ["rev-parse", "HEAD"], options)).stdout.toString().trim();
    source = (await execHostFile("git", ["show", commit + ":" + path], options)).stdout.toString();
  }
  const lines = source.split(/\r?\n/);
  if (line > lines.length) throw Error("Line out of range");
  const start = Math.max(1, line - 10);
  return { commit, path, start, source: lines.slice(start - 1, line + 40).join("\n") };
}

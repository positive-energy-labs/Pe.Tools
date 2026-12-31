import { cloudVersionSchema } from "@pe/host-contracts/agent";
import { DOCUMENT_IDENTITY_AUTHORITY } from "@pe/host-contracts/contracts";
import type { HostOps } from "@pe/host-contracts/generated";
import { nativeResponseSchema } from "@pe/host-contracts/native-schemas";
import type { CloudDownloadResult } from "@pe/host-contracts/pe-revit-contract";
import { type StepRunner } from "@pe/host-core";
import {
  productIO,
  productRefusal,
  productTry,
  stepResult,
} from "@pe/host-internal/product-command";
import { Effect } from "effect";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { constants, copyFile, lstat, mkdir, realpath } from "node:fs/promises";
import { dirname, extname, relative } from "node:path";
import { z } from "zod";
import { runOperatorStep, type CopyEvidence } from "./operator.ts";
import { type Target, lifecycleRoster } from "./lifecycle.ts";

export async function hashFile(path: string) {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk as Buffer);
    bytes += (chunk as Buffer).length;
  }
  return { sha256: hash.digest("hex"), bytes };
}

type CloudVersion = z.infer<typeof cloudVersionSchema>;
export async function plainPath(path: string, directory = false) {
  const stat = await lstat(path);
  if (
    (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) ||
    relative(path, await realpath(path))
  )
    throw Error(`Expected a plain, unaliased ${directory ? "directory" : "file"} at ${path}`);
}

async function ensureCopyHome(path: string): Promise<void> {
  try {
    await plainPath(path, true);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(path) === path) throw error;
    await ensureCopyHome(dirname(path));
    await mkdir(path, { recursive: true });
    await plainPath(path, true);
  }
}

async function verifyCopy(path: string, expected?: string) {
  await plainPath(path);
  const bytes = await hashFile(path);
  if (!bytes.bytes || bytes.sha256 !== expected)
    throw Error(`Copy does not match the admitted bytes. Inspect ${path} before retrying.`);
  return { path, ...bytes };
}

async function prepareCopyRoot(path: string) {
  const root = dirname(path);
  await ensureCopyHome(dirname(root));
  await mkdir(root);
  await plainPath(root, true);
}

export async function copyDocument(p: {
  destination?: string;
  launch: { source: string } | null;
  sha256?: string;
}): Promise<CopyEvidence> {
  const path = p.destination!;
  const { source } = p.launch!;
  await prepareCopyRoot(path);
  await plainPath(source);
  await copyFile(source, path, constants.COPYFILE_EXCL);
  return verifyCopy(path, p.sha256);
}

export const downloadCopy = Effect.fn("Instances.downloadCopy")(function* (
  step: StepRunner,
  target: Target,
  path: string,
  version: CloudVersion,
) {
  if (!target.pipeName)
    return yield* productRefusal("Session has no ready pipe for cloud download.");
  yield* productIO("file.copy", () => prepareCopyRoot(path));
  const downloaded = yield* runOperatorStep<CloudDownloadResult>(step, "instances.open.download", {
    rpc: "cloud.download",
    pipeName: target.pipeName,
    params: {
      projectId: version.projectId,
      versionId: version.versionId,
      targetPath: path,
      overwrite: false,
    },
  });
  if (
    downloaded.versionId !== version.versionId ||
    (version.itemId && downloaded.itemId !== version.itemId) ||
    relative(path, downloaded.targetPath)
  )
    return yield* productRefusal(
      `The SDK download did not attest the requested version at ${path}. Inspect it before retrying.`,
    );
  return yield* productIO("file.verify", () =>
    verifyCopy(downloaded.targetPath, downloaded.sha256Hex),
  );
});

export const inspectCopy = Effect.fn("Instances.inspectCopy")(function* (
  step: StepRunner,
  target: Target,
  copy: CopyEvidence,
) {
  const { process, selection, launchId } = target;
  const key = "instances.inspect-copy";
  for (let attempt = 0; attempt < 40; attempt++) {
    const roster = yield* lifecycleRoster("copy.roster");
    const matches = roster.filter(
      (s) =>
        s.session === launchId &&
        s.pid === process.pid &&
        s.processStartUtcUnixMs === Date.parse(process.processStartUtc),
    );
    const [socket] = matches;
    if (!socket) {
      yield* Effect.sleep("500 millis");
      continue;
    }
    if (
      matches.length !== 1 ||
      socket.documents?.length !== 0 ||
      socket.documentIdentity !== DOCUMENT_IDENTITY_AUTHORITY ||
      !("id" in selection)
    )
      return yield* productRefusal("Copy inspection requires one empty, identified session.");
    const body: HostOps[typeof key]["request"] = {
      session: launchId,
      family: extname(copy.path) === ".rfa",
      sha256: copy.sha256,
    };
    const response = yield* step
      .native({
        key,
        sessionId: launchId,
        requestId: selection.id.slice("pea-".length),
        body,
        target: null,
      })
      .pipe(Effect.flatMap(stepResult));
    const facts = yield* productTry("copy.inspect", () =>
      nativeResponseSchema(key).parse(response),
    );
    if (
      facts.sha256 !== copy.sha256 ||
      relative(copy.path, facts.path) ||
      (body.family && facts.workshared)
    )
      return yield* productRefusal(
        "Native copy inspection disagrees with the verified destination.",
      );
    yield* productIO("file.verify", () => verifyCopy(copy.path, copy.sha256));
    return facts.workshared;
  }
  return yield* productRefusal("The new Revit process did not attach for copy inspection.");
});

import { execHostFileSync } from "@pe/host-internal/host-child";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export type ReceiptBuildStamp = { version: string; build: string; commit: string };

declare const __PE_WEB_RECEIPT_BUILD__: ReceiptBuildStamp | undefined;
export const servedWebStamp =
  typeof __PE_WEB_RECEIPT_BUILD__ !== "undefined" ? __PE_WEB_RECEIPT_BUILD__ : undefined;

export function receiptBuildStamp(
  kind: "release" | "dev",
  root = resolve(import.meta.dirname, "../../../.."),
): ReceiptBuildStamp {
  const commit = execHostFileSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  if (!/^[0-9a-f]{40}$/.test(commit))
    throw new Error(`build stamp: git HEAD is not a commit: ${commit}`);
  const version =
    kind === "dev"
      ? "dev"
      : (
          JSON.parse(readFileSync(resolve(root, "product.payloads.json"), "utf8")) as {
            version: string;
          }
        ).version;
  if (kind === "release") return { version, build: commit.slice(0, 12), commit };
  const git = (args: string[]) =>
    execHostFileSync("git", args, { cwd: root, maxBuffer: 64 * 1024 * 1024 });
  const hash = createHash("sha256")
    .update(commit)
    .update(git(["diff", "HEAD", "--binary", "--no-ext-diff"]));
  const untracked = git(["ls-files", "--others", "--exclude-standard", "-z"])
    .toString("utf8")
    .split("\0")
    .filter(Boolean)
    .sort();
  for (const path of untracked)
    hash
      .update(path)
      .update("\0")
      .update(
        createHash("sha256")
          .update(readFileSync(resolve(root, path)))
          .digest(),
      );
  return { version, build: `${commit.slice(0, 12)}-${hash.digest("hex")}`, commit };
}

export function receiptBuildDefines(kind: "release" | "dev") {
  const receipt = receiptBuildStamp(kind);
  const stamp = JSON.stringify(receipt);
  return {
    __PE_HOST_RECEIPT_BUILD__: stamp,
    __PE_WEB_RECEIPT_BUILD__: stamp,
    __PE_SOURCE_COMMIT__: JSON.stringify(receipt.commit),
  };
}

export const HOST_CONTRACT_VERSION = 58 as const;

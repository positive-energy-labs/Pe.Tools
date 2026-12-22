import { storedFiles } from "@pe/host-contracts/node/kinds";
import { sha256Hex } from "@pe/host-contracts/node/kinds";
import { stateTree } from "@pe/host-contracts/node/service-identity";

export const derivedKey = (source: Uint8Array | string, producer: string) =>
  sha256Hex(`${sha256Hex(source)}
${producer}`);

export function derivedFor(
  root: string,
  project: string | null,
): ReturnType<typeof storedFiles.derived> {
  const tree = stateTree(root);
  return storedFiles.derived(project ? tree.home({ root: project, tier: "project" }) : tree);
}

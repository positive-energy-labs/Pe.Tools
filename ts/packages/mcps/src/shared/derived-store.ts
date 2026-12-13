import { storedFiles } from "@pe/host-contracts/node/kinds";
import { sha256Hex } from "@pe/host-contracts/node/kinds";
import { stateTree } from "@pe/host-contracts/node/service-identity";

/** What a derived file is derived from: the source bytes and the producer's identity, options included. */
export const derivedKey = (source: Uint8Array | string, producer: string) =>
  sha256Hex(`${sha256Hex(source)}
${producer}`);

/**
 * The derived store (ADR 0037 rule 6): the `Derived` folder of the project home the caller names
 * (resolved from its target document's pointer, ADR 0064), so every person on that project finds
 * the same files; with none, this machine's `state\Derived`. Never the user home, never a temp folder.
 */
export function derivedFor(
  root: string,
  project: string | null,
): ReturnType<typeof storedFiles.derived> {
  const tree = stateTree(root);
  return storedFiles.derived(project ? tree.home({ root: project, tier: "project" }) : tree);
}

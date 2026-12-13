import { createHash } from "node:crypto";
import { isCompilerInput } from "../script-inputs.ts";

/** Commit to every compiler input's exact path and byte digest in canonical path order. */
export function scriptSourceRevision(members: readonly { path: string; sha256: string }[]): string {
  const inputs = members
    .filter((member) => isCompilerInput(member.path))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((member) => [member.path, member.sha256]);
  return createHash("sha256").update(JSON.stringify(inputs)).digest("hex");
}

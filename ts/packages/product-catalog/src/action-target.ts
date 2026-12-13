import type { Command } from "@pe/host-contracts/agent";
import type { ExecutionTarget } from "@pe/host-contracts/agent/target";

type DocumentExecutionTarget = Extract<ExecutionTarget, { kind: "document" }>;

/** The document a caller holds: its address or act, and the session of its one roster row when known. */
export type CommandDocument = {
  readonly session?: string;
  readonly target: DocumentExecutionTarget;
};
export function targetForCommand(
  actions: Readonly<Record<string, Command>>,
  key: string,
  input: Record<string, unknown>,
  document?: CommandDocument,
): import("@pe/host-contracts/agent/target").ExecutionTarget {
  const command = Object.hasOwn(actions, key) ? actions[key] : undefined;
  if (command?.target) return command.target(input);
  if (command?.needs === "nothing") return { kind: "host" };
  if (document && command?.needs !== "session") return document.target;
  if (document?.session) return { kind: "session", session: document.session };
  throw Error(`Command '${key}' requires an exact target`);
}

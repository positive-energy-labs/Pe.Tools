import type { Caller, DocumentActTarget, ExecutionTarget, OpenFence } from "@pe/agent-contracts";
import { documentActTargetSchema, sameOpenFence } from "@pe/agent-contracts";
import type { BridgeStateSnapshot } from "@pe/host-contracts/contracts";
import { refused } from "@pe/host-internal/command-executor";

/**
 * The host remembers the exact opening an agent last read. Pea is keyed by thread and an external
 * MCP by context. A write's submitted fence must agree with this evidence at dispatch.
 */
const agentOf = (caller: Caller): string | undefined =>
  caller.kind === "pea"
    ? `pea:${caller.thread}`
    : caller.kind === "external-mcp"
      ? `external-mcp:${caller.context}`
      : undefined;

// ponytail: process-lifetime map, one row per (agent, document); evict on thread end if it grows.
const lastRead = new Map<string, OpenFence>();
const slot = (agent: string, act: { key: string }) => `${agent}\u0000${act.key}`;

/** Remember the exact open an agent's read ran against. */
export function recordRead(caller: Caller, read: DocumentActTarget): void {
  const agent = agentOf(caller);
  if (agent) lastRead.set(slot(agent, read), read.fence);
}

/** The current act on a key: its one roster row's fence. Undefined when no row or several hold it. */
export function openAct(
  documents: BridgeStateSnapshot["openDocuments"] | undefined,
  key: string | null | undefined,
) {
  const held = key ? (documents?.filter((doc) => doc.key === key) ?? []) : [];
  return held.length === 1
    ? documentActTargetSchema.safeParse({ key, fence: held[0]!.fence }).data
    : undefined;
}

/** The last confirmed read may establish a grant basis, but never replaces an admitted act. */
export function lastReadAct(caller: Caller, key: DocumentActTarget["key"]): DocumentActTarget {
  const agent = agentOf(caller);
  const fence = agent ? lastRead.get(slot(agent, { key })) : undefined;
  if (!fence) throw refused("Read this document before writing it", "read-set");
  return { key, fence };
}

/** Carry the submitted act unchanged. An agent write also requires a matching confirmed read. */
export function writeAct(
  caller: Caller,
  target: Extract<ExecutionTarget, { kind: "document" }>,
  readOnly: boolean,
): DocumentActTarget {
  const { key } = target;
  if (!("fence" in target))
    throw refused("The document target lacks an exact key and fence", "missing");
  if (!readOnly && agentOf(caller) && !sameOpenFence(lastReadAct(caller, key).fence, target.fence))
    throw refused("The submitted fence differs from the last confirmed read", "stale-fence");
  return { key, fence: target.fence };
}

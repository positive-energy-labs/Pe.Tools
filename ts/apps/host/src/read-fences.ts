import type {
  Caller,
  DocumentActTarget,
  ExecutionTarget,
  OpenFence,
} from "@pe/host-contracts/agent";
import { documentActTargetSchema, sameOpenFence } from "@pe/host-contracts/agent";
import type { BridgeStateSnapshot } from "@pe/host-contracts/contracts";
import { refused } from "@pe/host-internal/command-executor";

/** Pea writes must match the exact opening its thread last read. */
const agentOf = (caller: Caller) => (caller.kind === "pea" ? caller.thread : undefined);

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
  const [document] = held;
  return held.length === 1 && document
    ? documentActTargetSchema.safeParse({ key, fence: document.fence }).data
    : undefined;
}

/** A write must match the opening last confirmed by a read. */
function lastReadAct(caller: Caller, key: DocumentActTarget["key"]): DocumentActTarget {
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

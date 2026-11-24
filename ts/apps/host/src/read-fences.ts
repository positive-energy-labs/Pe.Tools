import type {
  Caller,
  DocumentActTarget,
  DocumentKey,
  ExecutionTarget,
  OpenFence,
} from "@pe/agent-contracts";
import { documentActTargetSchema } from "@pe/agent-contracts";
import type { BridgeStateSnapshot } from "@pe/host-contracts/contracts";
import { refused } from "@pe/host-internal/command-executor";

/**
 * Owner ruling 5 (host-bound fencing): an agent's write is fenced by the exact open it last read,
 * held here so no fence token rides the agent's prompt. Agents are keyed by their stable identity:
 * Pea by thread, an external MCP by its context. Humans and pages act on the shell cut they see,
 * so their fence is the admission's own.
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

export function openAct(
  documents: BridgeStateSnapshot["openDocuments"] | undefined,
  openId: string | null | undefined,
) {
  const document = openId ? documents?.find((doc) => doc.openId === openId) : undefined;
  return documentActTargetSchema.safeParse({ key: document?.key, fence: document?.fence }).data;
}

/**
 * The act a native action carries. A human's is the admission's exact key and fence (the cut they
 * act on). An agent's write takes only the key from its target; the fence is its own last read of
 * that document, held here, so a fence a client happens to send never admits a write. A read-only
 * action pins the selected open. Dispatch records the fence when a successful reply confirms it.
 */
export function writeAct(
  caller: Caller,
  target: Extract<ExecutionTarget, { kind: "document" }>,
  readOnly: boolean,
  /** The key the host itself located for this target's open; an agent's client may send none. */
  located: DocumentKey | null = null,
): DocumentActTarget {
  const missing = () => refused("The document target lacks an exact key and fence", "missing");
  const agent = agentOf(caller);
  const key = target.key ?? (agent ? located : undefined);
  if (!key) throw missing();
  if (!agent || readOnly) {
    if (!target.fence) throw missing();
    return { key, fence: target.fence };
  }
  const fence = lastRead.get(slot(agent, { key }));
  if (!fence) throw refused("Read this document before writing it", "read-set");
  return { key, fence };
}

import type { Caller, DocumentActTarget, ExecutionTarget, OpenFence } from "@pe/agent-contracts";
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

/**
 * The act a native action carries: the admission's exact fence, and for an agent's write, the fence
 * of its last read of that document. A read-only action is itself the read; it needs no prior one.
 */
export function writeAct(
  caller: Caller,
  target: Extract<ExecutionTarget, { kind: "document" }>,
  readOnly: boolean,
): DocumentActTarget {
  const { key, fence } = target;
  if (!key || !fence) throw refused("The document target lacks an exact key and fence", "missing");
  const agent = agentOf(caller);
  if (!agent) return { key, fence };
  if (readOnly) {
    lastRead.set(slot(agent, { key }), fence);
    return { key, fence };
  }
  const read = lastRead.get(slot(agent, { key }));
  if (!read) throw refused("Read this document before writing it", "read-set");
  if (
    read.incarnationId !== fence.incarnationId ||
    read.openId !== fence.openId ||
    read.keyEpoch !== fence.keyEpoch
  )
    throw refused("The document reopened since this caller last read it; read it again", "stale-fence");
  return { key, fence: read };
}

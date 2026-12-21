import type { Caller, holdOriginSchema } from "@pe/host-contracts/agent";
import type { z } from "zod";

/** Both script doors overwrite caller evidence after admitting the transport caller; retired in 1C. */
export const scriptCallerEvidence = (
  caller: Caller,
): { caller: "Agent" | "Person"; holdOrigin: z.infer<typeof holdOriginSchema> | null } => ({
  caller: caller.kind !== "human" ? "Agent" : "Person",
  holdOrigin:
    caller.kind === "pea" ? { threadId: caller.thread, runId: caller.run?.turn ?? null } : null,
});

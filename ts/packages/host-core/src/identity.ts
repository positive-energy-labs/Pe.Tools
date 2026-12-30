import {
  humanViaSchema,
  pairingIdSchema,
  type Caller,
  type Author,
  type ShellTimelineActor,
  type RefusalCode,
} from "@pe/host-contracts/agent";
import { sha256Hex } from "./sha256.ts";
import { z } from "zod";
import { Effect } from "effect";

import {
  RequestIdentity,
  type AgentRunRef,
  type RequestIdentityValue,
  type Verified,
  type Writer,
} from "./ports.ts";
import { Refused, RunRegistry } from "./services.ts";

export type HumanVia = z.infer<typeof humanViaSchema>;

export type { RequestIdentityValue, Writer };

const refused = (problem: RefusalCode, status: number, message: string) =>
  new Refused({ next: { kind: "person" }, problem, status, message });

const runRef = (ref: AgentRunRef): AgentRunRef =>
  Object.freeze({ thread: ref.thread, turn: ref.turn });

const identity = (requestId: string, caller: Caller, readOnly: boolean): RequestIdentityValue =>
  Object.freeze({ requestId, caller: Object.freeze(caller), readOnly });

export const identify: (
  verified: Verified,
  requestId: string,
  via: HumanVia,
) => Effect.Effect<RequestIdentityValue, Refused, RunRegistry> = Effect.fn("identity.identify")(
  function* (verified: Verified, requestId: string, measured: HumanVia) {
    const via = humanViaSchema.safeParse(measured).data ?? "tailnet";
    switch (verified.kind) {
      case "absent":
        return identity(requestId, { kind: "anonymous" }, true);

      case "person": {
        if (verified.role === "guest")
          return yield* refused("auth.guest", 403, "Guest Share visitors have no Pe access.");
        return identity(
          requestId,
          {
            kind: "human",
            via,
            ...(verified.login !== undefined ? { login: verified.login } : {}),
            ...(verified.device !== undefined ? { device: verified.device } : {}),
          },
          verified.role !== "owner",
        );
      }

      case "mcp-client":
        return identity(
          requestId,
          {
            kind: "external-mcp",
            context: `t3:mcp:${verified.device}`,
            label: verified.label,
            device: verified.device,
          },
          verified.readOnly,
        );

      case "agent": {
        if (verified.initiator === "guest")
          return yield* refused("auth.guest", 403, "Guest Share turns have no Pe access.");
        if (verified.initiator !== "owner")
          return identity(
            requestId,
            {
              kind: "external-mcp",
              context: verified.turn
                ? `t3:client:${verified.thread}:${verified.turn}`
                : `t3:client:${verified.thread}`,
              label: "t3-client",
            },
            true,
          );
        if (!verified.turn)
          return identity(
            requestId,
            { kind: "pea", context: `t3:${verified.thread}`, thread: verified.thread },
            false,
          );
        const run = runRef({ thread: verified.thread, turn: verified.turn });
        const ancestors = verified.ancestors.map(runRef);
        yield* (yield* RunRegistry).open(run, ancestors, verified.stopRequested);
        return identity(
          requestId,
          {
            kind: "pea",
            context: `t3:${verified.thread}:${verified.turn}`,
            thread: verified.thread,
            run,
            root: ancestors.at(-1) ?? run,
          },
          false,
        );
      }

      default:
        return yield* refused(
          "auth.rejected",
          401,
          "The host server refused this request's credential.",
        );
    }
  },
);

export const writer: (id: RequestIdentityValue) => Effect.Effect<Writer, Refused, RunRegistry> =
  Effect.fn("identity.writer")(function* (id: RequestIdentityValue) {
    if (id.readOnly !== false)
      return yield* refused("auth.read-only", 403, "This session is read-only.");
    if (id.caller.kind === "external-mcp" && !workAuthor(id.caller))
      return yield* refused("device.unpaired", 403, "This session has no verified pairing.");
    yield* (yield* RunRegistry).assertRunAdmission(id.caller);
    return Object.freeze({ requestId: id.requestId, caller: id.caller, readOnly: false }) as Writer;
  });

export const writerFromContext: Effect.Effect<Writer, Refused, RequestIdentity | RunRegistry> =
  Effect.gen(function* () {
    return yield* writer(yield* RequestIdentity);
  });

export function workAuthor(
  caller: Caller | ShellTimelineActor,
): { key: string; by: Author } | null {
  if (caller.kind === "page") return workAuthor(caller.initiator);
  const stamp = (by: Author, identity: string | null) => ({
    by,
    key: `work:${by}:${sha256Hex(JSON.stringify(identity))}`,
  });
  switch (caller.kind) {
    case "human":
      return stamp("human", caller.ownsUnnamed ? null : (caller.person ?? null));
    case "pea":
      return caller.thread ? stamp("pea", caller.thread) : null;
    case "external-mcp":
      return caller.device !== undefined && pairingIdSchema.safeParse(caller.device).success
        ? stamp("device", caller.device)
        : null;
    default:
      return null;
  }
}

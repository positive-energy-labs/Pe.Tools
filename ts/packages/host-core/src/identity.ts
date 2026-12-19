import { humanViaSchema, type Caller } from "@pe/host-contracts/agent";
import { z } from "zod";
/**
 * Request identity projection and branded `Writer` minting (ADR 0072, P-021).
 *
 * Every mutator in `@pe/host-core` requires a `Writer`, which only `writer(id)` (or
 * `writerFromContext`) mints, after refusing read-only identities and checking
 * `RunRegistry.assertRunAdmission`. A raw `RequestIdentityValue` cannot satisfy `Writer` at compile
 * time, and nothing else in the package casts to it.
 *
 * Every branch fails closed: an unknown `Verified.kind` is a rejected credential, any person role
 * other than `owner` reads only, and any agent initiator other than `owner` is a read-only external
 * MCP client that never registers a Pea run.
 */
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

const refused = (problem: string, status: number, message: string) =>
  new Refused({ problem, status, message });

/** Exactly `{ thread, turn }`: `Caller` run refs are strict, so a verifier's extra keys never ride along. */
const runRef = (ref: AgentRunRef): AgentRunRef =>
  Object.freeze({ thread: ref.thread, turn: ref.turn });

const identity = (requestId: string, caller: Caller, readOnly: boolean): RequestIdentityValue =>
  Object.freeze({ requestId, caller: Object.freeze(caller), readOnly });

/**
 * Projects a verified transport principal into a `RequestIdentityValue` (porting
 * `apps/host/src/control.ts:238-262` and the person roles of `apps/host/src/request-identity.ts`).
 * A live owner-initiated Pea turn is registered with `RunRegistry.open` before this returns, so
 * the identity it hands back is already subject to Stop.
 *
 * `via` is how a person reached the host: the shell passes what it measured from the socket for
 * `PrincipalVerifier.verify`. It is required because it carries privilege (`local` sees every
 * device's receipts and may capture Revit windows); write access still follows `role` alone.
 * An untyped caller that omits it, or passes a value this build does not know, gets `tailnet`:
 * only a literal `"local"` is ever labelled local.
 */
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
          // `client`, and any role this build does not know, reads only.
          verified.role !== "owner",
        );
      }

      case "agent": {
        if (verified.initiator === "guest")
          return yield* refused("auth.guest", 403, "Guest Share turns have no Pe access.");
        if (verified.initiator !== "owner")
          // Paired read-only client turns (and any unrecorded role, fail-closed) never gain Pea writes.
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
          // Between turns Pea reads; a write has no run to stand on and is refused as `run.none`.
          return identity(
            requestId,
            { kind: "pea", context: `t3:${verified.thread}`, thread: verified.thread },
            false,
          );
        const run = runRef({ thread: verified.thread, turn: verified.turn });
        const ancestors = verified.ancestors.map(runRef);
        const registry = yield* RunRegistry;
        yield* registry.open(run, ancestors, verified.stopRequested);
        const active = identity(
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
        // A Stop or end already observed by this Host wins over an older session reading.
        // Preserve ordinary read access on refusal. Never attach origin to Caller or Writer.
        if (
          verified.initiatingLocalOwner !== true ||
          verified.stopRequested !== false ||
          via !== "local" ||
          (yield* Effect.result(registry.assertRunAdmission(active.caller)))._tag === "Failure"
        )
          return active;
        return Object.freeze({ ...active, localOwner: true as const });
      }

      default:
        // `rejected`, and any verdict this build does not know: never read as `absent`.
        return yield* refused(
          "auth.rejected",
          401,
          "The host server refused this request's credential.",
        );
    }
  },
);

/**
 * Mints a branded `Writer` from a `RequestIdentityValue`: the only place the brand is minted.
 * A read-only identity is refused (`403 auth.read-only`) before `RunRegistry` is consulted; then
 * `RunRegistry.assertRunAdmission` refuses a Pea caller with no run (`run.none`), a closed run, or
 * a stopped run or ancestor. Each write door re-checks run admission inside its own transaction,
 * so a Stop landing after minting still refuses the write.
 */
export const writer: (id: RequestIdentityValue) => Effect.Effect<Writer, Refused, RunRegistry> =
  Effect.fn("identity.writer")(function* (id: RequestIdentityValue) {
    if (id.readOnly !== false)
      return yield* refused("auth.read-only", 403, "This session is read-only.");
    yield* (yield* RunRegistry).assertRunAdmission(id.caller);
    // The brand's one mint: a frozen copy, so the checked fields cannot change after the check.
    return Object.freeze({ requestId: id.requestId, caller: id.caller, readOnly: false }) as Writer;
  });

/** Mints a `Writer` from the current fiber's `RequestIdentity` (what a door provides per request). */
export const writerFromContext: Effect.Effect<Writer, Refused, RequestIdentity | RunRegistry> =
  Effect.gen(function* () {
    return yield* writer(yield* RequestIdentity);
  });

/**
 * Request identity projection and branded `Writer` minting (ADR 0072, P-021).
 *
 * Every mutator in `@pe/host-core` requires a `Writer`, which can only be obtained from `writer(id)`
 * (or `writerFromContext`) after checking `id.readOnly` and `RunRegistry.assertRunAdmission`.
 * Raw `RequestIdentityValue` cannot satisfy `Writer` at compile time.
 */
import { Effect } from "effect";
import { RequestIdentity, type RequestIdentityValue, type Verified, type Writer } from "./ports.ts";
import { Refused, RunRegistry } from "./services.ts";

export type { RequestIdentityValue, Writer };

/**
 * Projects a verified transport principal into a `RequestIdentityValue`, registering any live
 * owner-initiated Pea turn with `RunRegistry` (porting `apps/host/src/control.ts:238-262`).
 */
export const identify: (
  verified: Verified,
  requestId: string,
) => Effect.Effect<RequestIdentityValue, Refused, RunRegistry> = Effect.fn("identity.identify")(
  function* (verified: Verified, requestId: string) {
    switch (verified.kind) {
      case "rejected":
        return yield* new Refused({
          problem: "auth.rejected",
          status: 401,
          message: "The host server refused this request's credential.",
        });

      case "absent":
        return {
          requestId,
          caller: Object.freeze({ kind: "anonymous" }),
          readOnly: true,
        } satisfies RequestIdentityValue;

      case "person": {
        if (verified.role === "guest") {
          return yield* new Refused({
            problem: "auth.guest",
            status: 403,
            message: "Guest Share visitors have no Pe access.",
          });
        }
        const readOnly = verified.role !== "owner";
        return {
          requestId,
          caller: Object.freeze({
            kind: "human",
            via: readOnly ? "tailnet" : "local",
            ...(verified.login !== undefined ? { login: verified.login } : {}),
            ...(verified.device !== undefined ? { device: verified.device } : {}),
          }),
          readOnly,
        } satisfies RequestIdentityValue;
      }

      case "agent": {
        if (verified.initiator === "guest") {
          return yield* new Refused({
            problem: "auth.guest",
            status: 403,
            message: "Guest Share turns have no Pe access.",
          });
        }
        if (verified.initiator !== "owner") {
          // Paired read-only client turns (and any non-owner role, fail-closed) never gain Pea writes.
          return {
            requestId,
            caller: Object.freeze({
              kind: "external-mcp",
              context: verified.turn
                ? `t3:client:${verified.thread}:${verified.turn}`
                : `t3:client:${verified.thread}`,
              label: "t3-client",
            }),
            readOnly: true,
          } satisfies RequestIdentityValue;
        }
        if (!verified.turn) {
          // Between turns Pea reads; a write has no run to stand on and is refused as `run.none`.
          return {
            requestId,
            caller: Object.freeze({
              kind: "pea",
              context: `t3:${verified.thread}`,
              thread: verified.thread,
            }),
            readOnly: false,
          } satisfies RequestIdentityValue;
        }
        const run = Object.freeze({ thread: verified.thread, turn: verified.turn });
        const root = Object.freeze(verified.ancestors.at(-1) ?? run);
        const runs = yield* RunRegistry;
        yield* runs.open(run, verified.ancestors, verified.stopRequested);
        return {
          requestId,
          caller: Object.freeze({
            kind: "pea",
            context: `t3:${verified.thread}:${verified.turn}`,
            thread: verified.thread,
            run,
            root,
          }),
          readOnly: false,
        } satisfies RequestIdentityValue;
      }
    }
  },
);

/**
 * Mints a branded `Writer` token from a `RequestIdentityValue`.
 * Refuses read-only sessions (`403 auth.read-only`) and enforces `RunRegistry.assertRunAdmission`.
 */
export const writer: (id: RequestIdentityValue) => Effect.Effect<Writer, Refused, RunRegistry> =
  Effect.fn("identity.writer")(function* (id: RequestIdentityValue) {
    if (id.readOnly) {
      return yield* new Refused({
        problem: "auth.read-only",
        status: 403,
        message: "This session is read-only.",
      });
    }
    const runs = yield* RunRegistry;
    yield* runs.assertRunAdmission(id.caller);
    return id as Writer;
  });

/** Mints a `Writer` from the current fiber's `RequestIdentity` context. */
export const writerFromContext: Effect.Effect<Writer, Refused, RequestIdentity | RunRegistry> =
  Effect.gen(function* () {
    const id = yield* RequestIdentity;
    return yield* writer(id);
  });

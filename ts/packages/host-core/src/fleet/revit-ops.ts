import type { DocumentActTarget, NativeValue } from "@pe/host-contracts/agent";
import type { CatalogReadKey } from "@pe/host-contracts/agent/handle";
import type { HostOps } from "@pe/host-contracts/generated";
import { Effect } from "effect";
import type { RequestIdentity } from "../ports.ts";
import {
  RevitFleet,
  RevitRead,
  type Dispatched,
  type FeedDeps,
  type Refused,
  type RevitReadArgs,
} from "../services.ts";
import { sha256Hex } from "../sha256.ts";

export type RevitOpKey = keyof HostOps;
export type RevitOpRequest<K extends RevitOpKey> = HostOps[K]["request"];
export type RevitOpResponse<K extends RevitOpKey> = HostOps[K]["response"];

export interface TypedDispatched<K extends RevitOpKey> extends Omit<Dispatched, "outcome"> {
  readonly outcome:
    | { readonly kind: "succeeded"; readonly result: RevitOpResponse<K> }
    | Exclude<Dispatched["outcome"], { readonly kind: "succeeded" }>;
}

/**
 * Typed generated `RevitOps` Effect client over `RevitFleet` and `RevitRead`.
 * Callers pass strongly-typed `HostOps[K]["request"]` payloads and receive typed outcomes.
 */
export interface RevitOpsClient {
  readonly read: <K extends CatalogReadKey>(
    key: K,
    args: RevitReadArgs<K>,
  ) => Effect.Effect<NativeValue<K>, Refused, FeedDeps | RequestIdentity>;
  readonly dispatch: <K extends RevitOpKey>(
    key: K,
    options: {
      readonly requestId: string;
      readonly sessionId: string;
      readonly body: RevitOpRequest<K>;
      readonly target: DocumentActTarget | null;
      readonly via?: string | null;
    },
  ) => Effect.Effect<TypedDispatched<K>>;
  readonly opState: (sessionId: string, requestId: string) => Effect.Effect<Dispatched>;
  readonly cancel: (requestId: string) => Effect.Effect<void>;
}

export const makeRevitOps: Effect.Effect<RevitOpsClient, never, RevitFleet | RevitRead> =
  Effect.gen(function* () {
    const fleet = yield* RevitFleet;
    const readService = yield* RevitRead;

    return {
      read: (key, args) => readService.native(key, args),
      dispatch: <K extends RevitOpKey>(
        key: K,
        options: {
          readonly requestId: string;
          readonly sessionId: string;
          readonly body: RevitOpRequest<K>;
          readonly target: DocumentActTarget | null;
          readonly via?: string | null;
        },
      ): Effect.Effect<TypedDispatched<K>> => {
        const via = options.via ?? null;
        return fleet
          .dispatch({
            requestId: options.requestId,
            intentSha: sha256Hex(
              JSON.stringify({
                sessionId: options.sessionId,
                key,
                body: options.body,
                target: options.target,
                ...(via !== null ? { via } : {}),
              }),
            ),
            sessionId: options.sessionId,
            key,
            body: options.body,
            target: options.target,
            via,
          })
          .pipe(Effect.map((dispatched) => dispatched as TypedDispatched<K>));
      },
      opState: fleet.opState,
      cancel: fleet.cancel,
    };
  });

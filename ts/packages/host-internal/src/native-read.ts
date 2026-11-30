import { Context, type Effect, type Schema } from "effect";
import type { HostSessionScope } from "@pe/host-contracts/operation-types";
export { canonicalJson } from "./read-admission.ts";
import type {
  DoorFailure,
  NativeAnswer,
  RequestIdentity,
  ResolvedReadDescriptor,
} from "./request-contracts.d.ts";

export interface NativeReadInput {
  /** The exact opening already admitted for a retained acquisition. */
  readonly admittedFence?: HostSessionScope["documentFence"];
  readonly key: string;
  readonly input: unknown;
  readonly scope: HostSessionScope;
  /** A publication can keep its last Value while an earlier native read settles. */
  readonly waitForRetirement?: boolean;
  readonly demand?: ReadingDemand;
  readonly label?: string;
}

export type ReadingDemand = Readonly<{ current(): boolean }>;

/** The one native Read admission (ADR 0029 rule 16): every call is admitted for its own caller,
 * then joins the shared native flight. Routes never mint a prepared read or supply a codec. */
export class HostNativeRead extends Context.Service<
  HostNativeRead,
  {
    readonly resolve: (
      request: NativeReadInput,
    ) => Effect.Effect<ResolvedReadDescriptor, DoorFailure, RequestIdentity>;
    readonly read: (
      request: NativeReadInput,
    ) => Effect.Effect<NativeAnswer<Schema.Json>, DoorFailure, RequestIdentity>;
  }
>()("pe/HostNativeRead") {}

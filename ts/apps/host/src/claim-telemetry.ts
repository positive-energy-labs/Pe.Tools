import { Context } from "effect";

/** What the service claim measured: how long the host took to listen and to win (or lose) the claim. */
export interface ClaimTelemetry {
  /** Process start to the bound listener's claim request. */
  readonly bootToListenMs: number;
  /** Claim request to the claim acquired or finally refused, retries included. */
  readonly claimMs: number;
  /** SDK `claimServiceHost` calls made, at least one. */
  readonly claimAttempts: number;
}

/**
 * Milliseconds since process start at which the listener actually bound. Provided by the server
 * layer right after the bind, so route-graph build time never inflates `bootToListenMs`.
 */
export class ListenedAt extends Context.Service<ListenedAt, { readonly ms: number }>()(
  "pe/ListenedAt",
) {}

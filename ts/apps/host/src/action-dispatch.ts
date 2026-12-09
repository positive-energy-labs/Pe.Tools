/** Transient routing to the journal that owns a wire request. No execution or writable state lives here. */
import type { Observed, SdkEnvelopeEvidence, Touched } from "@pe/agent-contracts";

export type DispatchRefusal = { kind: "cancelled" | "refused"; message: string };
export type BridgeNativeTerminal = { readonly nativeEvidence?: Observed } & (
  | {
      readonly bridgeReply: "touched";
      readonly touched: Touched;
    }
  | { readonly bridgeReply: "missing-touched" | "invalid-touched" }
  | { readonly bridgeReply: "unsettled"; readonly touched?: Touched }
);
export type NativeTerminal = BridgeNativeTerminal | { readonly sdkEnvelope: SdkEnvelopeEvidence };
type Owner = {
  refusal(): DispatchRefusal | null | Promise<DispatchRefusal | null>;
  validate(): Promise<DispatchRefusal | null>;
  dispatched(transport: "bridge" | "sdk"): Promise<boolean | void>;
  terminal?(receipt: NativeTerminal): Promise<void>;
  uncertain?(reason: "lost-response" | "process-exit"): Promise<void>;
};
const owners = new Map<string, Owner>();
export function bindActionDispatch(id: string, owner: Owner) {
  if (owners.has(id)) throw Error("A native request already has a journal owner");
  owners.set(id, owner);
  return () => {
    if (owners.get(id) === owner) owners.delete(id);
  };
}
export const dispatchRefusal = (id: string) => Promise.resolve(owners.get(id)?.refusal() ?? null);
export const validateDispatch = (id: string) => owners.get(id)?.validate() ?? Promise.resolve(null);
export const markDispatched = (id: string, transport: "bridge" | "sdk") =>
  owners.get(id)?.dispatched(transport) ?? Promise.resolve();
export const recordDecodedTerminal = (id: string, receipt: NativeTerminal) =>
  owners.get(id)?.terminal?.(receipt) ?? Promise.resolve();
export const recordNativeUncertainty = (id: string, reason: "lost-response" | "process-exit") =>
  owners.get(id)?.uncertain?.(reason) ?? Promise.resolve();

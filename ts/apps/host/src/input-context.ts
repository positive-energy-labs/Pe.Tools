import type { InputKind, SourceProvenance } from "@pe/host-contracts/agent";
import type { HostInputLane } from "@pe/host-internal/input-recording";
import { InvalidRead } from "@pe/host-internal/read-errors";
import { Context, Layer } from "effect";

/** One thing a request is about to use; retained for Wave 3/4 callers until `HostInputContext` is removed. */
export type InputUse =
  | { readonly kind: "input"; readonly input: InputKind }
  | { readonly kind: "native"; readonly key: string }
  | { readonly kind: "command"; readonly key: string }
  | {
      readonly kind: "work";
      readonly verb: "edit" | "undo" | "redo" | "publish" | "retire";
    }
  | { readonly kind: "recording"; readonly verb: "bind-point" | "write-metadata" | "append" };

const check = (lane: HostInputLane): InvalidRead | null => {
  if (lane.kind === "live") return null;
  return new InvalidRead({
    message:
      lane.kind === "fixture"
        ? `Host fixture '${lane.name}' has no input source`
        : "ADR 0031 recording lane is retired",
    status: 409,
    problem: lane.kind === "fixture" ? "recording.fixture" : "recording.retired",
  });
};

const provenance = (lane: HostInputLane): SourceProvenance =>
  lane.kind === "fixture"
    ? { kind: "fixture", name: lane.name }
    : { kind: "live", capturing: false };

export class HostInputContext extends Context.Service<
  HostInputContext,
  {
    readonly lane: HostInputLane;
    readonly source: SourceProvenance;
    readonly check: (use: InputUse) => InvalidRead | null;
  }
>()("pe/HostInputContext") {
  static layer(lane: HostInputLane) {
    return Layer.succeed(HostInputContext, {
      lane,
      get source() {
        return provenance(lane);
      },
      check: () => check(lane),
    });
  }
}

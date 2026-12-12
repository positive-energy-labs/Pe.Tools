import type { HostInputLane, TakingObserver } from "@pe/host-internal/input-recording";
import { HostNativeRead } from "@pe/host-internal/native-read";
import { InvalidRead } from "@pe/host-internal/read-errors";
import { Effect, Layer } from "effect";
import { readSchemaVersion } from "./request-services.ts";

// Kept referenced until Wave 3/4 retires `recorded-native-read.ts` + `request-services.ts:readSchemaVersion`.
void readSchemaVersion;

/**
 * Retired ADR 0031 native-read capture/replay wrapper. Passes straight through to `live` on the
 * live lane and refuses on fixture/recording lanes until `builtin-inputs.ts` is deleted.
 */
export const hostNativeReadFor = <R>(
  lane: HostInputLane,
  live: Layer.Layer<HostNativeRead, never, R>,
  _observed?: TakingObserver,
): Layer.Layer<HostNativeRead, never, R> => {
  if (lane.kind === "live") return live;
  const refusal = Effect.fail(
    new InvalidRead({
      message:
        lane.kind === "fixture"
          ? `Host fixture '${lane.name}' has no native input source`
          : "ADR 0031 native replay is retired; use CheckpointHistory (?at=)",
      status: 409,
      problem: lane.kind === "fixture" ? "recording.fixture" : "recording.retired",
    }),
  );
  return Layer.succeed(HostNativeRead, { resolve: () => refusal, read: () => refusal });
};

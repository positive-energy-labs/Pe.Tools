import { RevitFleet } from "@pe/host-core";
import { HostNativeRead } from "@pe/host-internal/native-read";
import { Context, Effect, Layer, Option } from "effect";
import { HttpRouter } from "effect/http";
import { PictureCaptureStore } from "./captures-route.ts";
import { HostInputContext } from "./input-context.ts";
import { nativeOutputLayer } from "./native-output.ts";
import { HostNativeReadLive } from "./native-read.ts";
import { NativeReads } from "./native-reads.ts";
import { ReadFreshness } from "./request-services.ts";

/** Build once outside sibling routes, then expose that exact context to each request. */
export const guardedNativeRead = () =>
  Layer.effect(
    HostNativeRead,
    Effect.gen(function* () {
      const reads = yield* HostNativeRead;
      const inputs = yield* HostInputContext;
      return {
        read: (request: Parameters<typeof reads.read>[0]) => {
          const refusal = inputs.check({ kind: "native", key: request.key });
          return refusal ? Effect.fail(refusal) : reads.read(request);
        },
        resolve: (request: Parameters<typeof reads.resolve>[0]) => {
          const refusal = inputs.check({ kind: "native", key: request.key });
          return refusal ? Effect.fail(refusal) : reads.resolve(request);
        },
      };
    }),
  );

/** Wire live `HostNativeRead` + `NativeReads` + `ReadFreshness` over `@pe/host-core` `RevitFleet`. */
export const nativeReadRoot =
  (inputs?: HostInputContext["Service"]) =>
  <A, E, R>(routes: Layer.Layer<A, E, R>) =>
    Layer.unwrap(
      Effect.gen(function* () {
        const fleet = yield* RevitFleet;
        const source =
          inputs ??
          (yield* HostInputContext.pipe(Effect.provide(HostInputContext.layer({ kind: "live" }))));
        if (source.lane.kind !== "live")
          return yield* Effect.die(Error("Live native root requires a live input graph"));
        const fleetLayer = Layer.succeed(RevitFleet, fleet);
        const base = yield* Layer.build(
          Layer.mergeAll(ReadFreshness.layer, NativeReads.layer.pipe(Layer.provide(fleetLayer))),
        );
        const backend = HostNativeReadLive.pipe(
          Layer.provide(Layer.succeedContext(base)),
          Layer.provide(fleetLayer),
        );
        const supplied = yield* Effect.serviceOption(PictureCaptureStore);
        const pictures = Option.isSome(supplied)
          ? supplied.value
          : yield* PictureCaptureStore.pipe(Effect.provide(PictureCaptureStore.layer()));
        const reads = yield* Layer.build(
          guardedNativeRead().pipe(
            Layer.provide(nativeOutputLayer(pictures).pipe(Layer.provide(backend))),
            Layer.provideMerge(Layer.succeed(HostInputContext, source)),
          ),
        );
        const provided = Layer.succeedContext(Context.merge(base, reads));
        return routes.pipe(HttpRouter.provideRequest(provided), Layer.provide(provided));
      }),
    );

/** Live native-read layer recipe backed by `@pe/host-core` `RevitFleet`. */
export const liveNativeRecipe = HostNativeReadLive.pipe(
  Layer.provide(Layer.mergeAll(ReadFreshness.layer, NativeReads.layer)),
);

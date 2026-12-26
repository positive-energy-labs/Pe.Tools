import { PARAMETER_VALUES_ROUTE, parameterValuesDocSchema } from "@pe/host-contracts/agent";
import { Context, Effect, Layer } from "effect";
import { hostCoreLayer } from "../src/index.ts";
import { schemaProblems, workRoutesLayer } from "../src/journal/index.ts";
import { WorkRoutes } from "../src/services.ts";

const declareOpenRoutes = (ctx: Context.Context<WorkRoutes>) =>
  Effect.sync(() => {
    const routes = Context.get(ctx, WorkRoutes);
    routes.register(PARAMETER_VALUES_ROUTE, {
      problems: (doc) => schemaProblems(parameterValuesDocSchema, doc),
    });
    for (const route of [
      "duct-systems",
      "ducts",
      "families",
      "fans",
      "pods",
      "rooms",
      "scripts",
      "settings",
    ])
      routes.register(route, { problems: () => [] });
  });

export const openWorkRoutesLayer = workRoutesLayer.pipe(Layer.tap(declareOpenRoutes));
export const openCoreLayer = (options?: Parameters<typeof hostCoreLayer>[0]) =>
  hostCoreLayer(options).pipe(Layer.tap(declareOpenRoutes));

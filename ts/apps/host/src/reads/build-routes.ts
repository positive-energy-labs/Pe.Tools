import { documentKeySchema, type Caller } from "@pe/host-contracts/agent";
import { BuildReceipts, RequestIdentity } from "@pe/host-core";
import { Effect, Option } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { requireHostMount } from "../command-registry.ts";
import { InvalidRead } from "../http-problems.ts";

/** History-local, durable reads. An opening or connected Revit session is never required. */
export const buildRoutes = (localHistory: (caller: Caller) => Effect.Effect<void, InvalidRead>) =>
  HttpRouter.use((router) =>
    Effect.gen(function* () {
      const receipts = yield* BuildReceipts;
      const local = Effect.flatMap(RequestIdentity, (identity) => localHistory(identity.caller));
      const list = requireHostMount("GET", "/pe/builds", "Reading");
      yield* router.add(list.method, list.path, (request) =>
        Effect.gen(function* () {
          yield* local;
          const query = new URL(request.originalUrl, "http://host").searchParams;
          const document = documentKeySchema.safeParse(query.get("document"));
          if (!document.success)
            return yield* new InvalidRead({
              status: 400,
              problem: "build.document",
              message: "Choose a document to list builds.",
            });
          return HttpServerResponse.jsonUnsafe(yield* receipts.list(document.data));
        }),
      );
      const get = requireHostMount("GET", "/pe/builds/:id", "Reading");
      yield* router.add(
        get.method,
        get.path,
        Effect.gen(function* () {
          yield* local;
          const { id } = yield* HttpRouter.params;
          const row = yield* receipts.get(id ?? "");
          if (Option.isNone(row))
            return yield* new InvalidRead({
              status: 404,
              problem: "build.unknown",
              message: "Unknown build receipt.",
            });
          return HttpServerResponse.jsonUnsafe(row.value);
        }),
      );
    }),
  );

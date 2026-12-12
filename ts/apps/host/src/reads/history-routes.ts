import { documentKeySchema, historyPoseKind, historyRecordSchema } from "@pe/host-contracts/agent";
import { HISTORY_READ_ONLY_HEADER } from "@pe/host-core/history";
import { InvalidRead } from "@pe/host-internal/read-errors";
import { RequestIdentity } from "@pe/host-internal/request-identity";
import { Effect, Layer } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { z } from "zod";
import { requireHostMount } from "../command-registry.ts";
import { httpProblems, isDoorFailure } from "../http-problems.ts";
import { localHistory, type History } from "./history.ts";

const run = <A>(work: () => Promise<A>) =>
  Effect.tryPromise({
    try: work,
    catch: (error) =>
      isDoorFailure(error)
        ? error
        : new InvalidRead({ message: String(error), status: 409, problem: "history.unavailable" }),
  });

const local = Effect.flatMap(RequestIdentity, (identity) =>
  run(async () => localHistory(identity.caller)),
);

/** Local History has the same request admission as the surrounding Pe doors. No write can name Value bindings. */
export const historyRoutes = (history?: History) =>
  HttpRouter.use((router) =>
    Effect.gen(function* () {
      const owner = () => {
        if (!history)
          throw new InvalidRead({
            message: "History storage is unavailable",
            status: 409,
            problem: "history.unavailable",
          });
        return history;
      };
      const reading = requireHostMount("GET", "/pe/history", "Reading");
      yield* router.add(reading.method, reading.path, (request) =>
        Effect.andThen(
          local,
          run(async () => {
            const query = new URL(request.originalUrl, "http://host").searchParams;
            const id = query.get("at");
            if (id) {
              const point = await owner().get(z.uuid().parse(id));
              return { point, work: await owner().work(id) };
            }
            const document = documentKeySchema.parse(query.get("document"));
            if (!history) return { points: [], unavailable: [], problem: null, capturing: false };
            return history.list(document);
          }),
        ).pipe(Effect.map(HttpServerResponse.jsonUnsafe)),
      );
      const act = requireHostMount("POST", "/pe/history", "Act");
      yield* router.add(act.method, act.path, (request) =>
        Effect.gen(function* () {
          yield* local;
          if (request.headers[HISTORY_READ_ONLY_HEADER])
            return yield* new InvalidRead({
              message: "needs live Revit",
              status: 409,
              problem: "history.read-only",
            });
          const body = yield* request.json;
          return yield* run(async () => {
            const input = historyRecordSchema.parse(body);
            if (!history)
              throw new InvalidRead({
                message: "History capture is off",
                status: 409,
                problem: "history.unavailable",
              });
            if (input.kind === historyPoseKind) {
              await history.pose(input.document, input.pose);
              return { ok: true };
            }
            return history.capture(input.document);
          }).pipe(Effect.map(HttpServerResponse.jsonUnsafe));
        }),
      );
    }),
  ).pipe(Layer.provide(httpProblems));

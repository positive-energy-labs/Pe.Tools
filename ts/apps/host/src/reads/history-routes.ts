import {
  canonicalRouteInput,
  historyBindingSchema,
  historyPointSchema,
  historyPoseSchema,
  recordedWorkSchema,
  workHandle,
  type Caller,
  type DocumentKey,
  type HistoryPoint,
  type StatelessRead,
} from "@pe/host-contracts/agent";
import { documentKeySchema } from "@pe/host-contracts/agent/subject-ref";
import { z } from "zod";

import {
  CheckpointHistory,
  Refused,
  RequestIdentity,
  sha256Hex,
  type CapturedWork,
  type HistoryPoint as CoreHistoryPoint,
  type PointView,
  type Publication,
} from "@pe/host-core";
import { NO_INPUTS, requireLive } from "@pe/host-core/selection";
import { Effect, Layer, Option } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";

import { requireHostMount } from "../command-registry.ts";
import { alternativeRoutes } from "./alternative-routes.ts";
import { httpProblems, InvalidRead } from "../http-problems.ts";

const historyPoseKind = "page";
const historyRecordSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("captured"), document: documentKeySchema }),
  z.object({
    kind: z.literal(historyPoseKind),
    document: documentKeySchema,
    pose: historyPoseSchema,
  }),
]);

type HistoryPose = z.infer<typeof historyPoseSchema>;
type HistoryBinding = z.infer<typeof historyBindingSchema>;

/** Synthetic publication read key used to persist Page poses inside `CheckpointHistory`. */
const HISTORY_POSE_READ = "__history.pose";

const historyUnavailable = (message: string, status = 409, problem = "history.unavailable") =>
  new InvalidRead({ message, status, problem });

const mapRefused = (error: Refused) =>
  new InvalidRead({
    message: error.message,
    status: error.status,
    problem: error.problem,
  });

/** Local History requires a local/cli human caller or Pea; remote/shared callers are refused. */
export function localHistory(caller: Caller): Effect.Effect<void, InvalidRead> {
  if (caller.kind === "pea" || (caller.kind === "human" && ["local", "cli"].includes(caller.via)))
    return Effect.void;
  return Effect.fail(
    new InvalidRead({
      message: "History is local; sharing a checkpoint needs explicit publication",
      status: 403,
      problem: "history.local-only",
    }),
  );
}

/** Off-path pose persistence inside `CheckpointHistory` so sealed checkpoints retain Page poses. */
export const keepHistoryPose = (
  history: CheckpointHistory["Service"],
  document: DocumentKey,
  pose: HistoryPose,
): Effect.Effect<void> => {
  const answer: StatelessRead = {
    value: pose,
    seq: 0,
    deps: [],
    ranOn: { kind: "live", capturing: true },
    evaluation: sha256Hex(canonicalRouteInput([HISTORY_POSE_READ, pose])),
  };
  return history.keep(
    document,
    { read: HISTORY_POSE_READ, argsKey: pose.instance, answer, inputs: NO_INPUTS },
    [],
  );
};

const wireReason = (reason: CoreHistoryPoint["reason"]): HistoryPoint["reason"] => {
  switch (reason.kind) {
    case "captured":
      return { kind: "captured" };
    case "write":
      return { kind: "afterWrite", receipt: reason.receipt };
    case "restore":
      return { kind: "afterWrite", receipt: reason.from };
  }
};

const fallbackPoseFor = (read: string): HistoryPose => {
  const route = read.split(".")[0] || read;
  return {
    instance: read,
    route,
    page: {},
    href: `/${route}`,
  };
};

/**
 * Honest binding state: `current` only when every Work input the answer consumed is the exact
 * revision and content this point captured. Otherwise the saved answer stands as evaluated, and
 * the point's Work (newer intent) needs a recalculation to agree with it.
 */
const bindingState = (
  pub: Publication,
  captured: ReadonlyArray<CapturedWork>,
): Pick<HistoryBinding, "state" | "reason"> => {
  const stale = pub.inputs.work.flatMap((input) => {
    const held = captured.find(
      (w) => canonicalRouteInput(w.key) === canonicalRouteInput(input.key),
    );
    if (held && held.revision === input.revision && held.sha256 === input.sha256) return [];
    return [
      held
        ? `${input.key.route} revision ${input.revision} (point holds ${held.revision})`
        : `${input.key.route} revision ${input.revision} (not captured)`,
    ];
  });
  return stale.length === 0
    ? { state: "current" }
    : { state: "refresh-needed", reason: `Answered from ${stale.join(", ")}` };
};

/** Project a `@pe/host-core` `CheckpointHistory.at()` view into the wire `HistoryPoint` schema. */
function projectHistoryPoint(snapshot: PointView): HistoryPoint {
  const { point, publications, work } = snapshot;
  const poseMap = new Map<string, HistoryPose>();
  const dataPubs: Publication[] = [];

  for (const pub of publications) {
    if (pub.read === HISTORY_POSE_READ) {
      const parsed = historyPoseSchema.safeParse(pub.answer.value);
      if (parsed.success) poseMap.set(parsed.data.instance, parsed.data);
    } else {
      dataPubs.push(pub);
    }
  }

  const routePose = (read: string): HistoryPose => {
    const route = read.split(".")[0] || read;
    for (const pose of poseMap.values()) {
      if (pose.route === route || pose.instance === read) return pose;
    }
    const synthetic = fallbackPoseFor(read);
    poseMap.set(synthetic.instance, synthetic);
    return synthetic;
  };

  const bindings: HistoryBinding[] = dataPubs.slice(0, 128).map((pub) => {
    const pose = routePose(pub.read);
    const key = sha256Hex(canonicalRouteInput([[pub.read, pub.argsKey]]));
    return {
      instance: pose.instance,
      read: pub.read,
      key,
      evaluation: pub.answer.evaluation,
      inputs: pub.argsKey,
      taking: point.id,
      ...bindingState(pub, work),
    };
  });

  return historyPointSchema.parse({
    id: point.id,
    document: point.document,
    at: point.atMs,
    takingRange: { start: 0, end: point.seq },
    reason: wireReason(point.reason),
    history: {
      address: point.document,
      poses: [...poseMap.values()],
      publications: bindings,
    },
  });
}

/** Project stored checkpoint Work entries into the wire `recordedWorkSchema` array for Restore. */
const projectHistoryWork = (
  work: ReadonlyArray<CapturedWork>,
): Array<z.infer<typeof recordedWorkSchema>> =>
  work.map(({ key, revision, doc }) =>
    recordedWorkSchema.parse({ handle: workHandle(key, revision), revision, doc }),
  );

const requireLocalAccess = Effect.flatMap(RequestIdentity, (identity) =>
  localHistory(identity.caller).pipe(Effect.as(identity)),
);

const decodeOrBadRequest = <T>(
  schema: z.ZodType<T>,
  raw: unknown,
): Effect.Effect<T, InvalidRead> => {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    return Effect.fail(
      new InvalidRead({
        message: z.prettifyError(parsed.error),
        status: 400,
        problem: "read.input",
      }),
    );
  }
  return Effect.succeed(parsed.data);
};

/**
 * Live `/pe/history` routes wired directly onto `@pe/host-core` `CheckpointHistory`.
 * Supports listing document checkpoints, opening `?at=` read-only snapshots (with Work for Restore),
 * recording Page poses, and sealing captured checkpoints.
 */
export const historyRoutes = (history?: CheckpointHistory["Service"]) =>
  HttpRouter.use((router) =>
    Effect.gen(function* () {
      const requireHistory = (): Effect.Effect<CheckpointHistory["Service"], InvalidRead> =>
        history
          ? Effect.succeed(history)
          : Effect.fail(historyUnavailable("History storage is unavailable"));

      const reading = requireHostMount("GET", "/pe/history", "Reading");
      yield* router.add(reading.method, reading.path, (request) =>
        Effect.gen(function* () {
          yield* requireLocalAccess;
          const query = new URL(request.originalUrl, "http://host").searchParams;
          const atParam = query.get("at");
          if (atParam) {
            const pointId = yield* decodeOrBadRequest(z.uuid(), atParam);
            const store = yield* requireHistory();
            const found = yield* store.at(pointId);
            if (Option.isNone(found)) {
              return yield* historyUnavailable("Checkpoint not found");
            }
            return HttpServerResponse.jsonUnsafe({
              point: projectHistoryPoint(found.value),
              work: projectHistoryWork(found.value.work),
              gaps: found.value.gaps,
            });
          }

          const document = yield* decodeOrBadRequest(documentKeySchema, query.get("document"));
          if (!history) {
            return HttpServerResponse.jsonUnsafe({
              points: [],
              unavailable: [],
              problem: null,
              capturing: false,
            });
          }

          const rawPoints = yield* history.list(document);
          const points: HistoryPoint[] = [];
          const unavailable: Array<{ point: string; instance: string; reason: string }> = [];
          for (const entry of rawPoints) {
            const snapshot = yield* history.at(entry.id);
            if (Option.isSome(snapshot)) {
              points.push(projectHistoryPoint(snapshot.value));
              for (const gap of snapshot.value.gaps)
                unavailable.push({
                  point: entry.id,
                  instance: gap.subject,
                  reason: `Retained ${gap.role} is ${gap.reason}`,
                });
            } else {
              unavailable.push({
                point: entry.id,
                instance: "*",
                reason: "Checkpoint snapshot data is unavailable",
              });
            }
          }
          return HttpServerResponse.jsonUnsafe({
            points,
            unavailable,
            // A refused seal (byte cap, fenced store) stays visible until the next point seals.
            problem: Option.getOrNull(yield* history.stopped(document)),
            capturing: true,
          });
        }),
      );

      const act = requireHostMount("POST", "/pe/history", "Act");
      yield* router.add(act.method, act.path, (request) =>
        Effect.gen(function* () {
          const identity = yield* requireLocalAccess;
          if (identity.readOnly) {
            return yield* new InvalidRead({
              message: "Session is read-only; cannot record History checkpoints",
              status: 403,
              problem: "history.read-only",
            });
          }
          yield* requireLive(request.headers).pipe(Effect.mapError(mapRefused));

          const body = yield* request.json.pipe(
            Effect.mapError(
              () =>
                new InvalidRead({
                  message: "Invalid JSON body",
                  status: 400,
                  problem: "read.input",
                }),
            ),
          );
          const input = yield* decodeOrBadRequest(historyRecordSchema, body);
          const store = yield* requireHistory();

          if (input.kind === historyPoseKind) {
            yield* keepHistoryPose(store, input.document, input.pose);
            return HttpServerResponse.jsonUnsafe({ ok: true });
          }

          const recorded = yield* store
            .record(input.document, { kind: "captured" })
            .pipe(Effect.mapError(mapRefused));
          const snapshot = yield* store.at(recorded.id);
          if (Option.isNone(snapshot)) {
            return yield* historyUnavailable("Recorded checkpoint could not be read back", 503);
          }
          return HttpServerResponse.jsonUnsafe(projectHistoryPoint(snapshot.value));
        }),
      );
    }),
  ).pipe(Layer.merge(alternativeRoutes(localHistory)), Layer.provide(httpProblems));

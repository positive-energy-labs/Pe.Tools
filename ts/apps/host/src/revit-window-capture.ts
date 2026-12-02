import {
  revitWindowCapturePath,
  revitWindowCaptureRequestSchema,
  revitWindowFrameSchema,
  type RevitWindowCaptureRequest,
} from "@pe/agent-contracts";
import { decodePeRevitPayload, type PeRevitEnvelope } from "@pe/host-contracts/pe-revit-cli";
import { sessionListArgv, type ControlledActive } from "@pe/host-contracts/pe-revit-contract";
import { hostServiceName, runtimeOwnerRejection } from "@pe/host-contracts/service-identity";
import { RequestIdentity } from "@pe/host-internal/request-identity";
import { Context, Effect, Layer, Schema } from "effect";
import { HttpRouter, HttpServerResponse as Response } from "effect/http";
import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { PictureCaptureStore, PictureStoreFull } from "./captures-route.ts";
import { requireHostMount } from "./command-registry.ts";
import { hostOwnership } from "./host-ownership.ts";
import { parsePeRevitEnvelope, peRevitLauncher } from "./pe-revit-launch.ts";
import { runPeRevitCli } from "./session-route.ts";

const sdkFrameSchema = revitWindowFrameSchema.extend({
  state: z.literal("ok"),
  filePath: z.string().refine(isAbsolute),
});
const sdkDiagnostic = Schema.Struct({
  code: Schema.String,
  detail: Schema.String,
  fix: Schema.NullOr(Schema.String),
});

class WindowCaptureProblem extends Schema.TaggedError<WindowCaptureProblem>()(
  "WindowCaptureProblem",
  {
    status: Schema.Number,
    problem: Schema.String,
    message: Schema.String,
    diagnostics: Schema.optionalKey(Schema.Array(sdkDiagnostic)),
  },
) {}

type WindowSdk = {
  list: (id: string) => Effect.Effect<readonly Pick<ControlledActive, "id" | "process">[], unknown>;
  see:
    | ((request: {
        id: string;
        hwnd?: number;
      }) => Effect.Effect<
        Pick<PeRevitEnvelope, "exitCode" | "diagnostics" | "resolved" | "result">,
        unknown
      >)
    | null;
};

const listSessions = Effect.fn("RevitWindowSdk.list")(function* (id: string) {
  const argv = sessionListArgv({ id });
  const raw = yield* runPeRevitCli(argv).pipe(Effect.timeout("30 seconds"));
  return yield* Effect.try(() => {
    const answer = parsePeRevitEnvelope(raw, argv, peRevitLauncher());
    if (answer.exitCode !== 0) throw Error("The SDK could not list Revit sessions.");
    const result = decodePeRevitPayload("SessionListResult", answer.result);
    if (result.state !== "ok") throw Error("The SDK could not list Revit sessions.");
    return result.sessions.filter((row) => row.case === "controlled-active");
  });
});

export const RevitWindowSdk = Context.Reference<WindowSdk>("pe/RevitWindowSdk", {
  // SDK adoption: set see to the generated sessionSeeArgv runner and decode its result
  // into the frame fields below. This pin has no session see builder.
  defaultValue: () => ({ list: listSessions, see: null }),
});

const stale = () =>
  new WindowCaptureProblem({
    status: 409,
    problem: "capture.stale",
    message: "The Revit window no longer matches the previous observation.",
  });

const sdkUnavailable = () =>
  new WindowCaptureProblem({
    status: 503,
    problem: "capture.sdk-unavailable",
    message: "The SDK did not answer the Revit window capture request.",
  });

const pngUnavailable = () =>
  new WindowCaptureProblem({
    status: 502,
    problem: "capture.png-unavailable",
    message: "The SDK did not deliver a readable PNG matching its capture dimensions.",
  });

// PNG signature, then IHDR length, name and dimensions. The exact bytes become the kept blob.
const pngHeader = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

const captureWindow = Effect.fn("RevitWindowCapture.take")(function* (
  request: RevitWindowCaptureRequest,
  origin: "agent" | "human",
) {
  const { see, list } = yield* RevitWindowSdk;
  if (!see)
    return yield* new WindowCaptureProblem({
      status: 503,
      problem: "capture.sdk-contract-unavailable",
      message: "This host's generated Revit SDK client does not include session see.",
    });
  const { session, previous } = request;
  if (previous && previous.sdkSession.session !== session) return yield* stale();

  const rows = (yield* list(session).pipe(Effect.mapError(sdkUnavailable))).filter(
    (row) => row.id === session,
  );
  if (rows.length > 1)
    return yield* new WindowCaptureProblem({
      status: 409,
      problem: "capture.ambiguous",
      message: "More than one active SDK session matches this ID.",
    });
  const process = rows[0]?.process;
  if (!process) {
    if (previous) return yield* stale();
    return yield* new WindowCaptureProblem({
      status: 409,
      problem: "capture.session-unavailable",
      message: "No active SDK session matches this ID.",
    });
  }
  const startedAt = Date.parse(process.processStartUtc);
  if (
    !Number.isSafeInteger(process.pid) ||
    process.pid <= 0 ||
    !Number.isFinite(startedAt) ||
    startedAt <= 0
  )
    return yield* sdkUnavailable();
  const observedProcess = previous?.sdkSession.processIncarnation;
  if (
    observedProcess &&
    (observedProcess.pid !== process.pid || observedProcess.startedAt !== startedAt)
  )
    return yield* stale();

  const answer = yield* see({
    id: session,
    ...(previous ? { hwnd: previous.hwnd } : {}),
  }).pipe(Effect.mapError(sdkUnavailable));
  if (answer.exitCode !== 0)
    return yield* new WindowCaptureProblem({
      status: 409,
      problem: answer.diagnostics[0]?.code ?? "capture.sdk-refused",
      message: answer.diagnostics[0]?.detail ?? "The SDK refused this Revit window capture.",
      diagnostics: answer.diagnostics,
    });

  const frame = sdkFrameSchema.safeParse(answer.result).data;
  if (!frame) return yield* pngUnavailable();
  const resolved = answer.resolved;
  if (
    !resolved ||
    resolved.id !== session ||
    resolved.pid !== process.pid ||
    Date.parse(resolved.processStartUtc ?? "") !== startedAt
  )
    return yield* stale();
  const lane =
    resolved.payload === "checkout" ? "dev" : resolved.payload === "installed" ? "installed" : null;
  if (
    runtimeOwnerRejection(hostOwnership, {
      lane,
      sourceRoot: resolved.sourceRoot,
      installedRoot: resolved.installedRoot,
      serviceName:
        lane && (lane === "installed" || resolved.sourceRoot)
          ? hostServiceName(lane, resolved.sourceRoot)
          : null,
    })
  )
    return yield* new WindowCaptureProblem({
      status: 409,
      problem: "capture.session-owner-mismatch",
      message: "This Revit session belongs to a different Pe.Tools runtime.",
    });
  if (
    previous &&
    (previous.hwnd !== frame.hwnd || previous.pid !== frame.pid || previous.dpi !== frame.dpi)
  )
    return yield* stale();

  const bytes = yield* Effect.tryPromise({
    try: (signal) => readFile(frame.filePath, { signal }),
    catch: pngUnavailable,
  });
  if (
    bytes.length < 24 ||
    !bytes.subarray(0, 16).equals(pngHeader) ||
    bytes.readUInt32BE(16) !== frame.width ||
    bytes.readUInt32BE(20) !== frame.height
  )
    return yield* pngUnavailable();

  const captures = yield* PictureCaptureStore;
  return yield* Effect.tryPromise({
    try: () =>
      captures.keep(bytes, {
        origin,
        document: {},
        view: {},
        focus: null,
        registration: null,
        marks: [],
        window: {
          ...revitWindowFrameSchema.parse(frame),
          sdkSession: { session, processIncarnation: { pid: process.pid, startedAt } },
        },
      }),
    catch: (error) =>
      new WindowCaptureProblem({
        status: error instanceof PictureStoreFull ? 409 : 500,
        problem: error instanceof PictureStoreFull ? "capture.store-full" : "capture.keep-failed",
        message:
          error instanceof PictureStoreFull
            ? error.message
            : "The host could not keep the capture.",
      }),
  });
});

export const revitWindowCaptureRoute = Layer.unwrap(
  Effect.sync(() =>
    HttpRouter.add(...requireHostMount("POST", revitWindowCapturePath, "Reading").address, (req) =>
      Effect.gen(function* () {
        const { caller } = yield* RequestIdentity;
        if (caller.kind !== "human" && caller.kind !== "pea" && caller.kind !== "external-mcp")
          return yield* new WindowCaptureProblem({
            status: 403,
            problem: "capture.caller-refused",
            message: "Revit window capture requires an authenticated human or agent.",
          });
        const body = yield* req.json.pipe(Effect.orElseSucceed(() => null));
        const input = revitWindowCaptureRequestSchema.safeParse(body);
        if (!input.success)
          return yield* new WindowCaptureProblem({
            status: 400,
            problem: "capture.bad-request",
            message: "Pass an exact SDK session ID and, optionally, a previous window observation.",
          });
        const capture = yield* captureWindow(
          input.data,
          caller.kind === "human" ? "human" : "agent",
        );
        return Response.jsonUnsafe({ capture }, { headers: { "cache-control": "no-store" } });
      }).pipe(
        Effect.catchTag("WindowCaptureProblem", ({ status, problem, message, diagnostics }) =>
          Effect.succeed(Response.jsonUnsafe({ problem, message, diagnostics }, { status })),
        ),
      ),
    ),
  ),
);

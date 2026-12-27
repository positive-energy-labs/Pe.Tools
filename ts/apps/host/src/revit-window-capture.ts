import {
  mapSdkCustody,
  revitWindowCapturePath,
  revitWindowCaptureRequestSchema,
  type RevitWindowCaptureRequest,
} from "@pe/host-contracts/agent";
import { RequestIdentity, RevitFleet, RunRegistry } from "@pe/host-core";
import { Effect, Layer, Option, Schema } from "effect";
import { HttpRouter, HttpServerResponse as Response } from "effect/http";
import { readFile } from "node:fs/promises";
import { PictureCaptureStore } from "./captures-route.ts";
import { requireHostMount } from "./command-registry.ts";
import {
  DesktopHostConfig,
  resolveDesktopHostConfig,
  type DesktopHostConfigValue,
} from "./desktop-config.ts";
import {
  RevitOperatorClient,
  sessionOwnedByConfig,
  ticksToUnixMs,
} from "./local/revit-transport.ts";

class WindowCaptureProblem extends Schema.TaggedError<WindowCaptureProblem>()(
  "WindowCaptureProblem",
  {
    status: Schema.Number,
    problem: Schema.String,
    message: Schema.String,
  },
) {}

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

const pngHeader = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

const captureWindow = Effect.fn("RevitWindowCapture.take")(function* (
  config: DesktopHostConfigValue,
  request: RevitWindowCaptureRequest,
  origin: "agent" | "human",
  fleet?: RevitFleet["Service"],
) {
  const operator = yield* RevitOperatorClient;
  const { previous } = request;
  let session = request.session;
  if (fleet) {
    const { sessions } = yield* fleet.roster;
    const match = sessions.filter((item) => item.sessionId === session && item.sdkSessionId);
    if (match.length === 1 && match[0]?.sdkSessionId) session = match[0].sdkSessionId;
  }
  if (previous && previous.sdkSession.session !== session) return yield* stale();

  const all = yield* Effect.tryPromise({
    try: (signal) => operator.listSessions(undefined, signal),
    catch: sdkUnavailable,
  });
  const rows = all.filter(
    (row) => row.launchId === session && row.state !== "stopped" && row.state !== "failed",
  );
  if (rows.length > 1)
    return yield* new WindowCaptureProblem({
      status: 409,
      problem: "capture.ambiguous",
      message: "More than one active SDK session matches this ID.",
    });
  const row = rows[0];
  if (!row || !row.process) {
    if (previous) return yield* stale();
    return yield* new WindowCaptureProblem({
      status: 409,
      problem: "capture.session-unavailable",
      message: "No active SDK session matches this ID.",
    });
  }
  if (mapSdkCustody(row.custody) !== "controlled") {
    return yield* new WindowCaptureProblem({
      status: 403,
      problem: "capture.custody-refused",
      message:
        "Window capture requires a controlled session; user-owned sessions are observed only.",
    });
  }
  if (!sessionOwnedByConfig(row, config)) {
    return yield* new WindowCaptureProblem({
      status: 409,
      problem: "capture.session-owner-mismatch",
      message: "This Revit session belongs to a different Pe.Tools runtime.",
    });
  }

  const pid = row.process.pid;
  const startedAt = ticksToUnixMs(row.process.startTimeUtcTicks);
  if (!Number.isSafeInteger(pid) || pid <= 0 || startedAt <= 0) return yield* sdkUnavailable();
  const observedProcess = previous?.sdkSession.processIncarnation;
  if (observedProcess && (observedProcess.pid !== pid || observedProcess.startedAt !== startedAt))
    return yield* stale();

  const shot = yield* Effect.tryPromise({
    try: (signal) =>
      operator.seatCapture(
        {
          pid,
          ...(previous ? { hwndHex: `0x${previous.hwnd.toString(16)}` } : {}),
          preferWgc: true,
        },
        signal,
      ),
    catch: sdkUnavailable,
  });
  if (!shot.ok)
    return yield* new WindowCaptureProblem({
      status: 409,
      problem: shot.unavailableReason ?? "capture.sdk-refused",
      message: shot.error ?? "The SDK refused this Revit window capture.",
    });

  const hwnd = Number.parseInt(shot.hwndHex, 16);
  if (!Number.isSafeInteger(hwnd) || shot.pid !== pid) return yield* stale();
  if (
    previous &&
    (previous.hwnd !== hwnd || previous.pid !== shot.pid || previous.dpi !== shot.dpi)
  )
    return yield* stale();

  const bytes = shot.pngBase64
    ? Buffer.from(shot.pngBase64, "base64")
    : shot.outputPath
      ? yield* Effect.tryPromise({
          try: (signal) => readFile(shot.outputPath!, { signal }),
          catch: pngUnavailable,
        })
      : yield* pngUnavailable();
  if (
    bytes.length < 24 ||
    !bytes.subarray(0, 16).equals(pngHeader) ||
    bytes.readUInt32BE(16) !== shot.width ||
    bytes.readUInt32BE(20) !== shot.height
  )
    return yield* pngUnavailable();

  const captures = yield* PictureCaptureStore;
  return yield* Effect.tryPromise({
    try: (signal) =>
      captures.keep(
        bytes,
        {
          origin,
          document: {},
          view: {},
          focus: null,
          registration: null,
          marks: [],
          window: {
            observationId: `${session}:${Date.now()}`,
            evidenceKind: "untouched",
            capturedAt: new Date().toISOString(),
            hwnd,
            pid: shot.pid,
            width: shot.width,
            height: shot.height,
            dpi: shot.dpi,
            sdkSession: { session, processIncarnation: { pid, startedAt } },
          },
        },
        signal,
      ),
    catch: (error) =>
      new WindowCaptureProblem({
        status: 500,
        problem: "capture.keep-failed",
        message:
          error instanceof Error && "code" in error && error.code === "ENOSPC"
            ? "The host ran out of disk space while saving the capture."
            : "The host could not keep the capture.",
      }),
  });
});

export const revitWindowCaptureRoute = Layer.unwrap(
  Effect.gen(function* () {
    const config = Option.getOrElse(yield* Effect.serviceOption(DesktopHostConfig), () =>
      resolveDesktopHostConfig(),
    );
    const runs = yield* RunRegistry;
    const fleet = Option.getOrUndefined(yield* Effect.serviceOption(RevitFleet));
    return HttpRouter.add(
      ...requireHostMount("POST", revitWindowCapturePath, "Reading").address,
      (req) =>
        Effect.gen(function* () {
          const { caller, readOnly } = yield* RequestIdentity;
          const localPerson =
            caller.kind === "human" &&
            !readOnly &&
            (caller.via === "local" || caller.via === "cli");
          const localTurn =
            caller.kind === "pea" &&
            !readOnly &&
            (yield* Effect.result(runs.assertRunAdmission(caller)))._tag === "Success";
          if (!localPerson && !localTurn)
            return yield* new WindowCaptureProblem({
              status: 403,
              problem: "capture.caller-refused",
              message:
                "Revit window capture requires a person or an active Pea chat turn at this computer.",
            });
          const body = yield* req.json.pipe(Effect.orElseSucceed(() => null));
          const input = revitWindowCaptureRequestSchema.safeParse(body);
          if (!input.success)
            return yield* new WindowCaptureProblem({
              status: 400,
              problem: "capture.bad-request",
              message:
                "Pass an exact SDK session ID and, optionally, a previous window observation.",
            });
          const capture = yield* captureWindow(
            config,
            input.data,
            caller.kind === "human" ? "human" : "agent",
            fleet,
          );
          return Response.jsonUnsafe({ capture }, { headers: { "cache-control": "no-store" } });
        }).pipe(
          Effect.catchTag("WindowCaptureProblem", ({ status, problem, message }) =>
            Effect.succeed(Response.jsonUnsafe({ problem, message }, { status })),
          ),
        ),
    );
  }),
);

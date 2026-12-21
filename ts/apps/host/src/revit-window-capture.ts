import {
  revitWindowCapturePath,
  revitWindowCaptureRequestSchema,
  revitWindowFrameSchema,
  type RevitWindowCaptureRequest,
} from "@pe/host-contracts/agent";
import {
  decodeEnvelope,
  decodeVerbEnvelope,
  sessionListArgv,
  sessionSeeArgv,
  type ControlledActive,
  type Envelope,
  type SessionSeeResult,
  type VerbResults,
} from "@pe/host-contracts/pe-revit-contract";
import { hostServiceName, runtimeOwnerRejection } from "@pe/host-contracts/node/service-identity";
import { RequestIdentity, RevitFleet, RunRegistry } from "@pe/host-core";
import { Context, Effect, Layer, Option, Schema } from "effect";
import { HttpRouter, HttpServerResponse as Response } from "effect/http";
import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { PictureCaptureStore } from "./captures-route.ts";
import { requireHostMount } from "./command-registry.ts";
import {
  DesktopHostConfig,
  resolveDesktopHostConfig,
  type DesktopHostConfigValue,
} from "./desktop-config.ts";
import { runPeRevitCliWithConfig } from "./local/sdk-cli-step.ts";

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

type WindowRequest = { id: string; expectSession: string; hwnd?: number };
type WindowAnswer = Pick<Envelope<unknown>, "exitCode" | "diagnostics" | "resolved">;
type WindowSdk = {
  list: (
    id: string,
  ) => Effect.Effect<
    readonly Pick<ControlledActive, "id" | "process" | "custody" | "execution" | "receipt">[],
    unknown
  >;
  see: (
    request: WindowRequest,
  ) => Effect.Effect<WindowAnswer & { result: SessionSeeResult | null }, unknown>;
};

const listControlledSessions = Effect.fn("RevitWindowSdk.list")(function* (id: string) {
  const config = Option.getOrElse(yield* Effect.serviceOption(DesktopHostConfig), () =>
    resolveDesktopHostConfig(),
  );
  const argv = sessionListArgv({ id });
  const raw = yield* runPeRevitCliWithConfig(config, argv).pipe(Effect.timeout("30 seconds"));
  return yield* Effect.try(() => {
    const { exitCode, result, diagnostics } = decodeVerbEnvelope("session list", JSON.parse(raw));
    if (
      exitCode !== 0 &&
      diagnostics.some(
        (item) => item.code === "session.no-match" || item.code === "session.no-sessions",
      )
    )
      return [];
    if (
      exitCode !== 0 ||
      !result ||
      !("sessions" in result) ||
      result.state !== "ok" ||
      result.processReadErrors.length ||
      result.unreadableReceipts.length
    )
      throw Error("The SDK could not verify its Revit sessions.");
    return result.sessions.filter((row) => row.case === "controlled-active");
  });
});

const seeWindow = Effect.fn("RevitWindowSdk.see")(function* (request: WindowRequest) {
  const config = Option.getOrElse(yield* Effect.serviceOption(DesktopHostConfig), () =>
    resolveDesktopHostConfig(),
  );
  const argv = sessionSeeArgv(request);
  const raw = yield* runPeRevitCliWithConfig(config, argv).pipe(Effect.timeout("30 seconds"));
  return yield* Effect.try(() => {
    const answer = decodeEnvelope(JSON.parse(raw));
    const result = answer.exitCode === 0 ? decodeVerbEnvelope("session see", answer).result : null;
    return { ...answer, result: isWindowFrame(result) ? result : null };
  });
});

function isWindowFrame(result: VerbResults["session see"] | null): result is SessionSeeResult {
  return result !== null && "observationId" in result;
}

const RevitWindowSdk = Context.Reference<WindowSdk>("pe/RevitWindowSdk", {
  defaultValue: () => ({ list: listControlledSessions, see: seeWindow }),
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

function captureOwner(
  config: Pick<DesktopHostConfigValue, "lane" | "serviceName" | "sourceRoot" | "installedRoot">,
  resolved: WindowAnswer["resolved"],
  session: string,
  pid: number,
  startedAt: number,
) {
  if (
    !resolved ||
    resolved.id !== session ||
    resolved.pid !== pid ||
    Date.parse(resolved.processStartUtc ?? "") !== startedAt
  )
    return stale();
  const lane =
    resolved.payload === "checkout" ? "dev" : resolved.payload === "installed" ? "installed" : null;
  if (
    runtimeOwnerRejection(config, {
      lane,
      sourceRoot: resolved.sourceRoot,
      installedRoot: resolved.installedRoot,
      serviceName:
        lane && (lane === "installed" || resolved.sourceRoot)
          ? hostServiceName(lane, resolved.sourceRoot)
          : null,
    })
  )
    return new WindowCaptureProblem({
      status: 409,
      problem: "capture.session-owner-mismatch",
      message: "This Revit session belongs to a different Pe.Tools runtime.",
    });
}

// PNG signature, then IHDR length, name and dimensions. The exact bytes become the kept blob.
const pngHeader = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

const captureWindow = Effect.fn("RevitWindowCapture.take")(function* (
  config: Pick<DesktopHostConfigValue, "lane" | "serviceName" | "sourceRoot" | "installedRoot">,
  request: RevitWindowCaptureRequest,
  origin: "agent" | "human",
  fleet?: RevitFleet["Service"],
) {
  const { see, list } = yield* RevitWindowSdk;
  const { previous } = request;
  let session = request.session;
  if (fleet) {
    const { sessions } = yield* fleet.roster;
    const bridgeMatch = sessions.filter((item) => item.sessionId === session && item.sdkSessionId);
    if (bridgeMatch.length === 1 && bridgeMatch[0]?.sdkSessionId)
      session = bridgeMatch[0].sdkSessionId;
  }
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
  const row = rows[0];
  if (
    row?.custody !== "controlled" ||
    row.execution?.allowed !== true ||
    row.receipt.payload === "unrecognised" ||
    !row.receipt.receiptPath
  ) {
    if (previous) return yield* stale();
    return yield* new WindowCaptureProblem({
      status: 409,
      problem: "capture.session-unavailable",
      message: "No active SDK session with verified custody matches this ID.",
    });
  }
  const { process } = row;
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
    expectSession: row.receipt.receiptPath,
    ...(previous ? { hwnd: previous.hwnd } : {}),
  }).pipe(Effect.mapError(sdkUnavailable));
  if (answer.exitCode !== 0)
    return yield* new WindowCaptureProblem({
      status: 409,
      problem: answer.diagnostics[0]?.code ?? "capture.sdk-refused",
      message: answer.diagnostics[0]?.detail ?? "The SDK refused this Revit window capture.",
      diagnostics: answer.diagnostics,
    });

  const evidence = answer.result;
  if (
    !evidence ||
    evidence.state !== "ok" ||
    evidence.phase !== "captured" ||
    !isAbsolute(evidence.resultsFile)
  )
    return yield* pngUnavailable();
  const frame = revitWindowFrameSchema.safeParse({
    ...evidence,
    evidenceKind: evidence.kind,
    capturedAt: evidence.capturedAtUtc,
    pid: evidence.processId,
  }).data;
  if (!frame) return yield* pngUnavailable();
  const finalOwner = captureOwner(config, answer.resolved, session, process.pid, startedAt);
  if (finalOwner) return yield* finalOwner;
  if (
    evidence.id !== session ||
    frame.pid !== process.pid ||
    Date.parse(evidence.processStartUtc) !== startedAt ||
    Date.parse(frame.capturedAt) < startedAt
  )
    return yield* stale();
  if (
    previous &&
    (previous.hwnd !== frame.hwnd || previous.pid !== frame.pid || previous.dpi !== frame.dpi)
  )
    return yield* stale();
  const bytes = yield* Effect.tryPromise({
    try: (signal) => readFile(evidence.resultsFile, { signal }),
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
            ...frame,
            sdkSession: { session, processIncarnation: { pid: process.pid, startedAt } },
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
          const identity = yield* RequestIdentity;
          const { caller, readOnly } = identity;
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
          Effect.catchTag("WindowCaptureProblem", ({ status, problem, message, diagnostics }) =>
            Effect.succeed(Response.jsonUnsafe({ problem, message, diagnostics }, { status })),
          ),
        ),
    );
  }),
);

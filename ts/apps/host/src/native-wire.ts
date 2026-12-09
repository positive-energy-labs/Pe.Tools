import { NodeServices } from "@effect/platform-node";
import { BridgeWireRoutes } from "@pe/host-contracts/pe-revit-contract";
import { runHostChild } from "@pe/host-internal/host-child";
import {
  sha256WireBytes,
  sha256WirePair,
  type VerifiedNativeEvidence,
} from "@pe/host-internal/native-evidence";
import { Effect } from "effect";
import type { BridgeNativeTerminalFields } from "./action-dispatch.ts";
import type { parsePeRevitEnvelope as ParsePeRevitEnvelopeFn } from "./pe-revit-launch.ts";
import { homeSdkRequest } from "./revit-home.ts";
import {
  decodeSdkTerminal,
  isUnresolvedSdkFrame,
  matchingSdkFrame,
  SdkBridgeExchange,
  sdkOpFrame,
  type SdkEndpoint,
  type SdkOpFrame,
} from "./sdk-bridge-frame.ts";

interface VerifiedEntry {
  readonly stepId: string;
  readonly transport: "bridge" | "sdk";
  readonly sha256: string;
}

declare const wireCaptureBrand: unique symbol;
/** Opaque handle bound strictly to raw bytes actually received inside `native-wire.ts` I/O functions. */
export interface WireCapture {
  readonly [wireCaptureBrand]: "WireCapture";
}

type ParsedPeRevitEnvelope<T, R = unknown> = ReturnType<typeof ParsePeRevitEnvelopeFn<T, R>>;

type WireCaptureEntry =
  | {
      readonly kind: "bridge";
      readonly raw: Uint8Array;
      readonly frame: SdkOpFrame;
    }
  | {
      readonly kind: "sdk";
      readonly args: readonly string[];
      readonly raw: string;
      readonly envelope: ParsedPeRevitEnvelope<unknown, unknown>;
    };

const verifiedRegistry = new WeakMap<VerifiedNativeEvidence, VerifiedEntry>();
const captureRegistry = new WeakMap<WireCapture, WireCaptureEntry>();

function sealToken(
  stepId: string,
  transport: "bridge" | "sdk",
  sha256: string,
): VerifiedNativeEvidence {
  if (!stepId.length) throw new Error("VerifiedNativeEvidence requires a non-empty stepId");
  const token = Object.freeze({
    stepId,
    transport,
    sha256,
  }) as VerifiedNativeEvidence;
  verifiedRegistry.set(token, { stepId, transport, sha256 });
  return token;
}

function registerCapture(entry: WireCaptureEntry): WireCapture {
  const handle = Object.freeze({}) as WireCapture;
  captureRegistry.set(handle, entry);
  return handle;
}

/** Verify a sealed token against its expected stepId (and optional transport), returning its 64-hex digest or null. */
export function verifiedEvidenceSha(
  stepId: string,
  token: VerifiedNativeEvidence | undefined,
  transport?: "bridge" | "sdk",
): string | null {
  if (!token || typeof token !== "object") return null;
  const entry = verifiedRegistry.get(token);
  if (!entry) return null;
  if (entry.stepId !== stepId) return null;
  if (transport !== undefined && entry.transport !== transport) return null;
  return entry.sha256;
}

const utf8Decoder = new TextDecoder("utf-8");
const parseUtf8Json = (raw: Uint8Array): unknown => JSON.parse(utf8Decoder.decode(raw));

const fetchBridge = (endpoint: SdkEndpoint, path: string, init: RequestInit) =>
  fetch(`http://127.0.0.1:${endpoint.port}${path}`, {
    ...init,
    redirect: "error",
    headers: { ...init.headers, [BridgeWireRoutes.TokenHeader]: endpoint.token },
  });

/** Perform a raw HTTP exchange against a loopback Revit SDK bridge endpoint. */
export const fetchBridgeBytes = Effect.fn("RevitBridge.exchangeBytes")(function* (
  endpoint: SdkEndpoint,
  path: string,
  method = "GET",
  body?: string,
) {
  return yield* Effect.tryPromise({
    try: async (signal): Promise<Uint8Array> => {
      const response = await fetchBridge(endpoint, path, {
        method,
        body,
        headers: body === undefined ? {} : { "Content-Type": "application/json" },
        signal,
      });
      return new Uint8Array(await response.arrayBuffer());
    },
    catch: (cause) => new SdkBridgeExchange({ path, cause }),
  }).pipe(Effect.timeout("7 seconds"));
});

export interface BridgeOpWireReply {
  readonly frame: SdkOpFrame;
  readonly terminal: BridgeNativeTerminalFields | undefined;
  readonly wireEvidence: VerifiedNativeEvidence | undefined;
  readonly capture: WireCapture;
}

/**
 * Perform a Revit bridge HTTP op exchange, decode the frame, and mint `VerifiedNativeEvidence`
 * directly inside the HTTP I/O function from the raw `arrayBuffer()` bytes (preserving BOM).
 */
export const fetchBridgeOp = Effect.fn("RevitBridge.op")(function* (
  endpoint: SdkEndpoint,
  path: string,
  options?: {
    readonly method?: string;
    readonly body?: string;
    readonly attest?: { readonly requestId: string; readonly key: string };
  },
) {
  const raw = yield* fetchBridgeBytes(endpoint, path, options?.method, options?.body);
  const decoded = yield* Effect.try({
    try: (): unknown => parseUtf8Json(raw),
    catch: (cause) => new SdkBridgeExchange({ path, cause }),
  });
  const parsed = sdkOpFrame.safeParse(decoded);
  if (!parsed.success) return yield* new SdkBridgeExchange({ path, cause: parsed.error });
  const frame = parsed.data;
  let terminal: BridgeNativeTerminalFields | undefined;
  let wireEvidence: VerifiedNativeEvidence | undefined;
  if (options?.attest) {
    const { requestId, key } = options.attest;
    const matched = matchingSdkFrame(frame, requestId, key);
    if (matched && !isUnresolvedSdkFrame(matched)) {
      terminal = decodeSdkTerminal(matched);
      if (terminal && raw.byteLength > 0) {
        wireEvidence = sealToken(requestId, "bridge", sha256WireBytes(raw));
      }
    }
  }
  const capture = registerCapture({ kind: "bridge", raw, frame });
  return { frame, terminal, wireEvidence, capture } satisfies BridgeOpWireReply;
});

export interface SpawnedPeRevitReply<T, R = unknown> {
  readonly envelope: ParsedPeRevitEnvelope<T, R>;
  readonly capture: WireCapture;
  /** Seal single-spawn evidence from this child's real stdout after identity verification. */
  readonly sealForStep: (stepId: string, transport: "bridge" | "sdk") => VerifiedNativeEvidence;
  /** Seal paired evidence (op result + session list, or op result + live bridge GET). */
  readonly sealWithPair: (
    stepId: string,
    transport: "bridge" | "sdk",
    second: WireCapture,
    bridgeKey?: string,
  ) => VerifiedNativeEvidence;
}

/**
 * Spawn the real `pe-revit` CLI process, read its stdout, validate the envelope, and bind
 * identity-checked evidence sealing strictly to that child process's actual stdout bytes.
 * Never accepts caller-supplied bytes, stdout, or readers (P29-CONTRACT.md V3-A).
 */
export async function spawnPeRevit<T, R = unknown>(
  args: readonly string[],
  limit: "2 minutes" | "15 minutes" | AbortSignal = "15 minutes",
): Promise<SpawnedPeRevitReply<T, R>> {
  // Lazy-load host-ownership/launcher/sdk-session so bridge-only consumers (such as crash-loop
  // harnesses running without PE_LANE) do not evaluate machine ownership on module import.
  const [
    { hostRevitState },
    { parsePeRevitEnvelope, peRevitLauncher, withStderr },
    { runSdkBoundary },
  ] = await Promise.all([
    import("./host-ownership.ts"),
    import("./pe-revit-launch.ts"),
    import("./sdk-session.ts"),
  ]);
  const launch = peRevitLauncher();
  const request =
    hostRevitState.kind === "machine"
      ? { kind: "sdk" as const, args }
      : args[0] === "bootstrap"
        ? (() => {
            throw Error(
              "Align Revit add-ins from the machine host. This home's census is scoped to its own sessions.",
            );
          })()
        : await homeSdkRequest(hostRevitState.recentsFile, args);
  if (request.kind === "local") {
    throw Error("Local isolated-home reads cannot produce native SDK wire evidence");
  }
  const { stdout, stderr } = await runSdkBoundary(
    runHostChild(launch.cmd, [...launch.args, ...request.args], {
      cwd: launch.cwd,
      env: launch.env,
    }).pipe(
      Effect.provide(NodeServices.layer),
      Effect.timeout(typeof limit === "string" ? limit : "15 minutes"),
    ),
    { signal: typeof limit === "string" ? undefined : limit },
  );
  let envelope: ParsedPeRevitEnvelope<T, R>;
  try {
    envelope = parsePeRevitEnvelope<T, R>(stdout, request.args, launch);
  } catch (error) {
    throw withStderr(error, stderr);
  }
  const capture = registerCapture({
    kind: "sdk",
    args: request.args,
    raw: stdout,
    envelope: envelope as ParsedPeRevitEnvelope<unknown, unknown>,
  });
  const resultObj = envelope.result as { requestId?: unknown; verb?: unknown } | null;
  const reportedId =
    typeof resultObj?.requestId === "string" && resultObj.requestId.length > 0
      ? resultObj.requestId
      : null;

  const sealForStep = (stepId: string, transport: "bridge" | "sdk"): VerifiedNativeEvidence => {
    if (Buffer.byteLength(stdout, "utf8") === 0)
      throw new Error("Cannot seal empty SDK CLI stdout");
    if (transport === "sdk") {
      const isBootstrap = request.args[0] === "bootstrap";
      const isSessionList = request.args[0] === "session" && request.args[1] === "list";
      if (isBootstrap) {
        if (
          (reportedId !== null && reportedId !== stepId) ||
          (typeof resultObj?.verb === "string" && resultObj.verb !== request.args[1])
        )
          throw new Error("SDK bootstrap envelope identity does not match step");
      } else if (isSessionList) {
        if (reportedId !== null && reportedId !== stepId)
          throw new Error("SDK session-list envelope identity does not match step");
      } else if (reportedId !== stepId) {
        throw new Error("SDK envelope requestId does not match stepId");
      }
    } else {
      if (request.args[0] !== "op" || request.args[1] !== "result" || reportedId !== stepId)
        throw new Error("Bridge recovery CLI envelope identity does not match stepId");
    }
    return sealToken(stepId, transport, sha256WireBytes(stdout));
  };

  const sealWithPair = (
    stepId: string,
    transport: "bridge" | "sdk",
    second: WireCapture,
    bridgeKey?: string,
  ): VerifiedNativeEvidence => {
    if (request.args[0] !== "op" || request.args[1] !== "result" || reportedId !== stepId)
      throw new Error("Paired native evidence requires an op-result first capture for stepId");
    const secondEntry = captureRegistry.get(second);
    if (!secondEntry) throw new Error("Paired native evidence requires a real I/O second capture");
    if (transport === "sdk") {
      if (
        secondEntry.kind !== "sdk" ||
        secondEntry.args[0] !== "session" ||
        secondEntry.args[1] !== "list"
      )
        throw new Error("SDK paired evidence requires a session-list second capture");
      if (
        Buffer.byteLength(stdout, "utf8") === 0 ||
        Buffer.byteLength(secondEntry.raw, "utf8") === 0
      )
        throw new Error("Cannot combine empty SDK CLI stdout");
      return sealToken(stepId, "sdk", sha256WirePair(stdout, secondEntry.raw));
    }
    if (secondEntry.kind !== "bridge" || !bridgeKey)
      throw new Error("Bridge paired evidence requires a live bridge HTTP second capture");
    const matched = matchingSdkFrame(secondEntry.frame, stepId, bridgeKey);
    if (!matched || isUnresolvedSdkFrame(matched) || !decodeSdkTerminal(matched))
      throw new Error("Bridge live second capture did not decode as a matching terminal frame");
    if (Buffer.byteLength(stdout, "utf8") === 0 || secondEntry.raw.byteLength === 0)
      throw new Error("Cannot combine empty bridge wire bytes");
    return sealToken(stepId, "bridge", sha256WirePair(stdout, secondEntry.raw));
  };

  return { envelope, capture, sealForStep, sealWithPair };
}

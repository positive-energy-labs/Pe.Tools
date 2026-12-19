/**
 * Private ephemeral direct-IFC reconciliation for the ONE normal picture route (`dispatch.ts`).
 *
 * - Consumes Revit's private ephemeral `ifc-direct.json` beside `snapshot.json` + native chunks
 *   via `SpaceStagingInbox.take` (verifying length + SHA-256 and deleting the staging folder).
 * - Sends `reconcile-ifc-direct` to `Pe.Space.Runner` (outside Revit) under a SINGLE deadline
 *   covering Runner + packaged `IfcOpenShell` helper.
 * - Rechecks live document + source freshness BEFORE committing the reconciled observation to
 *   `SpaceObservations` (discarding staged files and committing nothing if stale or cancelled).
 * - NEVER creates a synthetic source world, NEVER scrapes public `space-status` for paths,
 *   NEVER logs or returns private file paths, and NEVER authorizes native clearance or writes.
 *
 * Portable: no Node module.
 */
import { canonicalRouteInput } from "@pe/host-contracts/agent";
import { Effect } from "effect";
import { z } from "zod";
import { SpaceRunner, SpaceStagingInbox, type SpaceRunnerError } from "../contributions.ts";
import { OBSERVED } from "../selection/schema.ts";
import { Refused, RevitFleet } from "../services.ts";
import { liveModelState, sourcesNowFresh, type LiveModelState } from "./live-state.ts";
import { sourcesKey, sourceObservationSchema } from "./sources.ts";
import { evidenceOf, publishStagedCapture, stagingReceiptSchema } from "./staging.ts";

const DEFAULT_SINGLE_DEADLINE_MS = 25_000;
const MIN_DEADLINE_MS = 5_000;
const MAX_DEADLINE_MS = 29_000;
const RUNNER_SHUTDOWN_MARGIN_MS = 4_000;
const POSITIVE_TICKS_DECIMAL = /^[1-9]\d{0,18}$/;
const textDecoder = new TextDecoder();

/** Generate one 32-lowercase-hex staging token owned solely by this reconciliation call. */
function generateOwnedStagingToken(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += bytes[i]!.toString(16).padStart(2, "0");
  return out;
}

const privateManifestTicksSchema = z.looseObject({
  sources: z
    .array(
      z.looseObject({
        fileLastWriteUtcTicks: z.string().regex(POSITIVE_TICKS_DECIMAL),
      }),
    )
    .min(1),
});

const reconcileSourceReceiptSchema = z.looseObject({
  linkDocumentKey: z.string(),
  route: z.enum(["csharp-fast", "ifcopenshell-helper", "native-fallback"]),
  fileSha256: z.string().nullish(),
  fileBytes: z.number(),
  schema: z.string().nullish(),
  helperVersion: z.string().nullish(),
  requestedElements: z.int().nonnegative(),
  reconciledElements: z.int().nonnegative(),
  unresolvedElements: z.int().nonnegative(),
  fallbackReason: z.string().nullish(),
  parseMs: z.number(),
  helperMs: z.number(),
  encodeMs: z.number(),
  helperVmRssBytes: z.number().nonnegative(),
});

const reconcileAnswerSchema = z.looseObject({
  status: z.enum(["reconciled", "native-fallback"]),
  route: z.enum(["csharp-fast", "ifcopenshell-helper", "native-fallback"]),
  canAuthorizeNativeClearanceOrWrite: z.boolean(),
  fallbackReason: z.string().nullish(),
  reasons: z.array(z.string()),
  sources: z.array(reconcileSourceReceiptSchema),
  staging: stagingReceiptSchema.nullish(),
});

const reconcileEnvelopeSchema = z.looseObject({
  schemaVersion: z.literal(1),
  status: z.enum(["answered", "gap"]),
  gap: z
    .looseObject({
      kind: z.string(),
      reason: z.string(),
    })
    .nullish(),
  reconcileIfcDirect: reconcileAnswerSchema.nullish(),
});

const snapshotBasisSourcesSchema = z.looseObject({
  basis: z.looseObject({
    sources: z.array(sourceObservationSchema).min(1),
  }),
});

export type ReconcileStagedDirectIfcOutcome =
  | {
      readonly kind: "reconciled";
      readonly observationId: string;
      readonly route: "csharp-fast" | "ifcopenshell-helper";
      readonly sources: ReadonlyArray<z.output<typeof reconcileSourceReceiptSchema>>;
    }
  | {
      readonly kind: "fallback";
      readonly fallbackReason: string;
      readonly reasons: ReadonlyArray<string>;
    }
  | {
      readonly kind: "stale";
      readonly reason: string;
    };

/** Strip any accidental absolute path tokens before logging or returning a diagnostic string. */
export function sanitizeDiagnostic(text: string): string {
  return text
    .replace(/[A-Za-z]:\\[^\s"'<>]+/g, "<redacted-path>")
    .replace(/\\\\[^\s"'<>]+/g, "<redacted-path>")
    .replace(/\/(?:[\w.@-]+\/)+[\w.@-]+/g, "<redacted-path>");
}

/** True when a native `revit.detail.space-scene` reply carries private ephemeral `ifcDirect` staging. */
export function hasPrivateDirectIfcStaging(body: unknown): boolean {
  const ev = evidenceOf(body);
  if (!ev || ev.staging == null) return false;
  const parsed = stagingReceiptSchema.safeParse(ev.staging);
  return parsed.success && parsed.data.ifcDirect !== null;
}

/** Drain and discard a staged folder without publishing anything into `SpaceObservations`. */
const discardStagingReceipt = (raw: unknown) =>
  Effect.gen(function* () {
    const parsed = stagingReceiptSchema.safeParse(raw);
    if (!parsed.success) return;
    yield* (yield* SpaceStagingInbox).take(parsed.data).pipe(Effect.ignore);
  });

/**
 * Reconcile Revit's private ephemeral `ifc-direct.json` binding against external IFC geometry
 * behind `Pe.Space.Runner`, recheck live document & source freshness BEFORE committing, and
 * publish through the single `publishStagedCapture` door — or return a sanitized native fallback
 * reason without exposing private paths.
 *
 * Cancellation propagates (`Refused("space.cancelled", 499)`) without fallback and commits nothing.
 */
export const reconcileStagedDirectIfc = Effect.fn("Space.reconcileStagedDirectIfc")(
  function* (args: {
    readonly rawStaging: unknown;
    readonly state: LiveModelState;
    readonly supersedes?: ReadonlyArray<string>;
    readonly deadlineMs?: number;
    readonly signal?: AbortSignal;
  }) {
    const parsedReceipt = stagingReceiptSchema.safeParse(args.rawStaging);
    if (!parsedReceipt.success || !parsedReceipt.data.snapshot || !parsedReceipt.data.ifcDirect) {
      return {
        kind: "fallback",
        fallbackReason: "ifc-staging-invalid",
        reasons: [
          "Private direct-IFC staging receipt was incomplete; falling back to native Revit.",
        ],
      } satisfies ReconcileStagedDirectIfcOutcome;
    }

    // Always take (verify + delete) Revit's private staging folder immediately so no private paths linger on disk.
    const taken = yield* (yield* SpaceStagingInbox).take(parsedReceipt.data).pipe(Effect.result);
    if (taken._tag === "Failure") {
      return {
        kind: "fallback",
        fallbackReason: "ifc-staging-unverified",
        reasons: [
          "Private direct-IFC staging failed integrity verification; falling back to native Revit.",
        ],
      } satisfies ReconcileStagedDirectIfcOutcome;
    }

    if (args.signal?.aborted) {
      return yield* new Refused({
        problem: "space.cancelled",
        status: 499,
        message: "Direct-IFC reconciliation was cancelled.",
      });
    }

    const {
      snapshot: snapshotBytes,
      chunks: chunkBytes,
      ifcDirect: ifcDirectBytes,
    } = taken.success;
    if (!snapshotBytes || !ifcDirectBytes) {
      return {
        kind: "fallback",
        fallbackReason: "ifc-staging-empty",
        reasons: [
          "Private direct-IFC staging missed snapshot or manifest bytes; falling back to native Revit.",
        ],
      } satisfies ReconcileStagedDirectIfcOutcome;
    }

    let baseSnapshot: unknown;
    let privateManifest: unknown;
    try {
      baseSnapshot = JSON.parse(textDecoder.decode(snapshotBytes));
      privateManifest = JSON.parse(textDecoder.decode(ifcDirectBytes));
    } catch {
      return {
        kind: "fallback",
        fallbackReason: "ifc-manifest-corrupt",
        reasons: [
          "Private direct-IFC staging JSON could not be parsed; falling back to native Revit.",
        ],
      } satisfies ReconcileStagedDirectIfcOutcome;
    }

    const parsedBasisSources = snapshotBasisSourcesSchema.safeParse(baseSnapshot);
    if (!parsedBasisSources.success) {
      return {
        kind: "fallback",
        fallbackReason: "ifc-snapshot-invalid",
        reasons: [
          "Base native snapshot lacked valid EvidenceBasis sources; falling back to native Revit.",
        ],
      } satisfies ReconcileStagedDirectIfcOutcome;
    }
    const expectedSourcesKey = sourcesKey(parsedBasisSources.data.basis.sources);

    // Lossless 64-bit .NET ticks guard: refuse numeric/zero ticks before invoking Runner so JS float64
    // precision loss can never silently corrupt or disable staleness verification.
    if (!privateManifestTicksSchema.safeParse(privateManifest).success) {
      return {
        kind: "fallback",
        fallbackReason: "ifc-manifest-invalid",
        reasons: [
          "Private direct-IFC staging manifest lacked lossless positive decimal fileLastWriteUtcTicks; falling back to native Revit.",
        ],
      } satisfies ReconcileStagedDirectIfcOutcome;
    }

    // Pair verified native chunk bytes with their receipt digests in exact receipt order.
    const nativeChunks = parsedReceipt.data.chunks.map((meta, idx) => ({
      sha256: meta.sha256,
      bytes: chunkBytes[idx]!,
    }));

    // Single deadline covers Runner + packaged IfcOpenShell helper end-to-end.
    const singleDeadlineMs = Math.max(
      MIN_DEADLINE_MS,
      Math.min(MAX_DEADLINE_MS, args.deadlineMs ?? DEFAULT_SINGLE_DEADLINE_MS),
    );
    const runnerDeadlineSeconds = Math.max(
      1,
      Math.floor((singleDeadlineMs - RUNNER_SHUTDOWN_MARGIN_MS) / 1000),
    );

    const inbox = yield* SpaceStagingInbox;
    const outputStagingToken = generateOwnedStagingToken();
    let published = false;

    const runWithOwnedStaging = Effect.gen(function* () {
      const runner = yield* SpaceRunner;
      const runnerResult = yield* runner
        .replay({
          request: {
            schemaVersion: 1,
            snapshot: baseSnapshot,
            question: {
              kind: "reconcile-ifc-direct",
              reconcileIfcDirect: {
                privateManifest,
                mode: "hybrid",
                threads: 4,
                deadlineSeconds: runnerDeadlineSeconds,
                outputStagingToken,
              },
            },
          },
          chunks: nativeChunks,
          timeoutMs: singleDeadlineMs,
          signal: args.signal,
        })
        .pipe(Effect.result);

      if (runnerResult._tag === "Failure") {
        const err: SpaceRunnerError = runnerResult.failure;
        if (err.code === "cancelled") {
          return yield* new Refused({
            problem: "space.cancelled",
            status: 499,
            message: "Direct-IFC reconciliation was cancelled.",
          });
        }
        return {
          kind: "fallback",
          fallbackReason: `ifc-runner-${err.code}`,
          reasons: [sanitizeDiagnostic(err.message)],
        } satisfies ReconcileStagedDirectIfcOutcome;
      }

      const envelope = reconcileEnvelopeSchema.safeParse(runnerResult.success);
      if (
        !envelope.success ||
        envelope.data.status !== "answered" ||
        !envelope.data.reconcileIfcDirect
      ) {
        const reason = envelope.success
          ? sanitizeDiagnostic(
              envelope.data.gap?.reason ??
                "Runner returned a gap during direct-IFC reconciliation.",
            )
          : "Runner returned an invalid reconcile-ifc-direct response.";
        return {
          kind: "fallback",
          fallbackReason: "ifc-runner-invalid-response",
          reasons: [reason],
        } satisfies ReconcileStagedDirectIfcOutcome;
      }

      const answer = envelope.data.reconcileIfcDirect;
      // Defense-in-depth: direct-IFC reconciliation must NEVER claim native clearance/write authority.
      if (answer.canAuthorizeNativeClearanceOrWrite) {
        if (answer.staging) yield* discardStagingReceipt(answer.staging);
        return yield* new Refused({
          problem: "space.ifc-authority-violation",
          status: 500,
          message: "Direct-IFC reconciliation illegally claimed native write/clearance authority.",
        });
      }

      if (answer.status !== "reconciled" || !answer.staging?.snapshot) {
        if (answer.staging) yield* discardStagingReceipt(answer.staging);
        const fallbackReason = answer.fallbackReason ?? "ifc-reconciliation-incomplete";
        return {
          kind: "fallback",
          fallbackReason,
          reasons: answer.reasons.length
            ? answer.reasons.map(sanitizeDiagnostic)
            : [`Direct-IFC reconciliation fell back to native Revit (${fallbackReason}).`],
        } satisfies ReconcileStagedDirectIfcOutcome;
      }

      if (answer.staging.token !== outputStagingToken) {
        yield* discardStagingReceipt(answer.staging);
        return {
          kind: "fallback",
          fallbackReason: "ifc-staging-token-mismatch",
          reasons: [
            "Runner staged direct-IFC output under an unexpected token; discarded and falling back to native Revit.",
          ],
        } satisfies ReconcileStagedDirectIfcOutcome;
      }

      // Freshness recheck BEFORE committing to SpaceObservations: verify document opening, host revision,
      // and live source inventory STILL match the captured EvidenceBasis (and check cancellation after
      // every async step so cancellation during roster/status never commits rows or leaves orphan staging).
      if (args.signal?.aborted) {
        return yield* new Refused({
          problem: "space.cancelled",
          status: 499,
          message: "Direct-IFC reconciliation was cancelled before freshness recheck.",
        });
      }

      const currentOpening = liveModelState(yield* (yield* RevitFleet).roster, args.state.host.key);
      if (args.signal?.aborted) {
        return yield* new Refused({
          problem: "space.cancelled",
          status: 499,
          message: "Direct-IFC reconciliation was cancelled during roster check.",
        });
      }

      const hostStillMatches =
        currentOpening !== null &&
        currentOpening.kind === "open" &&
        canonicalRouteInput(currentOpening.host) === canonicalRouteInput(args.state.host);
      const freshSources = hostStillMatches ? yield* sourcesNowFresh(currentOpening) : null;
      if (args.signal?.aborted) {
        return yield* new Refused({
          problem: "space.cancelled",
          status: 499,
          message: "Direct-IFC reconciliation was cancelled during freshness recheck.",
        });
      }

      if (!hostStillMatches || freshSources === null || freshSources !== expectedSourcesKey) {
        return {
          kind: "stale",
          reason:
            "Model opening, host revision, or loaded link sources changed during direct-IFC reconciliation; discarded without committing.",
        } satisfies ReconcileStagedDirectIfcOutcome;
      }

      const observationId = yield* publishStagedCapture(
        answer.staging,
        OBSERVED,
        args.supersedes ?? [],
      );
      published = true;
      if (!observationId) {
        return {
          kind: "fallback",
          fallbackReason: "ifc-staging-empty",
          reasons: ["Reconciled direct-IFC staging produced no persisted observation."],
        } satisfies ReconcileStagedDirectIfcOutcome;
      }

      return {
        kind: "reconciled",
        observationId,
        route: answer.route === "ifcopenshell-helper" ? "ifcopenshell-helper" : "csharp-fast",
        sources: answer.sources,
      } satisfies ReconcileStagedDirectIfcOutcome;
    });

    return yield* runWithOwnedStaging.pipe(
      Effect.ensuring(
        Effect.suspend(() => (published ? Effect.void : inbox.discardToken(outputStagingToken))),
      ),
    );
  },
);

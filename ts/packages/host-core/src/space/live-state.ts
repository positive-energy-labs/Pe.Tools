/**
 * The one owner of "the model as it is now" for Space evidence: the live Space door, the History
 * seal and Decision Compare's Live side all resolve it here, so none of them picks its own.
 *
 * Now is the roster's open document at its exact host basis, plus every link loaded in it as Revit
 * reads its sources now (`revit.detail.space-status`: the same `SourceObservation`s a capture records,
 * each loaded link with its own opening and revision). The SDK roster cannot say which links are
 * loaded: its inventory stream carries top-level documents only, each with `hosts: []`, and never a
 * row for a loaded RVT or IFC link (SDK `0.1.0-beta.248` `BridgeApplication.CaptureDocuments`; links
 * live only in the in-process identity snapshot). So source state is read from Revit once per bound
 * state, and a capture stands for now only when it was read at that host basis with exactly those
 * sources, compared whole as C# `SameSources` does: every placement with its basis, transform and
 * open worksets. Revisions alone are not proof of link state: Revit re-admits a reloaded or
 * unloaded link on idle with a new opening and no host change (`ev/j2` link-change probe), and a
 * link moved or placed again changes no revision at all (preland-astra-01 #5). A source read that
 * fails, reports another host basis than the roster, or carries a row a capture could not record
 * attests no capture at all.
 *
 * Portable: no Node module.
 */
import {
  canonicalRouteInput,
  type DocumentBasisRef,
  type DocumentKey,
  type HistoryPoint,
} from "@pe/host-contracts/agent";
import type { HostSessionScope } from "@pe/host-contracts/operation-types";
import { and, eq, gte, lt } from "drizzle-orm";
import { Context, Effect, Layer, Option } from "effect";
import { z } from "zod";
import { dispatchRead, resolveRoster } from "../fleet/revit-read.ts";
import { historyKv } from "../history/schema.ts";
import { AuthorityDb } from "../ports.ts";
import { Refused, RevitFleet, type FleetDocument, type FleetRoster } from "../services.ts";
import {
  NS_BASIS,
  newestRead,
  SpaceObservations,
  spaceObservationManifestSchema,
  type SpaceObservationRecord,
  type SpaceObservationManifest,
} from "./observations.ts";
import { completeSource, sourceObservationSchema, sourceReadingOf, sourcesKey } from "./sources.ts";

/** The exact host basis of an open document, as the roster reports it. */
const basisOfOpen = (open: FleetDocument): DocumentBasisRef => ({
  key: open.act.key,
  source: open.source,
  fence: open.act.fence,
  revision: open.changeRevision,
});

/** The open document's opening and host basis, as the roster reports them now. */
export interface LiveModelState {
  readonly kind: "open";
  readonly open: FleetDocument;
  readonly host: DocumentBasisRef;
}

/** Closed has no live state. An unresolved opening must never fall back to a dated capture. */
export type LiveOpening =
  | LiveModelState
  | {
      readonly kind: "gap";
      readonly document: DocumentKey;
      readonly gap: NonNullable<HistoryPoint["openingGap"]>;
    }
  | null;

export const liveModelState = (
  roster: FleetRoster,
  document: DocumentKey,
  scope: HostSessionScope = {},
): LiveOpening => {
  const resolved = resolveRoster(roster, { ...scope, documentKey: document });
  if (
    resolved instanceof Refused ||
    !resolved.document ||
    (scope.documentKey && scope.documentKey !== document)
  ) {
    const openings = roster.documents
      .filter((d) => d.act.key === document)
      .map((d) => d.act.fence)
      .sort(
        (a, b) =>
          a.incarnationId.localeCompare(b.incarnationId) ||
          a.openId.localeCompare(b.openId) ||
          a.keyEpoch - b.keyEpoch,
      );
    if (!openings.length && !scope.documentFence && !scope.bridgeSessionId && !scope.session)
      return null;
    const ambiguous = resolved instanceof Refused && resolved.problem === "ambiguous";
    const names = openings.map((f) => `${f.incarnationId}/${f.openId} (epoch ${f.keyEpoch})`);
    return {
      kind: "gap",
      document,
      gap: {
        kind: ambiguous ? "ambiguous-opening" : "stale-opening",
        reason: ambiguous
          ? `Multiple copies of ${document} are open. Select an opening: ${names.join(", ")}.`
          : `The selected opening of ${document} is unavailable. Openings: ${names.join(", ") || "none"}.`,
        openings,
      },
    };
  }
  const open = resolved.document;
  return { kind: "open", open, host: basisOfOpen(open) };
};

const statusSchema = z.looseObject({
  evidence: z.looseObject({ sources: z.array(sourceObservationSchema).min(1) }),
});

/**
 * Revit's own reading of an open document's sources now (`revit.detail.space-status` body), or
 * null when it cannot be read. Unprovided, nothing is read and no capture stands for now.
 */
export const LiveSources = Context.Reference<(open: FleetDocument) => Effect.Effect<unknown>>(
  "pe/LiveSources",
  { defaultValue: () => () => Effect.succeed(null) },
);

/** The host's link read: one cheap metadata read on the open document's own session. */
export const liveSourcesLayer = Layer.effect(
  LiveSources,
  Effect.gen(function* () {
    const fleet = yield* RevitFleet;
    return (open: FleetDocument) =>
      dispatchRead(
        fleet,
        {
          documentKey: open.act.key,
          documentFence: open.act.fence,
          bridgeSessionId: open.sessionId,
        },
        "revit.detail.space-status",
        {},
        null,
        { caller: "host" },
      ).pipe(
        Effect.map((read) => read.body),
        Effect.orElseSucceed(() => null),
      );
  }),
);

const sameBasis = (a: DocumentBasisRef, b: DocumentBasisRef) =>
  canonicalRouteInput(a) === canonicalRouteInput(b);

/** One source read per bound state: every capture it weighs is weighed against the same reading. */
const readSources = new WeakMap<LiveModelState, string | null>();

/**
 * Every source of the open host as Revit reads it now (`sourcesKey`: the host and each link
 * placement, loaded or not, with its basis, transform and open worksets); null when Revit cannot
 * say, reports another host basis than the roster (a change not yet delivered), or reports any row
 * a capture could not record (a loaded source with no basis, a repeated placement, a placement in
 * another host). An incomplete reading attests nothing: no row is ever dropped to make it match.
 */
/** Uncached live source reading for freshness recheck immediately before committing an external read. */
export const sourcesNowFresh = Effect.fn("Space.sourcesNowFresh")(function* (
  state: LiveModelState,
) {
  const status = statusSchema.safeParse(yield* (yield* LiveSources)(state.open));
  const observed = status.success ? status.data.evidence.sources : null;
  const rows = observed?.map(sourceReadingOf) ?? null;
  const host = rows?.filter((s) => s.placement.linkUniqueId === null) ?? [];
  const placements = new Set(rows?.map((s) => canonicalRouteInput(s.placement)));
  return rows &&
    rows.every(completeSource) &&
    placements.size === rows.length &&
    rows.every((s) => s.placement.hostDocumentKey === state.host.key) &&
    host.length === 1 &&
    host[0]!.basis &&
    sameBasis(host[0]!.basis, state.host)
    ? sourcesKey(observed!)
    : null;
});

/** Capture the service, never a roster snapshot. Direct IFC must compare against the original
 * native inventory, since the reconciled snapshot carries the unverified representation marker. */
export const guardLiveCapture = (
  fleet: RevitFleet["Service"],
  state: LiveModelState,
  nativeSources?: string,
  signal?: AbortSignal,
) =>
  Effect.fn("Space.guardLiveCapture")(function* (manifest: SpaceObservationManifest) {
    if (!sameBasis(manifest.host, state.host)) return yield* staleCapture();
    const expected = nativeSources ?? sourcesKey(manifest.replay.basis.sources);
    yield* confirmLiveSources(fleet, state, expected, signal);
  });

const staleCapture = () =>
  new Refused({
    problem: "space.stale",
    status: 409,
    message:
      "The model opening, revision or linked sources changed during scene acquisition. Read again.",
  });

export const confirmLiveSources = Effect.fn("Space.confirmLiveSources")(function* (
  fleet: RevitFleet["Service"],
  state: LiveModelState,
  expected = readSources.get(state),
  signal?: AbortSignal,
) {
  const cancelled = () =>
    new Refused({
      problem: "space.cancelled",
      status: 499,
      message: "Scene acquisition cancelled.",
    });
  if (signal?.aborted) return yield* cancelled();
  const prior = readSources.get(state);
  if (!expected || (prior && prior !== expected)) return yield* staleCapture();
  const observed = yield* sourcesNowFresh(state);
  if (signal?.aborted) return yield* cancelled();
  const current = liveModelState(yield* fleet.roster, state.host.key, {
    bridgeSessionId: state.open.sessionId,
    documentFence: state.host.fence,
  });
  if (signal?.aborted) return yield* cancelled();
  if (current?.kind !== "open" || !sameBasis(current.host, state.host) || observed !== expected)
    return yield* staleCapture();
  readSources.set(state, observed);
});

export const sourcesNow = Effect.fn("Space.sourcesNow")(function* (state: LiveModelState) {
  const read = readSources.get(state);
  if (read !== undefined) return read;
  const now = yield* sourcesNowFresh(state);
  readSources.set(state, now);
  return now;
});

/**
 * Every capture of exactly this state (optionally committed at or below `through`), all model
 * states it covers; none when Revit cannot read its links now. One manifest is read per `basisId`:
 * the basis hashes every source as read, so all captures of one `basisId` read the same links.
 */
export const capturesNow = Effect.fn("Space.capturesNow")(function* (
  state: LiveModelState,
  through?: number,
) {
  const store = yield* SpaceObservations;
  const atHost = (yield* store.getByBasis(state.host)).filter(
    (r) => through === undefined || r.commitSeq <= through,
  );
  // Nothing captured at this host basis needs no source read.
  if (atHost.length === 0) return [];
  const want = yield* sourcesNow(state);
  if (want === null) return [];
  const attested: SpaceObservationRecord[] = [];
  for (const basisId of new Set(atHost.map((r) => r.basisId))) {
    const first = atHost.find((r) => r.basisId === basisId)!;
    const blob = yield* store.readVerifiedBlob(first.observationId, first.manifestSizeBytes);
    const manifest =
      blob.kind === "verified"
        ? spaceObservationManifestSchema.safeParse(
            yield* Effect.try(() => JSON.parse(new TextDecoder().decode(blob.bytes))).pipe(
              Effect.orElseSucceed(() => null),
            ),
          ).data
        : undefined;
    // Every placement compared whole against the C# `SourceObservation`s the capture read (C#
    // `SameSources`): a moved, repeated, re-admitted or re-versioned link is another model state
    // even while every document change count stands.
    if (manifest && sourcesKey(manifest.replay.basis.sources) === want)
      attested.push(...atHost.filter((r) => r.basisId === basisId));
  }
  return attested;
});

/**
 * One model state's captures to answer from: the newest read among `records`, whole, without any
 * a later live re-read of that same state replaced. Empty when `records` is.
 */
export const activeSet = (records: ReadonlyArray<SpaceObservationRecord>) => {
  const newest = newestRead(records)?.basisId;
  const same = records.filter((r) => r.basisId === newest);
  const replaced = new Set(same.flatMap((r) => r.supersedes));
  return same.filter((r) => !replaced.has(r.observationId));
};

/**
 * The capture heard last of `document` (newest commit), then the newest read in its opening: what a
 * closed model is last known as. Dated evidence only, never "now".
 */
export const lastCaptured = Effect.fn("Space.lastCaptured")(function* (document: DocumentKey) {
  const head = `[${JSON.stringify(document)},`;
  const ids = yield* (yield* AuthorityDb)
    .read((db) =>
      db
        .select({ value: historyKv.value })
        .from(historyKv)
        .where(
          and(eq(historyKv.ns, NS_BASIS), gte(historyKv.key, head), lt(historyKv.key, `${head}￿`)),
        )
        .all()
        .map((row) => row.value),
    )
    .pipe(
      Effect.mapError(
        () =>
          new Refused({
            problem: "space.unavailable",
            status: 503,
            message: "Space evidence could not be read",
          }),
      ),
    );
  const observations = yield* SpaceObservations;
  const records: SpaceObservationRecord[] = [];
  for (const id of new Set(ids)) records.push(...Option.toArray(yield* observations.getById(id)));
  const heardLast = records.reduce<SpaceObservationRecord | undefined>(
    (last, r) => (last === undefined || r.commitSeq > last.commitSeq ? r : last),
    undefined,
  );
  if (!heardLast) return null;
  const { fence } = heardLast.host;
  return (
    newestRead(
      records.filter(
        (r) =>
          r.host.key === heardLast.host.key &&
          r.host.fence.incarnationId === fence.incarnationId &&
          r.host.fence.openId === fence.openId &&
          r.host.fence.keyEpoch === fence.keyEpoch,
      ),
    ) ?? null
  );
});

/** Why `state` has no capture standing for it, naming the last one there is. */
export const notCaptured = (
  state: LiveModelState,
  last: SpaceObservationRecord | null,
  /** `sourcesNow(state)`: the sources Revit reads now, or null when it cannot say. */
  sources: string | null,
) => {
  const open = `revision ${state.host.revision} (opening ${state.host.fence.openId})`;
  if (sources === null)
    return `Revit could not report the links loaded in the open model at ${open}; no capture stands for it.`;
  const since = last
    ? `the last capture is revision ${last.host.revision} of opening ${last.host.fence.openId}, read ${last.observedAt}${
        canonicalRouteInput(last.host) === canonicalRouteInput(state.host)
          ? " with other linked models"
          : ""
      }.`
    : "nothing of it is captured.";
  return `No capture of the open model at ${open}; ${since}`;
};

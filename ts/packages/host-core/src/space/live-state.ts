import { basisConflicts } from "../commands.ts";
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

const basisOfOpen = (open: FleetDocument): DocumentBasisRef => ({
  key: open.act.key,
  source: open.source,
  fence: open.act.fence,
  revision: open.changeRevision,
});

export interface LiveModelState {
  readonly kind: "open";
  readonly open: FleetDocument;
  readonly host: DocumentBasisRef;
}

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

export const LiveSources = Context.Reference<(open: FleetDocument) => Effect.Effect<unknown>>(
  "pe/LiveSources",
  { defaultValue: () => () => Effect.succeed(null) },
);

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

const sameBasis = (a: DocumentBasisRef, b: DocumentBasisRef) => basisConflicts(a, b).length === 0;

const readSources = new WeakMap<LiveModelState, string | null>();

const sourcesNowFresh = Effect.fn("Space.sourcesNowFresh")(function* (state: LiveModelState) {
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

export const guardLiveCapture = (fleet: RevitFleet["Service"], state: LiveModelState) =>
  Effect.fn("Space.guardLiveCapture")(function* (manifest: SpaceObservationManifest) {
    if (!sameBasis(manifest.host, state.host)) return yield* staleCapture();
    yield* confirmLiveSources(fleet, state, sourcesKey(manifest.replay.basis.sources));
  });

const staleCapture = () =>
  new Refused({
    next: { kind: "again" },
    problem: "space.stale",
    status: 409,
    message:
      "The model opening, revision or linked sources changed during scene acquisition. Read again.",
  });

export const confirmLiveSources = Effect.fn("Space.confirmLiveSources")(function* (
  fleet: RevitFleet["Service"],
  state: LiveModelState,
  expected = readSources.get(state),
) {
  const prior = readSources.get(state);
  if (!expected || (prior && prior !== expected)) return yield* staleCapture();
  const observed = yield* sourcesNowFresh(state);
  const current = liveModelState(yield* fleet.roster, state.host.key, {
    bridgeSessionId: state.open.sessionId,
    documentFence: state.host.fence,
  });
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

export const capturesNow = Effect.fn("Space.capturesNow")(function* (
  state: LiveModelState,
  through?: number,
) {
  const store = yield* SpaceObservations;
  const atHost = (yield* store.getByBasis(state.host)).filter(
    (r) => through === undefined || r.commitSeq <= through,
  );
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
    if (manifest && sourcesKey(manifest.replay.basis.sources) === want)
      attested.push(...atHost.filter((r) => r.basisId === basisId));
  }
  return attested;
});

export const activeSet = (records: ReadonlyArray<SpaceObservationRecord>) => {
  const newest = newestRead(records)?.basisId;
  const same = records.filter((r) => r.basisId === newest);
  const replaced = new Set(same.flatMap((r) => r.supersedes));
  return same.filter((r) => !replaced.has(r.observationId));
};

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
            next: { kind: "again" },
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

export const notCaptured = (
  state: LiveModelState,
  last: SpaceObservationRecord | null,
  sources: string | null,
) => {
  const open = `revision ${state.host.revision} (opening ${state.host.fence.openId})`;
  if (sources === null)
    return `Revit could not report the links loaded in the open model at ${open}; no capture stands for it.`;
  const since = last
    ? `the last capture is revision ${last.host.revision} of opening ${last.host.fence.openId}, read ${last.observedAt}${
        sameBasis(last.host, state.host) ? " with other linked models" : ""
      }.`
    : "nothing of it is captured.";
  return `No capture of the open model at ${open}; ${since}`;
};

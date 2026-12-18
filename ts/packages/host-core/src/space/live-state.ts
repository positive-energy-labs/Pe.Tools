/**
 * The one owner of "the model as it is now" for Space evidence: the live Space door, the History
 * seal and Decision Compare's Live side all resolve it here, so none of them picks its own.
 *
 * Now is the roster's open document: its exact host basis and every link loaded in it, each link
 * its own roster row naming the host in `hosts` (SDK `LiveDocument.Hosts`) with its own opening and
 * revision. A capture stands for now only when it was read at that host basis with exactly those
 * loaded links. The host revision alone is not proof of link state: Revit re-admits a reloaded or
 * unloaded link on idle with a new opening and no host change (`ev/j2` link-change probe). A roster
 * that cannot attest its links (no `hosts`, or interrupted delivery) attests no capture at all.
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
import { Effect, Option } from "effect";
import { resolveRoster } from "../fleet/revit-read.ts";
import { historyKv } from "../history/schema.ts";
import { AuthorityDb } from "../ports.ts";
import { Refused, type FleetDocument, type FleetRoster } from "../services.ts";
import {
  NS_BASIS,
  newestRead,
  SpaceObservations,
  spaceObservationManifestSchema,
  type SpaceObservationRecord,
} from "./observations.ts";

/** The exact host basis of an open document, as the roster reports it. */
const basisOfOpen = (open: FleetDocument): DocumentBasisRef => ({
  key: open.act.key,
  source: open.source,
  fence: open.act.fence,
  revision: open.changeRevision,
});

/** The open document's model state, as the roster attests it now. */
export interface LiveModelState {
  readonly kind: "open";
  readonly open: FleetDocument;
  readonly host: DocumentBasisRef;
  /** Every link loaded in the host, as its roster row; null when the roster cannot attest them. */
  readonly links: ReadonlyArray<DocumentBasisRef> | null;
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
  const session = roster.documents.filter((d) => d.sessionId === open.sessionId);
  // Uninterrupted delivery and membership on every row of the session, or no attestation.
  const attested = open.connection !== undefined && session.every((d) => d.hosts !== undefined);
  return {
    kind: "open",
    open,
    host: basisOfOpen(open),
    links: attested ? session.filter((d) => d.hosts!.includes(document)).map(basisOfOpen) : null,
  };
};

const linkSet = (links: ReadonlyArray<DocumentBasisRef>) =>
  canonicalRouteInput([...new Set(links.map((l) => canonicalRouteInput(l)))].sort());

/**
 * Every capture of exactly this state (optionally committed at or below `through`), all model
 * states it covers; none when the links are unattested. One manifest is read per `basisId`: the
 * basis hashes every source as read, so all captures of one `basisId` read the same links.
 */
export const capturesNow = Effect.fn("Space.capturesNow")(function* (
  state: LiveModelState,
  through?: number,
) {
  if (state.links === null) return [];
  const store = yield* SpaceObservations;
  const atHost = (yield* store.getByBasis(state.host)).filter(
    (r) => through === undefined || r.commitSeq <= through,
  );
  const want = linkSet(state.links);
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
    // Loaded links only: an unloaded placement is not in the roster, and its basis is null.
    const read = manifest?.sources.flatMap((s) =>
      s.placement.linkUniqueId !== null && s.basis ? [s.basis] : [],
    );
    if (read && linkSet(read) === want)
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
export const notCaptured = (state: LiveModelState, last: SpaceObservationRecord | null) => {
  const open = `revision ${state.host.revision} (opening ${state.host.fence.openId})`;
  if (state.links === null)
    return `The roster cannot attest the links loaded in the open model at ${open}; no capture stands for it.`;
  const since = last
    ? `the last capture is revision ${last.host.revision} of opening ${last.host.fence.openId}, read ${last.observedAt}${
        canonicalRouteInput(last.host) === canonicalRouteInput(state.host)
          ? " with other linked models"
          : ""
      }.`
    : "nothing of it is captured.";
  return `No capture of the open model at ${open}; ${since}`;
};

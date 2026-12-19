/**
 * J7 · One edit, different answers — end-to-end host & domain proofs (real `:memory:` SQLite,
 * real `@pe/ducts-domain` physics/math, real `ReadDoor` / `CheckpointHistory` / `DesignSelectionResolver`
 * / `HeavyReadCache` / `FamiliesReader` — zero mocks).
 *
 * Covers all three J7 proof obligations:
 * 1. One SDK edit, different domain answers (route/entrant vs Families definitions vs Ducts walk)
 *    citing the exact same `DocumentChangeSpan`.
 * 2. One shared walk-acquisition owner for Fans and Ducts with separate validation vs extraction
 *    counters, unrelated-edit reuse, relevant type/element invalidation, missing/opaque interval
 *    forced refresh, and exact parity against fresh readings.
 * 3. Mismatched fan calculation (J0's 400 CFM vs 999 CFM + Sauna 228 zoning rerun invariant):
 *    preserves original inputs & result verbatim, marks proposed airflow as needing recalculation
 *    while unaffected geometry stays usable, blocks new answer when a required input is withheld,
 *    and answers for the changed design only from the fresh calculation stamped with new Work revisions.
 */
import { designLayers, ductsCoreReads, walkOwnerKey } from "@pe/ducts-host";
import { host as ductSystemsHost } from "@pe/ducts-host/product/duct-systems";
import { host as fansHost } from "@pe/ducts-host/product/fans";
import { FamiliesReader, type FamiliesReaderPorts } from "@pe/families-host";
import {
  bindWork,
  canonicalRouteInput,
  documentKeySchema,
  historyListSchema,
  historyPointSchema,
  recordedWorkSchema,
  subjectCode,
  uniqueIdSchema,
  type AppliedFilter,
  type DocumentBasisRef,
  type HistoryPoint,
} from "@pe/host-contracts/agent";
import { nativeResponseSchema } from "@pe/host-contracts/decoders";
import {
  DUCT_UNIT_KINDS,
  FAN_BLOCKER_KINDS,
  type DuctsSnapshotWalk,
  type RevitMatrixLoadedFamilies,
} from "@pe/host-contracts/generated";
import { nativeRequestSchema } from "@pe/host-contracts/native-schemas";
import { BridgeWireFields } from "@pe/host-contracts/pe-revit-contract";
import {
  CheckpointHistory,
  HeavyReadCache,
  hostCoreLayer,
  ReadDoor,
  RequestIdentity,
  RevitFleet,
  RevitTransport,
  WorkWrite,
  writer,
  type FleetDocument,
  type RevitSessionRef,
} from "@pe/host-core";
import { heavyReadCacheLayer } from "@pe/host-core/cache";
import { workInput } from "@pe/host-core/selection";
import { HomeFiles } from "@pe/host-internal/home-files";
import { Context, Effect, Layer, Option, Queue, Stream } from "effect";
import { HttpRouter } from "effect/http";
import { describe, expect } from "vite-plus/test";
import { z } from "zod";
import { createInMemoryTestLayer } from "../../../packages/host-core/tests/in-memory-layer.ts";
import { fence, session } from "../../../packages/host-core/tests/journal-harness.ts";
import { adaptiveWork } from "../src/adaptive-work.ts";
import { fleetRosterRow } from "../src/fleet-helpers.ts";
import { makeFamiliesHeavyStore } from "../src/heavy-read-stores.ts";
import { historyRoutes } from "../src/reads/history-routes.ts";
import { effectTest } from "./effect-test.ts";

const DOC = documentKeySchema.parse("project:file:j7-chadds");
const SOURCE = documentKeySchema.parse("project:file:j7-central");
const WORK_FANS = bindWork("fans", DOC);
const WORK_DUCT_SYSTEMS = bindWork("duct-systems", DOC);
const WORK_FAMILIES = bindWork("families", DOC);
type DuctSnapshot = DuctsSnapshotWalk.Res.Response;

const FAN_UID = uniqueIdSchema.parse("6d52156a-3876-4d76-b641-341454252f26-00000064");
const TERMINAL_UID = uniqueIdSchema.parse("6d52156a-3876-4d76-b641-341454252f26-00000004");
const RETURN_UID = "6d52156a-3876-4d76-b641-341454252f26-00000006";
const SUPPLY_DUCT_UID = "6d52156a-3876-4d76-b641-341454252f26-00000001";
const RETURN_DUCT_UID = "6d52156a-3876-4d76-b641-341454252f26-00000005";
const TERMINAL_SUBJECT = subjectCode({ keyKind: "UniqueId", key: TERMINAL_UID });
const OWNER = RequestIdentity.of({
  requestId: "j7-proof",
  caller: { kind: "human", via: "local" },
  readOnly: false,
});

const savedAt = (pointId: string) => ({
  document: DOC,
  target: { kind: "point" as const, id: pointId },
  origin: { kind: "observed" as const },
  intent: "saved" as const,
});

/**
 * Real straight-run duct network (FC-20 unit 100 -> 40 ft 8" round supply duct -> Sauna 228 terminal 4,
 * plus a second return port 1 -> 20 ft 10" round return duct -> return grille 6 with 400 CFM).
 * Terminal 4 intentionally carries NO Revit flow parameter so airflow is a real required Work input.
 */
function buildDuctNetworkSnapshot(opts?: {
  supplyDiameterIn?: number;
  supplyLengthFt?: number;
  revitTerminalFlowCfm?: number | null;
}): DuctSnapshot {
  const diameterIn = opts?.supplyDiameterIn ?? 8;
  const lengthFt = opts?.supplyLengthFt ?? 40;
  const terminal4Flow = opts?.revitTerminalFlowCfm ?? null;

  return nativeResponseSchema("ducts.snapshot.walk").parse({
    document: {
      networkBasedCalculations: false,
      title: "J7 Chadds Spa Wing",
      readAt: "2026-12-17T12:00:00Z",
      elapsedMs: 3,
    },
    coordinateEncoding: "native-double",
    vocabulary: {
      unitKinds: [...DUCT_UNIT_KINDS],
      blockerKinds: [...FAN_BLOCKER_KINDS],
    },
    levels: [{ id: 30, name: "Lower Level", elevationFt: 0 }],
    groups: [
      {
        id: "g1",
        rootIds: [100],
        classifications: ["Supply Air"],
        systemNames: ["SA-20"],
        terminalCount: 1,
        elementCount: 3,
        loops: 0,
        issueIds: [],
      },
      {
        id: "g2",
        rootIds: [100],
        classifications: ["Return Air"],
        systemNames: ["RA-20"],
        terminalCount: 1,
        elementCount: 3,
        loops: 0,
        issueIds: [],
      },
    ],
    nodes: [
      {
        id: 100,
        uniqueId: FAN_UID,
        kind: "equipment",
        family: "Fan Coil Unit",
        type: "MSVT18",
        category: "Mechanical Equipment",
        point: [0, 0, 10],
        levelId: 30,
        groupId: null,
        systemName: null,
        reason: "walked",
        connectors: [
          {
            index: 0,
            kind: "end",
            point: [1, 0, 10],
            shape: "round",
            size: `${diameterIn} in`,
            diameterIn,
            direction: "out",
            classification: "Supply Air",
            connectedTo: { elementId: 1, connector: 0 },
          },
          {
            index: 1,
            kind: "end",
            point: [-1, 0, 10],
            shape: "round",
            size: "10 in",
            diameterIn: 10,
            direction: "in",
            classification: "Return Air",
            connectedTo: { elementId: 5, connector: 0 },
          },
        ],
        facts: [
          { key: "mark", text: "FC-20", unit: "", provenance: "revit-reported" },
          { key: "ratedEsp", value: 0.5, unit: "in-wg", provenance: "revit-reported" },
        ],
      },
      {
        id: 4,
        uniqueId: TERMINAL_UID,
        kind: "terminal",
        family: "Supply Diffuser",
        type: "8x8 Plaque",
        category: "Air Terminals",
        flowParameter: terminal4Flow == null ? null : "PE_M_Grd_AirFlow",
        point: [lengthFt + 1, 0, 10],
        levelId: 30,
        groupId: "g1",
        systemName: "SA-20",
        reason: "walked",
        connectors: [
          {
            index: 0,
            kind: "end",
            point: [lengthFt + 1, 0, 10],
            shape: "round",
            size: `${diameterIn} in`,
            diameterIn,
            direction: "in",
            classification: "Supply Air",
            flowCfm: terminal4Flow,
            connectedTo: { elementId: 1, connector: 1 },
          },
        ],
        facts: [
          { key: "mark", text: "SAUNA-228", unit: "", provenance: "revit-reported" },
          ...(terminal4Flow == null
            ? []
            : [
                {
                  key: "terminalFlow",
                  value: terminal4Flow,
                  unit: "cfm",
                  provenance: "revit-reported",
                },
              ]),
        ],
      },
      {
        id: 6,
        uniqueId: RETURN_UID,
        kind: "terminal",
        family: "Return Grille",
        type: "12x12 Louver",
        category: "Air Terminals",
        flowParameter: "PE_M_Grd_AirFlow",
        point: [-21, 0, 10],
        levelId: 30,
        groupId: "g2",
        systemName: "RA-20",
        reason: "walked",
        connectors: [
          {
            index: 0,
            kind: "end",
            point: [-21, 0, 10],
            shape: "round",
            size: "10 in",
            diameterIn: 10,
            direction: "out",
            classification: "Return Air",
            flowCfm: 400,
            connectedTo: { elementId: 5, connector: 1 },
          },
        ],
        facts: [
          { key: "mark", text: "RET-226", unit: "", provenance: "revit-reported" },
          { key: "terminalFlow", value: 400, unit: "cfm", provenance: "revit-reported" },
        ],
      },
    ],
    segments: [
      {
        id: 1,
        uniqueId: SUPPLY_DUCT_UID,
        kind: "duct",
        curveKind: "line",
        shape: "round",
        size: `${diameterIn} in`,
        diameterIn,
        lengthFt,
        polyline: [
          [1, 0, 10],
          [lengthFt + 1, 0, 10],
        ],
        roughness: { valueFt: 0.0003, provenance: "revit-default" },
        revit: {},
        levelId: 30,
        groupId: "g1",
        systemName: "SA-20",
        reason: "walked",
        connectors: [
          {
            index: 0,
            kind: "end",
            point: [1, 0, 10],
            shape: "round",
            size: `${diameterIn} in`,
            diameterIn,
            direction: "in",
            classification: "Supply Air",
            connectedTo: { elementId: 100, connector: 0 },
          },
          {
            index: 1,
            kind: "end",
            point: [lengthFt + 1, 0, 10],
            shape: "round",
            size: `${diameterIn} in`,
            diameterIn,
            direction: "out",
            classification: "Supply Air",
            connectedTo: { elementId: 4, connector: 0 },
          },
        ],
      },
      {
        id: 5,
        uniqueId: RETURN_DUCT_UID,
        kind: "duct",
        curveKind: "line",
        shape: "round",
        size: "10 in",
        diameterIn: 10,
        lengthFt: 20,
        polyline: [
          [-1, 0, 10],
          [-21, 0, 10],
        ],
        roughness: { valueFt: 0.0003, provenance: "revit-default" },
        revit: {},
        levelId: 30,
        groupId: "g2",
        systemName: "RA-20",
        reason: "walked",
        connectors: [
          {
            index: 0,
            kind: "end",
            point: [-1, 0, 10],
            shape: "round",
            size: "10 in",
            diameterIn: 10,
            direction: "out",
            classification: "Return Air",
            connectedTo: { elementId: 100, connector: 1 },
          },
          {
            index: 1,
            kind: "end",
            point: [-21, 0, 10],
            shape: "round",
            size: "10 in",
            diameterIn: 10,
            direction: "in",
            classification: "Return Air",
            connectedTo: { elementId: 6, connector: 0 },
          },
        ],
      },
    ],
    flows: [],
    issues: [],
    layers: [],
    systems: [
      {
        id: 900,
        name: "SA-20",
        classification: "Supply Air",
        baseEquipmentId: 100,
        criticalPath: [],
        sections: [],
      },
      {
        id: 901,
        name: "RA-20",
        classification: "Return Air",
        baseEquipmentId: 100,
        criticalPath: [],
        sections: [],
      },
    ],
    slots: {
      terminalFlow: "PE_M_Grd_AirFlow",
      fanFlow: "PE_M_Fan_AirFlow",
      terminalDrop: "PE_M_Grd_PressureDrop",
      requiredEsp: "PE_M_Fan_ExternalStaticPressure",
      ratedEsp: "PE_M_Fan_RatedStaticPressure",
      componentDrop: "PE_M_Accessory_PressureDrop",
      fittingCoefficient: "Pe_C",
    },
    reach: { complete: true, unreadPeers: [] },
    walk: {
      startId: 100,
      hops: 2,
      elementsReached: 5,
      openEnds: 0,
      candidates: [],
      truncated: false,
      elapsedMs: 2,
      unreadPeers: [],
    },
  });
}

type EditKind = "entrant-generic" | "unrelated-box" | "relevant-duct-type" | "opaque-rollback";

interface CounterSnapshot {
  validations: number;
  rosterExtractions: number;
  fromExtractions: number;
  systemsExtractions: number;
  idsExtractions: number;
  totalExtractions: number;
  tables: number;
}

const bootJ7Host = (initialSnapshot?: DuctSnapshot) =>
  Effect.gen(function* () {
    let rev = 1;
    let seq = 1;
    let snapshotData = initialSnapshot ?? buildDuctNetworkSnapshot();
    const editLog: Array<{ readonly revision: number; readonly kind: EditKind }> = [];
    const counters = {
      validations: 0,
      rosterExtractions: 0,
      fromExtractions: 0,
      systemsExtractions: 0,
      idsExtractions: 0,
      tables: 0,
    };

    const basisAt = (revision: number): DocumentBasisRef => ({
      key: DOC,
      source: SOURCE,
      fence,
      revision,
    });

    const events = yield* Queue.bounded<string>(16);
    const publishDoc = () => {
      seq += 1;
      return Queue.offer(
        events,
        JSON.stringify({
          event: "snapshot",
          incarnationId: fence.incarnationId,
          seq,
          documents: [
            {
              key: DOC,
              source: SOURCE,
              fence,
              openId: fence.openId,
              title: "J7 Chadds Spa Wing",
              isActive: true,
              changeRevision: rev,
            },
          ],
        }),
      );
    };
    yield* publishDoc();

    const transport = Layer.succeed(RevitTransport, {
      roster: Stream.make({ sessions: [session("j7")], complete: true }).pipe(
        Stream.concat(Stream.never),
      ),
      events: () => Stream.fromQueue(events),
      exchange: (_, request) =>
        Effect.sync(() => {
          const envelope = JSON.parse(request.body!);
          const op = envelope[BridgeWireFields.Key] as string;
          const input = envelope[BridgeWireFields.Body];
          let result: unknown;

          switch (op) {
            case "ducts.snapshot.roster": {
              counters.rosterExtractions += 1;
              result = {
                ...snapshotData,
                groups: [],
                segments: [],
                reach: null,
                walk: null,
                slots: { ...snapshotData.slots, ...input.slots },
              };
              break;
            }
            case "ducts.snapshot.walk": {
              const kind = input.selector?.kind as string;
              if (kind === "from") {
                counters.fromExtractions += 1;
                result = {
                  ...snapshotData,
                  reach: null,
                  walk: {
                    ...snapshotData.walk!,
                    startId: input.selector.unitId,
                  },
                };
              } else if (kind === "systems") {
                counters.systemsExtractions += 1;
                const wanted = z.array(z.number()).parse(input.selector.systemIds);
                const systems = snapshotData.systems.filter((s) => wanted.includes(s.id));
                const systemNames = new Set(systems.map((s) => s.name));
                result = {
                  ...snapshotData,
                  systems,
                  groups: snapshotData.groups.filter((g) =>
                    g.systemNames.some((name) => systemNames.has(name)),
                  ),
                  segments: snapshotData.segments.filter(
                    (s) => s.systemName && systemNames.has(s.systemName),
                  ),
                  nodes: snapshotData.nodes.filter(
                    (n) =>
                      n.kind === "equipment" || (n.systemName && systemNames.has(n.systemName)),
                  ),
                  walk: null,
                  reach: { complete: true, unreadPeers: [] },
                };
              } else if (kind === "ids") {
                counters.idsExtractions += 1;
                const ids = new Set(z.array(z.number()).parse(input.selector.ids));
                result = {
                  ...snapshotData,
                  nodes: snapshotData.nodes.filter((n) => ids.has(n.id)),
                  segments: snapshotData.segments.filter((s) => ids.has(s.id)),
                  walk: null,
                  reach: null,
                };
              } else {
                throw Error(`Unexpected selector kind: ${kind}`);
              }
              break;
            }
            case "ducts.tables": {
              counters.tables += 1;
              result = { folder: "/ashrae", tables: {}, missing: [], unsupported: {} };
              break;
            }
            case "revit.context.document-changes": {
              counters.validations += 1;
              const parsed = nativeRequestSchema("revit.context.document-changes").parse(input);
              const since = parsed.since;
              const domain = parsed.domain ?? "Any";
              const current = basisAt(rev);
              const span = { before: since, after: current };

              if (
                since.key !== current.key ||
                since.source !== current.source ||
                canonicalRouteInput(since.fence) !== canonicalRouteInput(current.fence) ||
                since.revision > current.revision
              ) {
                result = {
                  unchanged: false,
                  verdict: "Unknown",
                  span,
                  reason: "The edit history since the prior reading is incomplete.",
                };
              } else if (since.revision === current.revision) {
                result = { unchanged: true, verdict: "Unaffected", span, reason: null };
              } else {
                const edits = editLog.filter((e) => e.revision > since.revision);
                if (edits.some((e) => e.kind === "opaque-rollback")) {
                  result = {
                    unchanged: false,
                    verdict: "Unknown",
                    span,
                    reason: "An edit named no elements or was incomplete.",
                  };
                } else if (domain === "Ducts") {
                  const relevant = edits.some((e) => e.kind === "relevant-duct-type");
                  result = {
                    unchanged: false,
                    verdict: relevant ? "Affected" : "Unaffected",
                    span,
                    reason: relevant ? "A ductwork or HVAC element changed." : null,
                  };
                } else {
                  result = {
                    unchanged: false,
                    verdict: "Affected",
                    span,
                    reason: "The document changed.",
                  };
                }
              }
              break;
            }
            default:
              throw Error(`Unexpected native op: ${op}`);
          }

          return {
            status: 200,
            body: new TextEncoder().encode(
              JSON.stringify({
                requestId: envelope[BridgeWireFields.RequestId],
                key: op,
                verdict: "ok",
                result,
              }),
            ),
          };
        }),
    });

    const ctx = yield* Layer.build(
      hostCoreLayer({
        reads: [
          ...ductSystemsHost.reads,
          ...fansHost.reads,
          ductsCoreReads.snapshot,
          ductsCoreReads.catalogs,
          designLayers,
        ],
      }).pipe(
        Layer.provideMerge(Layer.merge(createInMemoryTestLayer().layer, transport)),
        Layer.provideMerge(HomeFiles.layer()),
      ),
    );

    const fleet = Context.get(ctx, RevitFleet);
    const waitRev = (targetRev: number) =>
      Stream.runHead(
        fleet.events.pipe(
          Stream.filter(
            (e) =>
              e.type === "roster" &&
              e.roster.documents.some(
                (d) => d.act.key === DOC && !!d.connection && d.changeRevision === targetRev,
              ),
          ),
        ),
      );
    yield* waitRev(1);

    const door = Context.get(ctx, ReadDoor);
    const workWrite = Context.get(ctx, WorkWrite);
    const history = Context.get(ctx, CheckpointHistory);
    const cache = Context.get(ctx, HeavyReadCache);
    const by = yield* writer(OWNER).pipe(Effect.provide(ctx));

    const identity = HttpRouter.middleware<{ provides: RequestIdentity }>()(
      (handler) => Effect.provideService(handler, RequestIdentity, OWNER),
      { global: true },
    );
    const { handler: historyHttp, dispose: disposeHistoryHttp } = HttpRouter.toWebHandler(
      historyRoutes(history).pipe(
        Layer.provide(identity),
        Layer.provide(Layer.succeedContext(ctx)),
      ),
    );
    yield* Effect.addFinalizer(() => Effect.promise(disposeHistoryHttp));

    const historyAtResponseSchema = z.object({
      point: historyPointSchema,
      work: z.array(recordedWorkSchema),
      gaps: z.array(z.unknown()),
    });

    const captureHistoryPoint = (): Effect.Effect<HistoryPoint> =>
      Effect.promise(async () => {
        const res = await historyHttp(
          new Request("http://pe.test/pe/history", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ kind: "captured", document: DOC }),
          }),
          ctx as never,
        );
        const body = await res.json();
        expect(res.status, JSON.stringify(body)).toBe(200);
        return historyPointSchema.parse(body);
      });

    const historyAt = (pointId: string) =>
      Effect.promise(async () => {
        const res = await historyHttp(
          new Request(`http://pe.test/pe/history?at=${encodeURIComponent(pointId)}`),
          ctx as never,
        );
        const body = await res.json();
        expect(res.status, JSON.stringify(body)).toBe(200);
        return historyAtResponseSchema.parse(body);
      });

    const historyList = () =>
      Effect.promise(async () => {
        const res = await historyHttp(
          new Request(`http://pe.test/pe/history?document=${encodeURIComponent(DOC)}`),
          ctx as never,
        );
        const body = await res.json();
        expect(res.status, JSON.stringify(body)).toBe(200);
        return historyListSchema.parse(body);
      });

    const applyEdit = (kind: EditKind, mutateSnapshot?: (prev: DuctSnapshot) => DuctSnapshot) =>
      Effect.gen(function* () {
        rev += 1;
        editLog.push({ revision: rev, kind });
        if (mutateSnapshot) snapshotData = mutateSnapshot(snapshotData);
        yield* publishDoc();
        yield* waitRev(rev);
        return basisAt(rev);
      });

    const snapshotCounters = (): CounterSnapshot => ({
      ...counters,
      totalExtractions:
        counters.rosterExtractions +
        counters.fromExtractions +
        counters.systemsExtractions +
        counters.idsExtractions,
    });

    const read = <T = unknown>(
      readKey: string,
      args: unknown,
      selection?: ReturnType<typeof savedAt>,
    ) =>
      door
        .value({ read: readKey, args, ...(selection ? { selection } : {}) })
        .pipe(Effect.provideService(RequestIdentity, OWNER)) as Effect.Effect<
        { value: T; evaluation: string; deps: string[] },
        unknown
      >;

    return {
      ctx,
      door,
      workWrite,
      history,
      captureHistoryPoint,
      historyAt,
      historyList,
      cache,
      by,
      read,
      applyEdit,
      snapshotCounters,
      basisAt,
      currentRev: () => rev,
      currentSnapshot: () => snapshotData,
    };
  });

describe("J7 · One edit, different answers & single walk-acquisition owner", () => {
  effectTest(
    "Proof 1: One GenericModel entrant edit invalidates route while Families definitions survive and Ducts stays Unaffected on the same SDK span",
    () =>
      Effect.gen(function* () {
        const ductsHost = yield* bootJ7Host();

        // Also wire a real FamiliesReader over `:memory:` SQLite reading the SAME document edit log.
        const SESSION: RevitSessionRef = {
          sessionId: "j7",
          sdkSessionId: "sdk-j7",
          year: 2026,
          buildStamp: null,
          process: { id: 99, startUtcUnixMs: 1000, instanceId: fence.incarnationId },
          selector: { lane: null, serviceName: null, sourceRoot: null, installedRoot: null },
        };
        const FILTER: AppliedFilter = {
          categoryNames: ["Generic Models", "Mechanical Equipment"],
          familyNames: [],
          placementScope: "AllLoaded",
        };
        const familyLog: Array<{
          revision: number;
          verdict: "Unaffected" | "Counts" | "Authored" | "Unknown";
          familyIds: number[];
        }> = [];
        const shadowFamilies = new Set<number>();
        const placed = new Map([
          [1, 0],
          [2, 1],
        ]);
        const authoredVersion = new Map([
          [1, 1],
          [2, 1],
        ]);
        const familiesPhases: string[] = [];

        const famFleet = RevitFleet.of({
          roster: Effect.sync(() => ({
            sessions: [SESSION],
            documents: [
              {
                sessionId: SESSION.sessionId,
                act: { key: DOC, fence },
                title: "J7 Chadds Spa Wing",
                isActive: true,
                changeRevision: ductsHost.currentRev(),
                source: SOURCE,
                connection: "conn-j7",
              } satisfies FleetDocument,
            ],
            complete: true,
          })),
          events: Stream.empty,
          dispatch: () => Effect.die(Error("unused")),
          opState: () => Effect.die(Error("unused")),
          cancel: () => Effect.void,
        });

        const rank = { Unaffected: 0, Counts: 1, Authored: 2, Unknown: 3 } as const;
        const snapshotOf = (
          familyId: number,
        ): RevitMatrixLoadedFamilies.Res.AuthoredFamilySnapshot => ({
          familyId,
          familyUniqueId: `fam-uid-${familyId}`,
          familyName: familyId === 1 ? "Entrant Box" : "Fan Coil Unit",
          categoryName: familyId === 1 ? "Generic Models" : "Mechanical Equipment",
          versionGuid: null,
          typeNames: [`Type v${authoredVersion.get(familyId)}`],
          authoredParameters: [],
          issues: [],
          isPartial: false,
        });

        const ports: FamiliesReaderPorts = {
          store: makeFamiliesHeavyStore,
          documentRow: fleetRosterRow,
          readNative: (_fleet, _target, _key, input) =>
            Effect.sync(() => {
              familiesPhases.push(input.phase ?? "Matrix");
              const curRev = ductsHost.currentRev();
              if (input.phase === "Check") {
                const since = input.since!;
                const relevantEdits = familyLog.filter((e) => e.revision > since.revision);
                const verdict = relevantEdits.reduce<
                  "Unaffected" | "Counts" | "Authored" | "Unknown"
                >((worst, e) => (rank[e.verdict] > rank[worst] ? e.verdict : worst), "Unaffected");
                return {
                  families: [],
                  issues: [],
                  relevance: {
                    verdict,
                    familyIds:
                      verdict === "Authored" ? relevantEdits.flatMap((e) => e.familyIds) : [],
                    span: { before: since, after: ductsHost.basisAt(curRev) },
                    reason: verdict === "Unknown" ? "An edit named no elements." : null,
                  },
                } as RevitMatrixLoadedFamilies.Res.Response;
              }
              if (input.phase === "Prepare") {
                return {
                  families: [],
                  authoredSnapshots: [...shadowFamilies].map(snapshotOf),
                  issues: [],
                  source: {
                    families: [1, 2].map((familyId) => ({
                      familyId,
                      familyUniqueId: `fam-uid-${familyId}`,
                      familyName: familyId === 1 ? "Entrant Box" : "Fan Coil Unit",
                      categoryName: familyId === 1 ? "Generic Models" : "Mechanical Equipment",
                      typeCount: 1,
                      placedInstanceCount: placed.get(familyId)!,
                      types: [],
                    })),
                    revitVersion: "2026",
                    version: "saved",
                    copyPath: null,
                    copyRefusal: "unsaved",
                  },
                };
              }
              if (input.phase === "Extract") {
                shadowFamilies.add(input.familyId!);
                return {
                  families: [],
                  authoredSnapshots: [snapshotOf(input.familyId!)],
                  issues: [],
                  elapsedMs: 1,
                };
              }
              const families = (input.snapshots ?? []).map(({ authoredParameters, ...r }) => ({
                ...r,
                parameters: authoredParameters,
                placedInstanceCount: placed.get(r.familyId)!,
                scheduleNames: [],
              }));
              return {
                families,
                issues: [],
                page: {
                  totalCount: families.length,
                  returnedCount: families.length,
                  isTruncated: false,
                },
              };
            }),
          workerDocument: () => Effect.succeed(undefined),
          sdk: () => Effect.fail(Error("no revit")),
          workerLaunch: { snapshot: false },
          scratch: () => Promise.reject(Error("no scratch")),
          canStartWorker: () => false,
          schedule: adaptiveWork,
          costs: { read: Effect.succeed(undefined), update: () => Effect.void },
        };

        const famMem = createInMemoryTestLayer();
        const famCtx = yield* Layer.build(
          FamiliesReader.layer(Effect.succeed(ports)).pipe(
            Layer.provideMerge(heavyReadCacheLayer),
            Layer.provideMerge(Layer.succeed(RevitFleet, famFleet)),
            Layer.provideMerge(famMem.layer),
          ),
        );
        const familiesReader = Context.get(famCtx, FamiliesReader);
        const readFamilies = () =>
          Effect.promise(() => {
            familiesPhases.length = 0;
            return familiesReader.read({
              readId: crypto.randomUUID(),
              work: WORK_FAMILIES,
              document: DOC,
              selection: { key: DOC, fence },
              filter: FILTER,
            });
          });

        // Initial cold reads at rev 1 across Families and Ducts/Fans.
        const fam1 = yield* readFamilies();
        expect(fam1.phases).toEqual({ check: 1, prepare: 1, extract: 2, matrix: 1 });
        expect(fam1.result.families.find((f) => f.familyId === 1)?.placedInstanceCount).toBe(0);

        yield* ductsHost.read("ducts.network", { target: DOC, system: ["SA-20"] });
        const afterCold = ductsHost.snapshotCounters();
        expect(afterCold.rosterExtractions).toBe(1);
        expect(afterCold.systemsExtractions).toBe(1);

        // Edit 1 (rev 1 -> rev 2): Place a GenericModel family instance inside an empty Space route.
        // - Space route invalidates (Entrant, verified in portable + R25 proofs).
        // - Families updates placed instance count WITHOUT re-extracting authored family definitions!
        // - Ducts validates on the exact same DocumentChangeSpan and reuses with ZERO re-extraction!
        const rev2 = yield* ductsHost.applyEdit("entrant-generic");
        placed.set(1, 1);
        familyLog.push({ revision: 2, verdict: "Counts", familyIds: [] });

        const fam2 = yield* readFamilies();
        expect(fam2.phases).toEqual({ check: 2, prepare: 1, extract: 0, matrix: 1 });
        expect(fam2.result.families.find((f) => f.familyId === 1)?.placedInstanceCount).toBe(1);
        expect(fam2.result.families.find((f) => f.familyId === 2)?.typeNames).toEqual(["Type v1"]);

        const net2 = yield* ductsHost.read<{
          reuse?: {
            from: DocumentBasisRef;
            through?: { before: DocumentBasisRef; after: DocumentBasisRef };
            verdict?: string;
          };
        }>("ducts.network", { target: DOC, system: ["SA-20"] });
        const afterEntrant = ductsHost.snapshotCounters();
        expect(afterEntrant.totalExtractions).toBe(afterCold.totalExtractions);
        expect(afterEntrant.validations).toBeGreaterThan(afterCold.validations);
        expect(net2.value.reuse).toEqual({
          from: ductsHost.basisAt(1),
          through: { before: ductsHost.basisAt(1), after: rev2 },
          verdict: "Unaffected",
        });

        // Edit 2 (rev 2 -> rev 3): Relevant mechanical equipment type change.
        // - Families evicts ONLY family 2 (extract: 1; family 1 stays in shadow!).
        // - Ducts sees Affected and forces fresh walk extraction!
        yield* ductsHost.applyEdit("relevant-duct-type");
        shadowFamilies.delete(2);
        authoredVersion.set(2, 2);
        familyLog.push({ revision: 3, verdict: "Authored", familyIds: [2] });

        const fam3 = yield* readFamilies();
        expect(fam3.phases).toEqual({ check: 2, prepare: 1, extract: 1, matrix: 1 });
        expect(fam3.result.families.find((f) => f.familyId === 2)?.typeNames).toEqual(["Type v2"]);

        yield* ductsHost.read("ducts.network", { target: DOC, system: ["SA-20"] });
        const afterRelevant = ductsHost.snapshotCounters();
        expect(afterRelevant.totalExtractions).toBeGreaterThan(afterEntrant.totalExtractions);
      }),
  );

  effectTest(
    "Proof 2: Fans & Ducts share ONE walk-acquisition owner with separate validation/extraction counters, unrelated-edit reuse, relevant/opaque invalidation, and exact fresh parity",
    () =>
      Effect.gen(function* () {
        // Seed terminal 4 with 400 CFM in Revit so both Fans and Ducts price identically out of the box.
        const initial = buildDuctNetworkSnapshot({ revitTerminalFlowCfm: 400 });
        const host = yield* bootJ7Host(initial);

        // Verify walkOwnerKey normalizes default tolerances (3 in / 36 in) identically across callers!
        expect(walkOwnerKey({ selector: { kind: "from", unitId: 100 } })).toBe(
          walkOwnerKey({
            selector: { kind: "from", unitId: 100, autoJoinGapIn: 3, candidateBoxIn: 36 },
          }),
        );

        // 1. Fans reads unit 100 first -> extracts roster ONCE and from-walk ONCE.
        const fanOverview1 = yield* host.read<{
          fan: { flowCfm: number | null };
          totals: { requiredEspInWg: number | null };
          claim: { kind: string };
          basis: string;
        }>("fans.calc-detail", {
          target: DOC,
          mode: "fan",
          unitId: 100,
          portIndex: 0,
        });
        expect(fanOverview1.value.claim.kind).toBe("complete");
        expect(fanOverview1.value.fan.flowCfm).toBe(400);
        expect(fanOverview1.value.totals.requiredEspInWg).toBeGreaterThan(0.03);
        const c1 = host.snapshotCounters();
        expect(c1.rosterExtractions).toBe(1);
        expect(c1.fromExtractions).toBe(1);

        // 2. Duct Systems reads the SAME fan port -> shares BOTH roster AND from-walk (ZERO duplicate from-extraction!).
        const ductsNet1 = yield* host.read<{
          systemReads: { completed: number[]; missing: number[] };
          systems: Array<{ id: number; name: string }>;
        }>("ducts.network", {
          target: DOC,
          system: [],
          fan: { uniqueId: FAN_UID, portIndex: 0 },
        });
        expect(ductsNet1.value.systemReads.completed).toEqual([900]);
        const c2 = host.snapshotCounters();
        expect(c2.rosterExtractions).toBe(1);
        expect(c2.fromExtractions).toBe(1); // ZERO duplicate walk extraction between Fans and Ducts!
        expect(c2.systemsExtractions).toBe(1);
        expect(c2.validations).toBeGreaterThan(c1.validations);

        // 3. Duct Systems pricing + second Fans calc read -> ZERO new extractions across BOTH products!
        const ductsPricing1 = yield* host.read<{
          calcs: Array<{ totals: { requiredEspInWg: number | null }; fan: { unitId: number } }>;
        }>("ducts.pricing", {
          target: DOC,
          system: ["SA-20"],
        });
        const fanOverview2 = yield* host.read<typeof fanOverview1.value>("fans.calc-detail", {
          target: DOC,
          mode: "fan",
          unitId: 100,
          portIndex: 0,
        });
        const c3 = host.snapshotCounters();
        expect(c3.totalExtractions).toBe(c2.totalExtractions);
        expect(c3.validations).toBeGreaterThan(c2.validations);
        expect(fanOverview2.value.totals.requiredEspInWg).toBe(
          fanOverview1.value.totals.requiredEspInWg,
        );

        // 4. Unrelated edit (non-MEP wall/box, rev 1 -> rev 2):
        // Validation runs (validations > 0) and avoids re-extraction (extractions === 0)!
        yield* host.applyEdit("unrelated-box");
        const fanAfterUnrelated = yield* host.read<typeof fanOverview1.value>("fans.calc-detail", {
          target: DOC,
          mode: "fan",
          unitId: 100,
          portIndex: 0,
        });
        const ductsAfterUnrelated = yield* host.read<typeof ductsNet1.value>("ducts.network", {
          target: DOC,
          system: [],
          fan: { uniqueId: FAN_UID, portIndex: 0 },
        });
        const c4 = host.snapshotCounters();
        expect(c4.totalExtractions).toBe(c3.totalExtractions); // ZERO re-extraction!
        expect(c4.validations).toBeGreaterThan(c3.validations); // Validation ran!
        expect(fanAfterUnrelated.value.totals.requiredEspInWg).toBe(
          fanOverview1.value.totals.requiredEspInWg,
        );
        expect(ductsAfterUnrelated.value.systemReads.completed).toEqual([900]);

        // 5. Relevant type/element change (smaller 6" supply duct, rev 2 -> rev 3):
        // Forces fresh extraction (extractions increments) and updates calculated ESP!
        const shrunkSnapshot = buildDuctNetworkSnapshot({
          supplyDiameterIn: 6,
          revitTerminalFlowCfm: 400,
        });
        yield* host.applyEdit("relevant-duct-type", () => shrunkSnapshot);
        const fanAfterTypeChange = yield* host.read<typeof fanOverview1.value>("fans.calc-detail", {
          target: DOC,
          mode: "fan",
          unitId: 100,
          portIndex: 0,
        });
        const ductsPricingAfterTypeChange = yield* host.read<typeof ductsPricing1.value>(
          "ducts.pricing",
          { target: DOC, system: ["SA-20"] },
        );
        const c5 = host.snapshotCounters();
        expect(c5.fromExtractions).toBe(c4.fromExtractions + 1);
        expect(c5.rosterExtractions).toBe(c4.rosterExtractions + 1);
        expect(c5.systemsExtractions).toBe(c4.systemsExtractions + 1);
        expect(fanAfterTypeChange.value.totals.requiredEspInWg!).toBeGreaterThan(
          fanOverview1.value.totals.requiredEspInWg!,
        );

        // 6. Missing/opaque interval (empty transaction-group rollback, rev 3 -> rev 4):
        // MUST force a fresh extraction (extractions increments) — never trust stale cache on Unknown!
        yield* host.applyEdit("opaque-rollback");
        const fanAfterOpaque = yield* host.read<typeof fanOverview1.value>("fans.calc-detail", {
          target: DOC,
          mode: "fan",
          unitId: 100,
          portIndex: 0,
        });
        const c6 = host.snapshotCounters();
        expect(c6.fromExtractions).toBe(c5.fromExtractions + 1);
        expect(c6.rosterExtractions).toBe(c5.rosterExtractions + 1);

        // 7. Also verify `fans.calc` (which invokes both openFan and ids geometry walk) reuses the
        // shared walk and matches a completely fresh cold host verbatim across Fans, Ducts, and Schedule!
        const fanSubject = subjectCode({ keyKind: "UniqueId", key: FAN_UID, sub: { port: 0 } });
        const warmFansCalc = yield* host.read<{
          open: { overview: { totals: unknown; fan: unknown } } | null;
          calcSnapshot: { nodes?: Array<{ id: number; uniqueId: string }> };
        }>("fans.calc", { target: DOC, fan: [fanSubject] });
        const afterFirstFansCalc = host.snapshotCounters();
        // `from` walk and `roster` were ALREADY extracted above -> ZERO new `from` or `roster` extractions!
        expect(afterFirstFansCalc.fromExtractions).toBe(c6.fromExtractions);
        expect(afterFirstFansCalc.rosterExtractions).toBe(c6.rosterExtractions);
        expect(afterFirstFansCalc.idsExtractions).toBe(1);

        // Repeat `fans.calc` -> ZERO new extractions of any kind (even `ids` is cached & validated!).
        yield* host.read("fans.calc", { target: DOC, fan: [fanSubject] });
        expect(host.snapshotCounters().totalExtractions).toBe(afterFirstFansCalc.totalExtractions);

        // Exact parity against a completely fresh cold host (zero prior cache) across Fans, Ducts,
        // and schedule-row projections of the same terminal/equipment subjects!
        const freshHost = yield* bootJ7Host(shrunkSnapshot);
        const freshFan = yield* freshHost.read<typeof fanOverview1.value>("fans.calc-detail", {
          target: DOC,
          mode: "fan",
          unitId: 100,
          portIndex: 0,
        });
        const freshFansCalc = yield* freshHost.read<typeof warmFansCalc.value>("fans.calc", {
          target: DOC,
          fan: [fanSubject],
        });
        const freshDuctsPricing = yield* freshHost.read<typeof ductsPricing1.value>(
          "ducts.pricing",
          {
            target: DOC,
            system: ["SA-20"],
          },
        );
        expect(fanAfterOpaque.value.totals).toEqual(freshFan.value.totals);
        expect(fanAfterOpaque.value.fan).toEqual(freshFan.value.fan);
        expect(warmFansCalc.value.open?.overview.totals).toEqual(
          freshFansCalc.value.open?.overview.totals,
        );
        expect(ductsPricingAfterTypeChange.value.calcs.map((c) => c.totals)).toEqual(
          freshDuctsPricing.value.calcs.map((c) => c.totals),
        );
        // Schedule projection parity: compare cached schedule-table row (mark, flow, required ESP)
        // against a fresh reading of the same equipment/terminal subjects.
        const projectScheduleRow = (
          fan: { flowCfm: number | null },
          totals: { requiredEspInWg: number | null },
        ) => ({
          mark: "FC-20",
          terminalMark: "SAUNA-228",
          flowCfm: fan.flowCfm,
          requiredEspInWg: totals.requiredEspInWg,
        });
        expect(projectScheduleRow(fanAfterOpaque.value.fan, fanAfterOpaque.value.totals)).toEqual(
          projectScheduleRow(freshFan.value.fan, freshFan.value.totals),
        );
      }),
  );

  effectTest(
    "Proof 3: Mismatched fan calculation (400 CFM saved vs 999 CFM proposed, withheld input refusal, and fresh recalculation with zero geometry re-extraction)",
    () =>
      Effect.gen(function* () {
        // Terminal 4 (Sauna 228) carries NO Revit flow -> airflow is a real required input!
        const host = yield* bootJ7Host(buildDuctNetworkSnapshot({ revitTerminalFlowCfm: null }));
        const calcArgs = { target: DOC, mode: "fan" as const, unitId: 100, portIndex: 0 };

        // Step A: Stage 400 CFM in Fans Work (revision 1), run real fan calculation, seal Checkpoint 1.
        const work400 = {
          flows: {
            [TERMINAL_SUBJECT]: { edit: { value: 400, by: "human" as const } },
          },
        };
        yield* host.workWrite.put(WORK_FANS, { expectedRevision: 0, doc: work400 }, host.by);

        const calc400 = yield* host.read<{
          basis: string;
          claim: { kind: string };
          fan: { flowCfm: number | null };
          totals: { requiredEspInWg: number | null };
          blockers: Array<{ kind: string; elementId: number }>;
        }>("fans.calc-detail", calcArgs);
        const inputs400 = yield* host.read<{
          inputs: {
            terminals: Record<
              string,
              { cfm: { value: number | null; source: string; version: number | string | null } }
            >;
          };
        }>("fans.calc-detail", { ...calcArgs, detail: { kind: "inputs" } });

        expect(calc400.value.claim.kind).toBe("complete");
        expect(calc400.value.fan.flowCfm).toBe(400);
        expect(calc400.value.totals.requiredEspInWg).toBeGreaterThan(0.03);
        expect(inputs400.value.inputs.terminals["4"]?.cfm).toMatchObject({
          value: 400,
          source: "Work",
          version: 1,
        });
        const esp400 = calc400.value.totals.requiredEspInWg!;
        const afterCalc400 = host.snapshotCounters();
        expect(afterCalc400.fromExtractions).toBe(1);
        expect(afterCalc400.rosterExtractions).toBe(1);

        const calcBinding = (point: HistoryPoint) =>
          point.history.publications.find(
            (p) => p.read === "fans.calc-detail" && p.inputs === canonicalRouteInput(calcArgs),
          )!;
        const consumedWorkMap = (pub: {
          inputs: { work: ReadonlyArray<{ key: { route: string }; revision: number }> };
        }) => Object.fromEntries(pub.inputs.work.map((w) => [w.key.route, w.revision]));

        const p1 = yield* host.captureHistoryPoint();
        const atP1 = Option.getOrThrow(yield* host.history.at(p1.id));
        const pubP1 = atP1.publications.find(
          (p) => p.read === "fans.calc-detail" && p.argsKey === canonicalRouteInput(calcArgs),
        )!;
        expect(consumedWorkMap(pubP1)).toEqual({ "duct-systems": 0, fans: 1 });
        expect(atP1.work.map((w) => [w.key.route, w.revision])).toEqual([["fans", 1]]);

        // Through the real `/pe/history` route (POST, GET ?at=, GET ?document=), P1's saved 400 CFM
        // answer is `current`: `duct-systems` was never written (rev 0) and is absent from captured Work.
        expect(calcBinding(p1)).toMatchObject({ state: "current" });
        expect(calcBinding(p1).reason).toBeUndefined();
        const routeAtP1 = yield* host.historyAt(p1.id);
        expect(calcBinding(routeAtP1.point)).toMatchObject({ state: "current" });
        expect(calcBinding(routeAtP1.point).reason).toBeUndefined();
        const listedAtP1 = yield* host.historyList();
        expect(calcBinding(listedAtP1.points.find((p) => p.id === p1.id)!)).toMatchObject({
          state: "current",
        });

        // Step B: Propose 999 CFM airflow (Sauna 228 / J0 mismatch) in Fans Work (revision 2)
        // WITHOUT recalculating yet, and seal Checkpoint 2 through the real History route.
        const work999 = {
          flows: {
            [TERMINAL_SUBJECT]: { edit: { value: 999, by: "human" as const } },
          },
        };
        yield* host.workWrite.put(WORK_FANS, { expectedRevision: 1, doc: work999 }, host.by);
        const p2 = yield* host.captureHistoryPoint();
        const atP2 = Option.getOrThrow(yield* host.history.at(p2.id));
        const pubP2 = atP2.publications.find(
          (p) => p.read === "fans.calc-detail" && p.argsKey === canonicalRouteInput(calcArgs),
        )!;

        // Original 400 CFM calculation and inputs are preserved verbatim!
        const replayedAtP2 = yield* host.read<typeof calc400.value>(
          "fans.calc-detail",
          calcArgs,
          savedAt(p2.id),
        );
        expect(replayedAtP2.value).toEqual(calc400.value);
        expect(replayedAtP2.value.fan.flowCfm).toBe(400);
        expect(replayedAtP2.value.totals.requiredEspInWg).toBe(esp400);

        const consumedFansRef = pubP2.inputs.work.find((w) => w.key.route === "fans")!;
        expect(Option.getOrThrow(yield* host.history.consumedWork(consumedFansRef))).toEqual(
          work400,
        );
        const capturedFansAtP2 = atP2.work.find((w) => w.key.route === "fans")!;
        expect(capturedFansAtP2.doc).toEqual(work999);

        // Real `/pe/history` route explicitly flags 999 CFM proposed airflow as needing refresh,
        // blaming ONLY `fans` (rev 1 vs rev 2) and never the unwritten rev-0 `duct-systems` route!
        const routeAtP2 = yield* host.historyAt(p2.id);
        for (const binding of [calcBinding(p2), calcBinding(routeAtP2.point)]) {
          expect(binding.state).toBe("refresh-needed");
          expect(binding.reason).toContain("fans revision 1");
          expect(binding.reason).toContain("2");
          expect(binding.reason).not.toContain("duct-systems");
        }

        // Step C: Withhold the required airflow input (clear terminal 4 flow in Fans Work revision 3).
        // Geometry remains usable (ZERO new extractions!), while the calculation refuses to fabricate
        // a required ESP answer and keeps the prior 400 CFM historical only!
        yield* host.workWrite.put(WORK_FANS, { expectedRevision: 2, doc: { flows: {} } }, host.by);
        const calcWithheld = yield* host.read<typeof calc400.value>("fans.calc-detail", calcArgs);
        expect(calcWithheld.value.claim.kind).toBe("incomplete");
        expect(calcWithheld.value.totals.requiredEspInWg).toBeNull();
        expect(calcWithheld.value.blockers).toEqual(
          expect.arrayContaining([expect.objectContaining({ kind: "no-flow", elementId: 4 })]),
        );
        const afterWithheld = host.snapshotCounters();
        expect(afterWithheld.totalExtractions).toBe(afterCalc400.totalExtractions); // Unaffected geometry reused!
        expect(afterWithheld.validations).toBeGreaterThan(afterCalc400.validations);

        // Checkpoint 1's 400 CFM calculation stays untouched and historical.
        const replayedAtP1 = yield* host.read<typeof calc400.value>(
          "fans.calc-detail",
          calcArgs,
          savedAt(p1.id),
        );
        expect(replayedAtP1.value.totals.requiredEspInWg).toBe(esp400);

        // Step D: Supply the required 999 CFM input (Fans Work revision 4) and run the fresh calculation.
        // Geometry is STILL reused (ZERO new walk extractions!), and ONLY this new calculation answers
        // for the 999 CFM design, stamped with its new consumed Work revisions.
        yield* host.workWrite.put(WORK_FANS, { expectedRevision: 3, doc: work999 }, host.by);
        const calc999 = yield* host.read<typeof calc400.value>("fans.calc-detail", calcArgs);
        const inputs999 = yield* host.read<typeof inputs400.value>("fans.calc-detail", {
          ...calcArgs,
          detail: { kind: "inputs" },
        });
        const afterCalc999 = host.snapshotCounters();
        expect(afterCalc999.totalExtractions).toBe(afterCalc400.totalExtractions); // ZERO geometry re-extraction!
        expect(afterCalc999.validations).toBeGreaterThan(afterWithheld.validations);

        expect(calc999.value.claim.kind).toBe("complete");
        expect(calc999.value.fan.flowCfm).toBe(999);
        expect(calc999.value.totals.requiredEspInWg!).toBeGreaterThan(esp400);
        expect(calc999.value.basis).not.toBe(calc400.value.basis);
        expect(inputs999.value.inputs.terminals["4"]?.cfm).toMatchObject({
          value: 999,
          source: "Work",
          version: 4,
        });

        const p3 = yield* host.captureHistoryPoint();
        const atP3 = Option.getOrThrow(yield* host.history.at(p3.id));
        const pubP3 = atP3.publications.find(
          (p) => p.read === "fans.calc-detail" && p.argsKey === canonicalRouteInput(calcArgs),
        )!;
        expect(consumedWorkMap(pubP3)).toEqual({ "duct-systems": 0, fans: 4 });
        const routeAtP3 = yield* host.historyAt(p3.id);
        for (const binding of [calcBinding(p3), calcBinding(routeAtP3.point)]) {
          expect(binding.state).toBe("current");
          expect(binding.reason).toBeUndefined();
        }

        // Step E: Once the previously absent `duct-systems` Work route IS written (revision 1) without
        // recalculating, the saved rev-0 answer flips to `refresh-needed` naming `duct-systems`.
        yield* host.workWrite.put(
          WORK_DUCT_SYSTEMS,
          {
            expectedRevision: 0,
            doc: { labelParameter: { edit: { value: "Tag", by: "human" } } },
          },
          host.by,
        );
        const p4 = yield* host.captureHistoryPoint();
        const routeAtP4 = yield* host.historyAt(p4.id);
        for (const binding of [calcBinding(p4), calcBinding(routeAtP4.point)]) {
          expect(binding.state).toBe("refresh-needed");
          expect(binding.reason).toContain("duct-systems revision 0");
          expect(binding.reason).toContain("1");
          expect(binding.reason).not.toContain("fans");
        }

        // Both historical points remain verbatim beside the new 999 CFM answer.
        const still400 = yield* host.read<typeof calc400.value>(
          "fans.calc-detail",
          calcArgs,
          savedAt(p1.id),
        );
        const still999 = yield* host.read<typeof calc400.value>(
          "fans.calc-detail",
          calcArgs,
          savedAt(p3.id),
        );
        expect(still400.value.totals.requiredEspInWg).toBe(esp400);
        expect(still999.value.totals.requiredEspInWg).toBe(calc999.value.totals.requiredEspInWg);
        expect(still999.value.fan.flowCfm).toBe(999);
      }),
  );

  effectTest(
    "History route freshness: absent captured Work is current only for unwritten rev-0 null, never for missing rev>0 or non-null rev-0 inputs",
    () =>
      Effect.gen(function* () {
        const host = yield* bootJ7Host();
        const missingRev1 = workInput(bindWork("takeoffs", DOC), 1, { edits: { a: 1 } });
        const nonNullRev0 = workInput(bindWork("rooms", DOC), 0, { forged: true });
        const emptyRev0 = workInput(bindWork("duct-systems", DOC), 0, null);
        const answer = (tag: string) => ({
          value: { tag },
          seq: 1,
          deps: [],
          ranOn: { kind: "live" as const, capturing: true },
          evaluation: `eval-${tag}`,
        });

        yield* host.history.keep(
          DOC,
          {
            read: "probe.empty-rev0",
            argsKey: "{}",
            answer: answer("empty"),
            inputs: { work: [emptyRev0.ref] },
          },
          [emptyRev0.bytes],
        );
        yield* host.history.keep(
          DOC,
          {
            read: "probe.missing-rev1",
            argsKey: "{}",
            answer: answer("rev1"),
            inputs: { work: [missingRev1.ref] },
          },
          [missingRev1.bytes],
        );
        yield* host.history.keep(
          DOC,
          {
            read: "probe.nonnull-rev0",
            argsKey: "{}",
            answer: answer("nonnull"),
            inputs: { work: [nonNullRev0.ref] },
          },
          [nonNullRev0.bytes],
        );

        const sealed = yield* host.captureHistoryPoint();
        const opened = yield* host.historyAt(sealed.id);
        for (const point of [sealed, opened.point]) {
          const byRead = (read: string) =>
            point.history.publications.find((binding) => binding.read === read)!;
          expect(byRead("probe.empty-rev0")).toMatchObject({ state: "current" });
          expect(byRead("probe.empty-rev0").reason).toBeUndefined();
          expect(byRead("probe.missing-rev1")).toMatchObject({
            state: "refresh-needed",
            reason: "Answered from takeoffs revision 1 (not captured)",
          });
          expect(byRead("probe.nonnull-rev0")).toMatchObject({
            state: "refresh-needed",
            reason: "Answered from rooms revision 0 (not captured)",
          });
        }
      }),
  );
});

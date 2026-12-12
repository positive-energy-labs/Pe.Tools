/**
 * Portable Worker-ready entry for `@pe/rooms-host` (ADR 0072, Gate 2).
 * Built purely on `@pe/host-core` (`ReadR`, `RevitRead`, `WorkRead`, `HeavyReadCache`, `RhvacRunner`,
 * `sha256Hex`) with zero `node:*` imports.
 */
import { bindWork, type DocumentKey } from "@pe/host-contracts/agent";
import { stateCells } from "@pe/host-contracts/agent/slots";
import { HeavyReadCache, RevitRead, WorkRead, sha256Hex, type CacheCodec } from "@pe/host-core";
import { defineRead } from "@pe/host-core/reads";
import { product, regionCode } from "@pe/rooms-contract/product";
import { roomsSheetSlot } from "@pe/rooms-contract/slots";
import { takeoffCaptureSchema } from "@pe/rooms-contract/takeoffs";
import { Effect } from "effect";
import { z } from "zod";
import { applyStaged, buildRhvacInsert, rhvacRunnerOps, runRhvacOp } from "./rhvac-portable.ts";
import { readZoneMeta } from "./takeoff-adoption.ts";
import {
  projectTakeoffSnapshot,
  projectTakeoffViews,
  RegionProvenance,
  takeoffProjectIndexRequest,
  ZoneProvenance,
} from "./takeoff-ops.ts";

export {
  applyStaged,
  buildRhvacInsert,
  projectTakeoffSnapshot,
  projectTakeoffViews,
  readZoneMeta,
  RegionProvenance,
  rhvacRunnerOps,
  runRhvacOp,
  takeoffProjectIndexRequest,
  ZoneProvenance,
};

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const point2 = z.tuple([z.number(), z.number()]);
const xy = (point: readonly number[]) => point2.parse(point.slice(0, 2));
const ring = (points: readonly (readonly number[])[]) => points.map(xy);
const unreadable = (rows: readonly { parameter: string; reason: string }[] | null | undefined) =>
  (rows ?? []).map(({ parameter, reason }) => ({ parameter, reason }));
const doc = (key: DocumentKey) => ({ kind: "document" as const, key });

/** Portable `HeavyReadCache` codec for Takeoff captures (ADR 0072, Seam 3). */
export const takeoffCaptureCodec: CacheCodec<z.output<typeof takeoffCaptureSchema>> = {
  encode: (value) => textEncoder.encode(JSON.stringify(value)),
  decode: (bytes) => takeoffCaptureSchema.parse(JSON.parse(textDecoder.decode(bytes))),
};

/** Portable Effect `ReadDefinition`s for `@pe/rooms-host` on `ReadR`. */
export const roomsCoreReads = {
  plans: defineRead({
    key: product.readings.plans.handle.key,
    input: product.readings.plans.handle.input,
    output: product.readings.plans.handle.data,
    run: ({ target }) =>
      Effect.gen(function* () {
        const revit = yield* RevitRead;
        const { body } = yield* revit.native("rooms.roster", {
          via: null,
          target: doc(target),
          request: {},
        });
        return {
          trackedRegionIds: body.trackedRegionIds ?? null,
          levels: body.levels.map((level) => ({
            name: level.name,
            elevationFt: level.elevation,
            views: level.views.map((row) => ({
              view: row.uniqueId,
              name: row.name,
              type: row.type,
            })),
          })),
        };
      }),
  }),

  regions: defineRead({
    key: product.readings.regions.handle.key,
    input: product.readings.regions.handle.input,
    output: product.readings.regions.handle.data,
    run: ({ target, view, rooms }) =>
      Effect.gen(function* () {
        if (!view) return { missing: null, regions: [], unreadable: [], cells: [] };
        const revit = yield* RevitRead;
        const workRead = yield* WorkRead;
        const { body } = yield* revit.native("rooms.snapshot", {
          via: null,
          target: doc(target),
          request: { view },
        });
        const work = yield* workRead.get(bindWork("rooms", target));
        const data = {
          missing: null,
          regions: body.regions.map((row) => ({
            subject: regionCode(row.uniqueId),
            role: z.enum(["zone", "room", "held"]).parse(row.role),
            zone: row.zone ? regionCode(row.zone) : null,
            name: row.name,
            type: row.type,
            ceilingFt: row.ceilingFt ?? null,
            people: row.people ?? null,
            lightingW: row.lightingW ?? null,
            equipSensible: row.equipSensible ?? null,
            equipLatent: row.equipLatent ?? null,
            ventilationCfm: row.ventilationCfm ?? null,
            sqft: row.sqft,
            outer: ring(row.outer),
            holes: row.holes.map(ring),
            label: xy(row.label),
            runId: row.runId,
            reason: row.reason ?? null,
            touched: row.touched,
            locked: row.locked,
            stale: row.stale,
          })),
          unreadable: unreadable(body.unreadable),
        };
        const rows = rooms?.length ? rooms : data.regions.map((row) => row.subject);
        return {
          ...data,
          cells: [...stateCells(roomsSheetSlot, { rows, work: work.doc ?? null, read: data })],
        };
      }),
  }),

  evidence: defineRead({
    key: product.readings.evidence.handle.key,
    input: product.readings.evidence.handle.input,
    output: product.readings.evidence.handle.data,
    run: ({ target, view, runId }) =>
      Effect.gen(function* () {
        if (!view) return { runId: "", zones: [] };
        const revit = yield* RevitRead;
        const { body } = yield* revit.native("rooms.trace", {
          via: null,
          target: doc(target),
          request: { view, runId },
        });
        return {
          runId: body.runId,
          zones: body.zones.map(({ zoneUniqueId, label, trace, accounting }) => ({
            zone: regionCode(zoneUniqueId),
            label,
            rails: trace.rails.map((rail) => ({
              a: xy(rail.a),
              b: xy(rail.b),
              thicknessFt: rail.thicknessFt,
              source: rail.source,
              category: rail.category,
            })),
            segments: trace.segments.map((row) => ({
              a: xy(row.a),
              b: xy(row.b),
              kind: row.kind,
            })),
            openings: trace.openings.map((row) => ({
              a: xy(row.a),
              b: xy(row.b),
              widthFt: row.widthFt,
              kind: row.kind,
            })),
            sqft: {
              zone: accounting.zoneSqft,
              accepted: accounting.accepted,
              held: accounting.held,
              void: accounting.void,
              excluded: accounting.excluded,
            },
          })),
        };
      }),
  }),

  planImage: defineRead({
    key: product.readings.planImage.handle.key,
    input: product.readings.planImage.handle.input,
    output: product.readings.planImage.handle.data,
    run: ({ target, view }) =>
      Effect.gen(function* () {
        if (!view) return { raster: null, refusal: null };
        const revit = yield* RevitRead;
        const { body } = yield* revit.native("revit.context.view-image", {
          via: null,
          target: doc(target),
          request: { target: { uniqueId: view } },
        });
        const { imageUrl, registration } = body;
        return {
          raster:
            imageUrl && registration
              ? {
                  href: imageUrl,
                  registration: {
                    width: registration.width,
                    height: registration.height,
                    topLeft: xy(registration.topLeft),
                    topRight: xy(registration.topRight),
                    bottomLeft: xy(registration.bottomLeft),
                  },
                }
              : null,
          refusal: body.registrationRefusal ?? (body.refused ? "No image was exported" : null),
        };
      }),
  }),

  latestTakeoff: defineRead({
    key: "takeoffs.latest",
    input: z.object({ target: z.string() }),
    run: ({ target }) =>
      Effect.gen(function* () {
        const cache = yield* HeavyReadCache;
        return yield* cache.latest("takeoff", target, takeoffCaptureCodec);
      }),
  }),
} as const;

export const takeoffContentDigest = (text: string) => sha256Hex(text);

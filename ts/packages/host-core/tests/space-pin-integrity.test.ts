/**
 * Review d2ed3fdf9 counterexamples CE1–CE5 (`ev/review-lp-engine-contract.counterexamples.ts`),
 * kept as permanent pins over the real `:memory:` harness. Imports only symbols that also existed at
 * the reviewed base, so the same file proves red there and green here.
 */
import { spaceElementKey, spacePinInputSchema } from "@pe/host-contracts/agent";
import { Effect, Layer } from "effect";
import { expect } from "vite-plus/test";
import { SpaceRunner, SpaceStagingInbox } from "../src/contributions.ts";
import { sha256Hex } from "../src/index.ts";
import { saveSpacePin } from "../src/space/index.ts";
import { effectTest } from "./effect-test.ts";
import { BASIS, boot, KEY, observe, PLACED, pinBody, psc1 } from "./space-pin-fixtures.ts";

const pinned = (body: Record<string, unknown>) => saveSpacePin(body as never);

effectTest("CE1 a caller can never assert a full verdict; only the host derives one", () =>
  Effect.gen(function* () {
    const scene = psc1({});
    const record = yield* observe({ scene });
    const body = pinBody(record.observationId, sha256Hex(scene));
    const asserted = {
      ...body,
      measurement: { verdict: "full-clear", method: "x", valueFt: -999 },
    };
    expect(spacePinInputSchema.safeParse(asserted).success).toBe(false);
    expect(
      spacePinInputSchema.safeParse({
        ...asserted,
        measurement: { verdict: "full-blocked", method: "x", valueFt: 0 },
      }).success,
    ).toBe(false);
    // Even past the schema (a direct caller), the host stores no caller full verdict.
    expect((yield* Effect.flip(pinned(asserted))).status).toBeGreaterThanOrEqual(400);
    // A request for a host verdict with no engine answer refuses; it never weakens to the caller's word.
    const derive = {
      ...body,
      measurement: {
        derive: "clearance",
        clearance: { widthFt: 1, heightFt: 1, clearanceFt: 0.1 },
      },
    };
    expect(spacePinInputSchema.safeParse(derive).success).toBe(true);
    // The caller names the swept profile only: no filter or launchElement narrows the engine's world, no key rides along.
    const launchSubject = {
      documentKey: KEY,
      placement: PLACED.placement,
      subjectUniqueId: "duct",
    };
    for (const extra of [
      { filter: { categories: ["No Such Category"] } },
      { filter: { exclusions: [] } },
      { launchElement: launchSubject },
      { verdict: "full-clear" },
      { polyline: [[0, 0, 0]] },
    ]) {
      const laundered = {
        ...derive,
        measurement: {
          ...derive.measurement,
          clearance: { ...derive.measurement.clearance, ...extra },
        },
      };
      expect(spacePinInputSchema.safeParse(laundered).success).toBe(false);
    }
    expect(
      spacePinInputSchema.safeParse({
        ...derive,
        measurement: { ...derive.measurement, launchElement: launchSubject },
      }).success,
    ).toBe(false);
    expect(spacePinInputSchema.safeParse({ ...derive, launchElement: launchSubject }).success).toBe(
      false,
    );
    expect((yield* Effect.flip(pinned(spacePinInputSchema.parse(derive)))).status).toBe(503);
    // A sample stays a sample, marked as the caller's.
    const sampled = yield* pinned(spacePinInputSchema.parse(body));
    expect(sampled.measurement).toEqual({
      by: "caller",
      verdict: "sampled-gap",
      method: "probe",
      valueFt: 0.2,
    });
  }).pipe(Effect.provide(boot())),
);

effectTest("CE1b magic-only bytes, or a picture of another opening or subject, never pin", () =>
  Effect.gen(function* () {
    for (const scene of [
      new TextEncoder().encode("PSC1 not a picture of the wall at all"),
      psc1({ revision: 4 }),
      psc1({ documentKey: "project:other" }),
      psc1({ focus: ["duct"] }),
    ]) {
      const record = yield* observe({ scene });
      const error = yield* Effect.flip(
        pinned(spacePinInputSchema.parse(pinBody(record.observationId, sha256Hex(scene)))),
      );
      expect(error.status).toBe(409);
    }
  }).pipe(Effect.provide(boot())),
);

effectTest(
  "CE2 one producer's repeated gaps add up; a caller restating them never lowers the count",
  () =>
    Effect.gen(function* () {
      const scene = psc1({});
      const record = yield* observe({
        scene,
        coverage: [
          { placement: PLACED.placement, reason: "deferred", count: 2 },
          { placement: PLACED.placement, reason: "deferred", count: 3 },
        ],
      });
      const pin = yield* pinned(
        spacePinInputSchema.parse(
          pinBody(record.observationId, sha256Hex(scene), {
            omissions: [{ placement: PLACED.placement, reason: "deferred", count: 1 }],
          }),
        ),
      );
      expect(pin.omissions).toEqual([
        { placement: PLACED.placement, reason: "deferred", count: 5 },
      ]);
    }).pipe(Effect.provide(boot())),
);

effectTest(
  "CE3 a stale basis refuses; a History point has one spelling (the header), never the body",
  () =>
    Effect.gen(function* () {
      const scene = psc1({});
      const record = yield* observe({ scene });
      const body = pinBody(record.observationId, sha256Hex(scene));
      const stale = { ...body, selection: { ...body.selection, basis: { ...BASIS, revision: 4 } } };
      expect((yield* Effect.flip(pinned(spacePinInputSchema.parse(stale)))).status).toBe(409);
      for (const point of [null, "p"])
        expect(
          spacePinInputSchema.safeParse({
            ...body,
            selection: { ...body.selection, point, intent: point ? "saved" : "live" },
          }).success,
        ).toBe(false);
    }).pipe(Effect.provide(boot())),
);

effectTest("CE4 a subject absent from its placement, or under a missing link, refuses", () =>
  Effect.gen(function* () {
    const scene = psc1({});
    const record = yield* observe({ scene });
    const body = pinBody(record.observationId, sha256Hex(scene));
    for (const subject of [
      spaceElementKey({ hostDocumentKey: KEY, uniqueId: "ghost" }),
      spaceElementKey({ hostDocumentKey: KEY, uniqueId: "wall", linkInstanceUniqueId: "lnk" }),
    ])
      expect(
        (yield* Effect.flip(pinned(spacePinInputSchema.parse({ ...body, subject })))).status,
      ).toBe(409);
  }).pipe(Effect.provide(boot())),
);

effectTest("CE5 a caller omission for another document or of count 0 refuses", () =>
  Effect.gen(function* () {
    const scene = psc1({});
    const record = yield* observe({ scene });
    const body = pinBody(record.observationId, sha256Hex(scene));
    const other = {
      placement: { hostDocumentKey: "project:other", linkUniqueId: null },
      reason: "deferred",
      count: 1,
    };
    expect(
      (yield* Effect.flip(pinned(spacePinInputSchema.parse({ ...body, omissions: [other] }))))
        .status,
    ).toBe(409);
    // The decoder refuses what Pe.Space's coverage gap cannot be: a count outside positive Int32,
    // a fractional or string count, an inverted box. Past it (a direct caller), save still refuses.
    const gap = { placement: PLACED.placement, reason: "deferred", count: 1 };
    for (const omission of [
      { ...gap, count: 0 },
      { ...gap, count: -1 },
      { ...gap, count: 1.5 },
      { ...gap, count: "1" },
      { ...gap, count: 2_147_483_648 },
      { ...gap, box: { minX: 9, minY: 4, minZ: 4, maxX: 2, maxY: 6, maxZ: 6 } },
    ])
      expect(spacePinInputSchema.safeParse({ ...body, omissions: [omission] }).success).toBe(false);
    expect(
      spacePinInputSchema.safeParse({
        ...body,
        omissions: [{ ...gap, count: 2_147_483_647, box: null }],
      }).success,
    ).toBe(true);
    expect(
      (yield* Effect.flip(pinned({ ...body, omissions: [{ ...gap, count: 0 }] }))).status,
    ).toBe(409);
  }).pipe(Effect.provide(boot())),
);

effectTest(
  "direct saveSpacePin strips caller-smuggled launchElement/filter and sends only the strict profile",
  () => {
    const seen: unknown[] = [];
    const spyRunner = Layer.mergeAll(
      Layer.succeed(
        SpaceRunner,
        SpaceRunner.of({
          replay: ({ request }) =>
            Effect.sync(() => {
              seen.push(request);
              const { snapshot: s } = request as { snapshot: { observationId: string } };
              return {
                schemaVersion: 1,
                status: "answered",
                provenance: { observationId: s.observationId },
                clearance: { verdict: "full-blocked", minClearanceFt: -0.5, obstructions: [] },
              };
            }),
        }),
      ),
      SpaceStagingInbox.unavailable,
    );
    return Effect.gen(function* () {
      const scene = psc1({});
      const record = yield* observe({ scene });
      const body = pinBody(record.observationId, sha256Hex(scene));
      // Bypass Zod to prove deriveVerdict itself never forwards caller filter/launchElement.
      const smuggled = {
        ...body,
        measurement: {
          derive: "clearance",
          clearance: {
            widthFt: 1,
            heightFt: 1,
            clearanceFt: 0.1,
            launchElement: {
              documentKey: KEY,
              placement: PLACED.placement,
              subjectUniqueId: "duct",
            },
            filter: {
              exclusions: [
                { documentKey: KEY, placement: PLACED.placement, subjectUniqueId: "wall" },
              ],
            },
          },
        },
      };
      const saved = yield* pinned(smuggled);
      expect(saved.measurement).toEqual({
        by: "host",
        verdict: "full-blocked",
        valueFt: -0.5,
        method: "engine-sweep",
        clearance: { widthFt: 1, heightFt: 1, clearanceFt: 0.1 },
        obstructions: [],
      });
      expect(seen).toHaveLength(1);
      const q = (seen[0] as { question: { kind: string; clearance: Record<string, unknown> } })
        .question;
      expect(q).toEqual({
        kind: "clearance",
        clearance: {
          widthFt: 1,
          heightFt: 1,
          clearanceFt: 0.1,
          polyline: body.path,
        },
      });
    }).pipe(Effect.provide(boot(spyRunner)));
  },
);

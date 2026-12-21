/**
 * J9 · Learn from rehearsal, through the real desktop host doors: a loopback host over its own
 * on-disk pe.db and CAS, the real built `Pe.Space.Runner`, and a scripted Revit wire standing in for
 * the native producer (its `rehearsal.run` reply is the generated `RehearsalOutcome`, its region
 * staged as the C# `SpaceStaging` writer stages it). Restarted over the same state.
 *
 * - `/call rehearsal.run` goes through the one rehearsal dispatch: the host binds the run id, never
 *   a recipe digest; the outcome is kept (the run row, then a confirmed run's region) and the answer
 *   carries no private staging receipt.
 * - Observed lookups (live, by basis, by exact ID, at a point) never return the trial capture.
 * - A point sealed after the rehearsal attests the observed model state, never the trial's.
 *
 * Durable rows are read straight from pe.db, never through the doors under test.
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { mintContext } from "../src/page-identity.ts";
import { bootSpaceHost, peDbAll, peDbGet } from "./space-host.ts";
import { RUNNER_BINARY } from "./space-fixtures.ts";
import {
  LINKED,
  DOC,
  FENCE,
  ROUTE,
  beam,
  occupiedSnapshot,
  scenePsc1,
  sha,
  stage,
  TRIAL_DUCT,
  TRIAL_ELEMENT,
  trialRegion,
  withoutTimings,
} from "./space-snapshot-fixtures.ts";
import { generatedJsonSchema } from "@pe/host-contracts/native-schemas";
import { tsOnlyOperationCatalog } from "@pe/product-catalog/operations";
import { converted } from "../../../packages/host-core/tests/j11-fixtures.ts";
import { rehearsalOutcome } from "../../../packages/host-core/tests/j9-fixtures.ts";

const human = mintContext({ kind: "human", via: "local" });
/** The producer's digest of the recipe it ran, as native computes it (never the host's). */
const recipeOf = (body: { kind: string; ductHeal?: unknown }) =>
  sha(new TextEncoder().encode(JSON.stringify([body.kind, body.ductHeal])));
const OWN_BASIS = { key: DOC, source: DOC, fence: FENCE, revision: 9 };

/** Every rehearsal row pe.db holds, by namespace. */
const rehearsalRows = (host: { dbPath: string }) =>
  peDbAll<{ ns: string; key: string; value: string }>(
    host,
    "SELECT ns, key, value FROM kv WHERE ns = 'rehearsal_run' AND instr(key,'/')=0 ORDER BY ns, key",
  );

/** A point as pe.db sealed it: its attested model state and Space watermark. */
const sealed = (host: { dbPath: string }, point: string) => {
  const row = peDbGet<{ value: string }>(
    host,
    "SELECT value FROM kv WHERE ns = 'history_point' AND key = ?",
    point,
  );
  return JSON.parse(row!.value) as { basisId: string | null; observedThrough: number };
};

test("J9 through the host doors: a kept rehearsal stays trial evidence across restart", async () => {
  expect(existsSync(RUNNER_BINARY), `Build Pe.Space.Runner first: ${RUNNER_BINARY}`).toBe(true);
  const stateRoot = mkdtempSync(join(tmpdir(), "pe-j9-"));
  let pendingScene: unknown = null;
  let pendingRegion: unknown = null;
  let pendingOver: Record<string, unknown> = {};
  const rehearsed: Record<string, unknown>[] = [];
  const boot = () =>
    bootSpaceHost({
      stateRoot,
      doc: DOC,
      fence: FENCE,
      sessions: true,
      // The link `occupiedSnapshot` reads is loaded at revision 5, placed rotated and reflected.
      roster: () => LINKED,
      reply: (key, body) => {
        if (key.startsWith("revit.detail.space-")) return pendingScene;
        if (key === "placement.build") return converted(DOC);
        if (key !== "rehearsal.native-run") return null;
        const request = body as {
          kind: string;
          ductHeal?: unknown;
          run: string;
          alternative: { id: string; revision: number };
        };
        rehearsed.push(body as Record<string, unknown>);
        return rehearsalOutcome(
          {
            run: request.run,
            recipeSha256: recipeOf(request),
            alternative: request.alternative,
            documentKey: DOC,
            openingFence: FENCE,
            createdUniqueIds: [TRIAL_DUCT],
          },
          { region: pendingRegion, ...pendingOver },
        );
      },
    });
  let host = await boot();
  const call = (key: string, request: unknown, extra: Record<string, string> = {}) =>
    host.http("/call", { key, request }, human, { document: DOC }, extra);
  const post = async (path: string, body: unknown) => {
    const res = await host.http(path, body, human);
    expect(res.status, res.text).toBe(200);
    return res.json;
  };
  try {
    // ── Reality: one observed capture, a question it answers, a point, an alternative. ──
    const occupied = stage(host.stateDir, {
      snapshot: occupiedSnapshot(),
      chunks: [beam.chunk.bytes],
      scene: scenePsc1,
    });
    pendingScene = {
      scene: { elements: 1 },
      evidence: {
        documentKey: DOC,
        artifact: {
          id: sha(scenePsc1),
          url: `/pe/space/scenes/${sha(scenePsc1)}/artifact`,
          bytes: scenePsc1.byteLength,
        },
        staging: occupied.receipt,
      },
    };
    const scene = await call("revit.detail.space-scene", { elementIds: [1] });
    expect(scene.status, scene.text).toBe(200);
    const observedId = scene.json.evidence.observationId as string;
    pendingScene = null;
    const route = { kind: "route", route: ROUTE };
    const asked = await call("space.query", { documentKey: DOC, question: route });
    expect([asked.json.status, asked.json.provenance.observationId]).toEqual([
      "answered",
      observedId,
    ]);
    const p0 = await post("/pe/history", { kind: "captured", document: DOC });
    expect(sealed(host, p0.id).basisId).toMatch(/^[0-9a-f]{64}$/);
    const alt = await post("/pe/alternatives", { document: DOC, point: p0.id, name: "Heal" });

    // ── Rehearse alternative @0 through the one dispatch; the region is kept, not returned. ──
    const region = stage(host.stateDir, trialRegion());
    pendingRegion = region.receipt;
    const request = {
      kind: "duct-heal",
      alternative: { id: alt.alternativeId, revision: 0 },
      ductHeal: {
        groups: [
          {
            group: "g11620957",
            items: [{ key: "j1", kind: "join", end: "11620957:0", other: "11620958:1" }],
          },
        ],
      },
      systemIds: [10163824],
    };
    const wireBefore = host.wire.keys().length;
    const ran = await call("rehearsal.run", request);
    expect(ran.status, ran.text).toBe(200);
    expect(host.wire.keys().slice(wireBefore)).toEqual(["rehearsal.native-run"]);
    expect(ran.json).toMatchObject({
      state: "confirmed",
      recipeSha256: recipeOf(request),
      alternative: request.alternative,
      region: null,
      createdUniqueIds: [TRIAL_DUCT],
    });
    // The catalog row the host serves for this key is its own, and its schema holds the answer.
    const served = tsOnlyOperationCatalog.find((r) => r.key === "rehearsal.run")!;
    expect([served.origin, served.responseTypeName]).toEqual(["host-local", "RehearsalOutcome"]);
    expect(
      generatedJsonSchema(JSON.parse(served.responseSchemaJson!)).safeParse(ran.json).error
        ?.message,
    ).toBeUndefined();
    expect(existsSync(region.folder), "host takes Revit's staging folder").toBe(false);
    // The host bound the run id; it never asserted a recipe digest.
    expect(rehearsed).toEqual([{ ...request, run: ran.json.run }]);
    const kept = rehearsalRows(host);
    const row = JSON.parse(kept.find((r) => r.ns === "rehearsal_run")!.value);
    expect(row).toMatchObject({
      run: ran.json.run,
      document: DOC,
      alternative: request.alternative,
      recipeSha256: recipeOf(request),
      state: "confirmed",
      inputs: [],
    });
    const trialId = row.observationId;
    expect(trialId).toMatch(/^[0-9a-f]{64}$/);
    expect(trialId).not.toBe(observedId);
    // Another recipe on the same revision is not its rehearsal: refused by name, its staged region
    // dropped, the run kept but never confirmed for it. (Edit the alternative to rehearse another.)
    const strayRegion = stage(host.stateDir, trialRegion());
    pendingRegion = strayRegion.receipt;
    const other = await call("rehearsal.run", {
      ...request,
      ductHeal: { groups: [{ ...request.ductHeal.groups[0], group: "g-other" }] },
    });
    expect([other.status, other.json?.error?.code]).toEqual([409, "rehearsal.recipe-mismatch"]);
    expect(existsSync(strayRegion.folder)).toBe(false);
    const afterOther = rehearsalRows(host);
    expect(
      afterOther
        .filter((r) => r.ns === "rehearsal_run")
        .map((r) => JSON.parse(r.value).state)
        .sort(),
    ).toEqual(["confirmed", "refused"]);
    pendingRegion = null;
    // The same recipe again, with uncertain restoration: kept as an incident, never an answer.
    pendingOver = {
      restoration: {
        ...rehearsalOutcome({
          run: ran.json.run,
          recipeSha256: "",
          alternative: request.alternative,
          documentKey: DOC,
          openingFence: FENCE,
          createdUniqueIds: [],
        }).restoration,
        confirmed: false,
        residue: [{ elementId: 977365, uniqueId: null, kind: "still-present", detail: "Duct" }],
      },
    };
    const doubted = await call("rehearsal.run", request);
    expect(doubted.status, doubted.text).toBe(200);
    expect(doubted.json).toMatchObject({ state: "incident" });
    pendingOver = {};

    // ── A point sealed after the rehearsal attests the observed model state. ──
    const p1 = await post("/pe/history", { kind: "captured", document: DOC });
    // The trial capture committed before this seal (the watermark covers it), at another model
    // state; the point still attests the observed one.
    expect(sealed(host, p1.id).observedThrough).toBeGreaterThan(
      sealed(host, p0.id).observedThrough,
    );
    expect(sealed(host, p1.id).basisId).toBe(sealed(host, p0.id).basisId);

    // ── A new question about the rehearsed alternative, offline from the kept region. ──
    const inside = {
      kind: "slice",
      slice: {
        region: { kind: "box", box: [0, 0, 0, 32, 20, 12] },
        z0: 5.5,
        z1: 6.5,
        maxPieces: 50,
      },
    };
    const outside = {
      kind: "slice",
      slice: {
        region: { kind: "box", box: [100, 0, 0, 132, 20, 12] },
        z0: 5.5,
        z1: 6.5,
        maxPieces: 50,
      },
    };
    const ofRun = (rehearsal: string, revision = 0) => ({
      alternative: { id: alt.alternativeId, revision, rehearsal },
    });
    const askRehearsed = async () => {
      const wire = host.wire.keys().length;
      const answered = await call("space.query", { ...ofRun(ran.json.run), question: inside });
      expect(answered.status, answered.text).toBe(200);
      expect(answered.json).toMatchObject({
        status: "answered",
        selection: {
          origin: "rehearsed",
          alternative: {
            id: alt.alternativeId,
            revision: 0,
            run: ran.json.run,
            recipeSha256: recipeOf(request),
          },
          intent: "analysis",
          point: null,
          laterEvidence: [],
        },
        provenance: { observationId: trialId },
      });
      // The handle names the duct inside that rehearsal.
      expect(
        answered.json.answer.elements.map((e: { handle: unknown }) => e.handle),
      ).toContainEqual(
        expect.objectContaining({
          elementId: TRIAL_ELEMENT,
          uniqueId: TRIAL_DUCT,
        }),
      );
      const beyond = await call("space.query", { ...ofRun(ran.json.run), question: outside });
      expect([beyond.status, beyond.json.status, beyond.json.gap?.kind]).toEqual([
        200,
        "gap",
        "outside-reach",
      ]);
      // The same question about reality never sees the trial.
      const real = await call("space.query", { basis: OWN_BASIS, question: inside });
      expect(real.json.provenance?.observationId).toBe(observedId);
      expect(JSON.stringify(real.json)).not.toContain(TRIAL_DUCT);
      // Refused by name: another revision, a run that is not confirmed, a run never kept.
      for (const [selector, code] of [
        [ofRun(ran.json.run, 1), "rehearsal.other-alternative"],
        [ofRun(doubted.json.run), "rehearsal.not-confirmed"],
        [ofRun(crypto.randomUUID()), "rehearsal.unknown"],
      ] as const) {
        const refused = await call("space.query", { ...selector, question: inside });
        expect([refused.status, refused.json?.error?.code]).toEqual([409, code]);
      }
      // Asked offline: no Revit exchange at all.
      expect(host.wire.keys().length).toBe(wire);
      return answered.json;
    };
    const rehearsedAnswer = await askRehearsed();
    // Only replayable regions are published for rehearsals.
    const trialPicture = {
      kind: "scene",
      scene: {
        focus: [
          {
            documentKey: DOC,
            placement: { hostDocumentKey: DOC, linkUniqueId: null },
            subjectUniqueId: TRIAL_DUCT,
          },
        ],
        contextPaddingFt: 4,
        contextRepresentation: "meshes",
      },
    };
    const picture = await call("space.query", { ...ofRun(ran.json.run), question: trialPicture });
    expect([picture.status, picture.json?.error?.code]).toEqual([
      409,
      "rehearsal.scene-unavailable",
    ]);

    const checkBars = async () => {
      // (a) Observed lookups never return the trial capture: live, by basis, by exact ID, at a point.
      const live = await call("space.query", { documentKey: DOC, question: route });
      expect([live.json.status, live.json.provenance.observationId]).toEqual([
        "answered",
        observedId,
      ]);
      const byBasis = await call("space.query", { basis: OWN_BASIS, question: route });
      expect(byBasis.json.provenance?.observationId).toBe(observedId);
      const exact = await call("space.query", { observationId: trialId, question: route });
      expect([exact.status, exact.json?.error?.code]).toEqual([409, "selection.trial-not-reality"]);
      for (const point of [p0.id, p1.id]) {
        const at = { "x-pe-history-point": point };
        const held = await call("space.query", { documentKey: DOC, question: route }, at);
        expect(held.status, held.text).toBe(200);
        expect(held.json.provenance.observationId).toBe(observedId);
        const heldTrial = await call(
          "space.query",
          { observationId: trialId, question: route },
          at,
        );
        expect([heldTrial.status, heldTrial.json?.error?.code]).toEqual([
          409,
          "selection.trial-not-reality",
        ]);
      }
    };
    await checkBars();

    // ── Restart over the same pe.db and CAS: the same rows, the same bars. ──
    const rowsBefore = rehearsalRows(host);
    await host.close();
    // The disposable cache goes too: the rehearsed answer re-derives from durable evidence alone.
    rmSync(join(host.stateDir, "disposable"), { recursive: true, force: true });
    for (const name of ["cache.db", "cache.db-wal", "cache.db-shm"])
      rmSync(join(host.stateDir, name), { force: true });
    host = await boot();
    expect(rehearsalRows(host)).toEqual(rowsBefore);
    await checkBars();
    expect(withoutTimings(await askRehearsed())).toEqual(withoutTimings(rehearsedAnswer));

    // Build admission must resolve the stored origin even after the disposable cache is gone.
    const build = (observationId: string) =>
      host.http(
        "/actions",
        {
          id: crypto.randomUUID(),
          key: "placement.build.apply",
          target: { kind: "document", key: DOC, fence: FENCE },
          input: { action: "convert", level: "Level 1", observationId },
        },
        human,
      );
    const before = host.wire.count();
    for (const [id, problem] of [
      ["f".repeat(64), "build.observation-unknown"],
      [trialId, "rehearsal.not-reality"],
    ] as const) {
      const refused = await build(id);
      expect([refused.status, refused.json?.error?.code], refused.text).toEqual([409, problem]);
    }
    expect(host.wire.count()).toBe(before);
    const accepted = await build(observedId);
    expect(accepted.status, accepted.text).toBe(202);
    const settled = await host.get("/actions?id=" + accepted.json.id + "&wait=5000", human);
    expect(JSON.parse(new TextDecoder().decode(settled.bytes))).toMatchObject([
      { state: "succeeded", result: { state: "converted", observationId: observedId } },
    ]);
    expect(host.wire.keys().slice(before)).toEqual(["placement.build"]);
  } finally {
    await host.close();
    rmSync(stateRoot, { recursive: true, force: true });
  }
}, 120_000);

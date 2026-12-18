/**
 * J9 · Learn from rehearsal, through the real desktop host doors: a loopback host over its own
 * on-disk pe.db and CAS, the real built `Pe.Space.Runner`, and a scripted Revit wire standing in for
 * the native producer (its `rehearsal.run` reply is the generated `RehearsalOutcome`, its region
 * staged as the C# `SpaceStaging` writer stages it). Restarted over the same state.
 *
 * - `/call rehearsal.run` goes through the one rehearsal dispatch: the host binds the run id, never
 *   a recipe digest; the outcome is kept (the run row, then a confirmed run's region) and the answer
 *   carries no private staging receipt.
 * - No rehearsal answer (`rehearsal.run`, a rehearsed `space.query`) carries a created element's
 *   bare Revit UniqueId or ElementId: only its trial spelling. Rehearsed pictures are refused by name.
 * - Observed lookups (live, by basis, by exact ID, at a point) never return the trial capture.
 * - A script naming a created element as the host handed it out (any case) is refused
 *   `rehearsal.not-reality` before any Revit exchange; reality, and the observation ID, still run.
 * - A point sealed after the rehearsal attests the observed model state, never the trial's.
 *
 * Durable rows are read straight from pe.db, never through the doors under test.
 */
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { mintContext } from "../src/page-identity.ts";
import { bootSpaceHost } from "./space-host.ts";
import { encodeSolidBoxChunk, RUNNER_BINARY } from "./space-fixtures.ts";
import {
  LINKED,
  DOC,
  FENCE,
  OCCUPIED,
  ROUTE,
  beam,
  hostSource,
  occupiedSnapshot,
  scenePsc1,
  sha,
  snapshotOf,
  stage,
  withoutTimings,
} from "./space-snapshot-fixtures.ts";
import { generatedJsonSchema } from "@pe/host-contracts/native-schemas";
import { trialIdentity } from "@pe/host-core/rehearsal";
import { tsOnlyOperationCatalog } from "@pe/product-catalog/operations";
import { rehearsalOutcome } from "../../../packages/host-core/tests/j9-fixtures.ts";
import { ok, opRunOk, scriptedCli } from "./j9-worker-cli.ts";

const human = mintContext({ kind: "human", via: "local" });
/** Created inside the trial: Revit's UniqueId ends in its ElementId (900001 = 0xdbba1). */
const TRIAL_DUCT = "6f1d2c3b-aaaa-4bbb-8ccc-0123456789ab-000dbba1";
const TRIAL_ELEMENT = 900001;
const REAL_DUCT = "6f1d2c3b-aaaa-4bbb-8ccc-0123456789ab-00000101";
/** The producer's digest of the recipe it ran, as native computes it (never the host's). */
const recipeOf = (body: { kind: string; ductHeal?: unknown }) =>
  sha(new TextEncoder().encode(JSON.stringify([body.kind, body.ductHeal])));
const RECIPE_SHA = sha(new TextEncoder().encode("native recipe: heal in the worker"));
const OWN_BASIS = { key: DOC, source: DOC, fence: FENCE, revision: 9 };

/** The trial region as Revit read it inside the rolled-back group: a new duct across the route. */
const trialDuct = encodeSolidBoxChunk({
  docKey: DOC,
  elementId: TRIAL_ELEMENT,
  uniqueId: TRIAL_DUCT,
  category: "Ducts",
  box: { minX: 14, minY: 9, minZ: 5, maxX: 16, maxY: 11, maxZ: 7 },
});
const trialSnapshot = () =>
  snapshotOf({
    token: "trial",
    revision: 12,
    observedAt: "2026-12-17T09:00:00Z",
    reach: OCCUPIED,
    sources: [hostSource(12)],
    placed: [
      {
        sourceIndex: 0,
        elements: [
          {
            elementId: TRIAL_ELEMENT,
            subjectUniqueId: TRIAL_DUCT,
            chunkSha256: trialDuct.ref.sha256,
            outcome: "acquired",
            reason: "none",
          },
        ],
      },
    ],
    chunks: [trialDuct.ref],
  });

const peDb = (stateDir: string) => {
  const found = readdirSync(stateDir, { recursive: true, encoding: "utf8" }).filter(
    (path) => path === "pe.db" || path.endsWith("/pe.db"),
  );
  expect(found).toHaveLength(1);
  return join(stateDir, found[0]!);
};
/** Every rehearsal row pe.db holds, by namespace. */
const rehearsalRows = (stateDir: string) => {
  const db = new DatabaseSync(peDb(stateDir), { readOnly: true });
  try {
    return db
      .prepare("SELECT ns, key, value FROM kv WHERE ns LIKE 'rehearsal%' ORDER BY ns, key")
      .all() as { ns: string; key: string; value: string }[];
  } finally {
    db.close();
  }
};

/**
 * Whether a rehearsal answer still names the created duct by a bare Revit id: its UniqueId outside
 * its trial spelling, or its ElementId as a number anywhere.
 */
const namesBare = (answer: unknown, run: string) => {
  const text = JSON.stringify(answer)
    .replaceAll(trialIdentity(run, TRIAL_DUCT), "")
    .replaceAll(trialIdentity(run, TRIAL_ELEMENT), "");
  return text.includes(TRIAL_DUCT) || text.includes(`${TRIAL_ELEMENT}`);
};

/** A point as pe.db sealed it: its attested model state and Space watermark. */
const sealed = (stateDir: string, point: string) => {
  const db = new DatabaseSync(peDb(stateDir), { readOnly: true });
  try {
    const row = db
      .prepare("SELECT value FROM kv WHERE ns = 'history_point' AND key = ?")
      .get(point) as { value: string };
    return JSON.parse(row.value) as { basisId: string | null; observedThrough: number };
  } finally {
    db.close();
  }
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
        if (key === "scripting.execute") return { status: "Succeeded", output: "" };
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
    expect(sealed(host.stateDir, p0.id).basisId).toMatch(/^[0-9a-f]{64}$/);
    const alt = await post("/pe/alternatives", { document: DOC, point: p0.id, name: "Heal" });

    // ── Rehearse alternative @0 through the one dispatch; the region is kept, not returned. ──
    const region = stage(host.stateDir, {
      snapshot: trialSnapshot(),
      chunks: [trialDuct.chunk.bytes],
    });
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
      createdUniqueIds: [trialIdentity(ran.json.run, TRIAL_DUCT)],
    });
    expect(namesBare(ran.json, ran.json.run)).toBe(false);
    // The catalog row the host serves for this key is its own, and its schema holds the answer.
    const served = tsOnlyOperationCatalog.find((r) => r.key === "rehearsal.run")!;
    expect([served.origin, served.responseTypeName]).toEqual(["host-local", "RehearsalAnswer"]);
    expect(
      generatedJsonSchema(JSON.parse(served.responseSchemaJson!)).safeParse(ran.json).error
        ?.message,
    ).toBeUndefined();
    expect(existsSync(region.folder), "host takes Revit's staging folder").toBe(false);
    // The host bound the run id; it never asserted a recipe digest.
    expect(rehearsed).toEqual([{ ...request, run: ran.json.run }]);
    const kept = rehearsalRows(host.stateDir);
    const row = JSON.parse(kept.find((r) => r.ns === "rehearsal_run")!.value);
    expect(row).toMatchObject({
      run: ran.json.run,
      document: DOC,
      alternative: request.alternative,
      recipeSha256: recipeOf(request),
      state: "confirmed",
      inputs: [],
    });
    // The region is its own row, written once the capture is stored.
    const trialId = kept.find((r) => r.ns === "rehearsal_region" && r.key === row.run)!.value;
    expect(trialId).toMatch(/^[0-9a-f]{64}$/);
    expect(trialId).not.toBe(observedId);
    // Another recipe on the same revision is not its rehearsal: refused by name, its staged region
    // dropped, the run kept but never confirmed for it. (Edit the alternative to rehearse another.)
    const strayRegion = stage(host.stateDir, {
      snapshot: trialSnapshot(),
      chunks: [trialDuct.chunk.bytes],
    });
    pendingRegion = strayRegion.receipt;
    const other = await call("rehearsal.run", {
      ...request,
      ductHeal: { groups: [{ ...request.ductHeal.groups[0], group: "g-other" }] },
    });
    expect([other.status, other.json?.error?.code]).toEqual([409, "rehearsal.recipe-mismatch"]);
    expect(existsSync(strayRegion.folder)).toBe(false);
    const afterOther = rehearsalRows(host.stateDir);
    expect(afterOther.filter((r) => r.ns === "rehearsal_pin")).toEqual(
      kept.filter((r) => r.ns === "rehearsal_pin"),
    );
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
        residue: [{ elementId: 977365, uniqueId: null, kind: "still-borrowed", detail: "Duct" }],
      },
    };
    const doubted = await call("rehearsal.run", request);
    expect(doubted.status, doubted.text).toBe(200);
    expect(doubted.json).toMatchObject({ state: "incident", method: "in-place" });
    pendingOver = {};

    // ── A point sealed after the rehearsal attests the observed model state. ──
    const p1 = await post("/pe/history", { kind: "captured", document: DOC });
    // The trial capture committed before this seal (the watermark covers it), at another model
    // state; the point still attests the observed one.
    expect(sealed(host.stateDir, p1.id).observedThrough).toBeGreaterThan(
      sealed(host.stateDir, p0.id).observedThrough,
    );
    expect(sealed(host.stateDir, p1.id).basisId).toBe(sealed(host.stateDir, p0.id).basisId);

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
      // The runner's Handle names the created duct; the host re-spells its typed positions.
      expect(
        answered.json.answer.elements.map((e: { handle: unknown }) => e.handle),
      ).toContainEqual(
        expect.objectContaining({
          elementId: trialIdentity(ran.json.run, TRIAL_ELEMENT),
          uniqueId: trialIdentity(ran.json.run, TRIAL_DUCT),
        }),
      );
      expect(namesBare(answered.json, ran.json.run)).toBe(false);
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
    // A rehearsed picture would carry the trial's bare ids in its bytes: refused by name.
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
      // (b) Acts naming a created element as the host handed it out (any case, by UniqueId or
      // ElementId) are refused before Revit sees them; reality and the observation ID still run.
      const before = host.wire.keys().length;
      const handed = trialIdentity(ran.json.run, TRIAL_DUCT);
      for (const named of [
        handed,
        handed.toUpperCase(),
        trialIdentity(ran.json.run, TRIAL_ELEMENT),
      ]) {
        const script = await call("scripting.execute", {
          source: `var e = doc.GetElement("${named}"); Console.WriteLine(e?.Name);`,
          permissionMode: "ReadOnly",
        });
        // The script door reports its action's failure; the step's refusal is named inside it.
        expect([script.status, script.json?.error?.code]).toEqual([409, "script.failed"]);
        expect(script.json.error.message).toContain(
          "is an element a rehearsal created; rehearsal elements never address real writes",
        );
      }
      expect(host.wire.keys().length).toBe(before);
      for (const named of [REAL_DUCT, trialId]) {
        const real = await call("scripting.execute", {
          source: `var e = doc.GetElement("${named}"); Console.WriteLine(e?.Name);`,
          permissionMode: "ReadOnly",
        });
        expect(real.status, real.text).toBe(200);
      }
      expect(host.wire.keys().slice(before)).toEqual(["scripting.execute", "scripting.execute"]);
    };
    await checkBars();

    // ── Restart over the same pe.db and CAS: the same rows, the same bars. ──
    const rowsBefore = rehearsalRows(host.stateDir);
    await host.close();
    // The disposable cache goes too: the rehearsed answer re-derives from durable evidence alone.
    rmSync(join(host.stateDir, "disposable"), { recursive: true, force: true });
    for (const name of ["cache.db", "cache.db-wal", "cache.db-shm"])
      rmSync(join(host.stateDir, name), { force: true });
    host = await boot();
    expect(rehearsalRows(host.stateDir)).toEqual(rowsBefore);
    await checkBars();
    expect(withoutTimings(await askRehearsed())).toEqual(withoutTimings(rehearsedAnswer));
  } finally {
    await host.close();
    rmSync(stateRoot, { recursive: true, force: true });
  }
}, 120_000);

test("J9 through the host doors: a refusal a detached copy can lift runs in the worker", async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), "pe-j9-worker-"));
  const modelPath = join(stateRoot, "Space.rvt");
  writeFileSync(modelPath, "saved-rvt-v1");
  const cli = scriptedCli();
  const host = await bootSpaceHost({
    stateRoot,
    doc: DOC,
    docPath: modelPath,
    fence: FENCE,
    sessions: true,
    rehearsalWorkerCli: cli.layer,
    // The person's workshared document: native refuses in place and opens nothing (wire example
    // `refusedWorkshared`).
    reply: (key, body) => {
      if (key !== "rehearsal.native-run") return null;
      const request = body as { run: string; alternative: { id: string; revision: number } };
      return rehearsalOutcome(
        {
          run: request.run,
          recipeSha256: RECIPE_SHA,
          alternative: request.alternative,
          documentKey: DOC,
          openingFence: FENCE,
          createdUniqueIds: [],
        },
        {
          method: null,
          state: "refused",
          route: {
            kind: "refused",
            reason: "workshared-file-central",
            detail: "No detached worker is available; nothing was opened.",
          },
          restoration: {
            opened: false,
            revisionBefore: 5,
            revisionAfter: 5,
            opaque: false,
            confirmed: false,
            residue: [],
            checksPerformed: ["not-opened"],
          },
          systems: [],
          reason: "No detached worker is available; nothing was opened.",
        },
      );
    },
  });
  try {
    const p0 = await host.http("/pe/history", { kind: "captured", document: DOC }, human);
    const alt = await host.http(
      "/pe/alternatives",
      { document: DOC, point: p0.json.id, name: "Worker" },
      human,
    );
    expect(alt.status, alt.text).toBe(200);
    const alternative = { id: alt.json.alternativeId, revision: 0 };
    // The worker's detached copy ran it in place; Revit keys the copy as its own document, so its
    // region is that copy's and never this document's evidence.
    const region = stage(host.stateDir, {
      snapshot: trialSnapshot(),
      chunks: [trialDuct.chunk.bytes],
    });
    const run = crypto.randomUUID();
    cli.script("session start", ok());
    cli.script("doc open", ok());
    cli.script(
      "op run",
      opRunOk(
        rehearsalOutcome(
          {
            run,
            recipeSha256: RECIPE_SHA,
            alternative,
            documentKey: "doc-detached-copy",
            openingFence: { incarnationId: "inc-w", openId: "open-w", keyEpoch: 1 },
            createdUniqueIds: [TRIAL_DUCT],
          },
          { region: region.receipt },
        ),
      ),
    );
    const ran = await host.http(
      "/call",
      { key: "rehearsal.run", request: { kind: "duct-heal", alternative, run } },
      human,
      { document: DOC },
    );
    expect(ran.status, ran.text).toBe(200);
    expect(ran.json).toMatchObject({ run, state: "confirmed", method: "detached-worker" });
    // One session exchange, then the worker: warmed over the saved model, the same request sent.
    expect(host.wire.keys().filter((k) => k === "rehearsal.native-run")).toHaveLength(1);
    expect(cli.calls.map((c) => c.split(" ").slice(0, 2).join(" "))).toEqual([
      "session start",
      "doc open",
      "op run",
    ]);
    expect(cli.calls[1]).toContain(`doc open ${modelPath}`);
    expect(cli.calls[1]).toContain("--detach");
    expect(cli.calls[2]).toContain("op run rehearsal.native-run");
    const row = JSON.parse(
      rehearsalRows(host.stateDir).find((r) => r.ns === "rehearsal_run" && r.key === run)!.value,
    );
    expect(row).toMatchObject({
      document: DOC,
      method: "detached-worker",
      state: "confirmed",
      savedFile: expect.objectContaining({
        path: modelPath,
        year: 2026,
        sizeBytes: Buffer.byteLength("saved-rvt-v1"),
      }),
      createdUniqueIds: [trialIdentity(run, TRIAL_DUCT)],
    });
    expect(rehearsalRows(host.stateDir).filter((r) => r.ns === "rehearsal_region")).toEqual([]);
    expect(ran.json.createdUniqueIds).toEqual([trialIdentity(run, TRIAL_DUCT)]);
    expect(existsSync(region.folder), "the copy's staged region is dropped").toBe(false);
  } finally {
    await host.close();
    rmSync(stateRoot, { recursive: true, force: true });
  }
}, 120_000);

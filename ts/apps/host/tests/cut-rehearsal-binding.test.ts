/**
 * Cutover Track 3 · Rehearsal binding & detached worker saved-file basis (ADR 0075, J9).
 *
 * Real desktop host (`bootSpaceHost`), real on-disk `pe.db`, real staging & CAS, real Release
 * `Pe.Space.Runner`, scripted Revit transport / `pe-revit` CLI only. Zero mocks.
 *
 * - `own-cut-astra-rehearsal-binding`: every admitted identity field (run, alternative, revision,
 *   document, opening fence, recipeSha256) is verified before pinning or storing anything; any
 *   contradiction is refused cleanly, quarantined as an inspectable `rehearsal_incident` row,
 *   discards its staged region, and leaves all other rehearsal rows byte-identical with zero pins.
 */
import {
  canonicalTargetKey,
  parameterValuesWork,
  type CanonicalTarget,
  type DocumentKey,
} from "@pe/host-contracts/agent";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { mintContext } from "../src/page-identity.ts";
import { rehearsalOutcome } from "../../../packages/host-core/tests/j9-fixtures.ts";
import { bootSpaceHost } from "./space-host.ts";
import { encodeSolidBoxChunk } from "./space-fixtures.ts";
import {
  DOC,
  FENCE,
  OCCUPIED,
  hostSource,
  sha,
  snapshotOf,
  stage,
} from "./space-snapshot-fixtures.ts";

const human = mintContext({ kind: "human", via: "local" });
const TRIAL_DUCT = "6f1d2c3b-aaaa-4bbb-8ccc-0123456789ab-000dbba1";
const TRIAL_ELEMENT = 900001;
const RECIPE_A = sha(new TextEncoder().encode("placement-level-1-recipe-a"));
const RECIPE_B = sha(new TextEncoder().encode("placement-level-1-recipe-b"));
/** Exact run UUIDs from Astra's sealed cutover review (`rehearsal2.txt`). */
const ASTRA_ADMITTED_RUN = "a5c619ba-7eeb-4932-9c3a-6c1fe1c14adb";
const ASTRA_SWAPPED_RUN = "f99de30d-6174-457e-ba83-2aa9cec6edbd";

const trialDuct = encodeSolidBoxChunk({
  docKey: DOC,
  elementId: TRIAL_ELEMENT,
  uniqueId: TRIAL_DUCT,
  category: "Ducts",
  box: { minX: 14, minY: 9, minZ: 5, maxX: 16, maxY: 11, maxZ: 7 },
});

const trialSnapshot = () =>
  snapshotOf({
    token: "trial-binding",
    revision: 12,
    observedAt: "2026-12-18T00:00:00Z",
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

type KvRow = { ns: string; key: string; value: string };

const kvRows = (stateDir: string, sql: string): KvRow[] => {
  const found = readdirSync(stateDir, { recursive: true, encoding: "utf8" }).filter(
    (path) => path === "pe.db" || path.endsWith("/pe.db"),
  );
  const db = new DatabaseSync(join(stateDir, found[0]!), { readOnly: true });
  try {
    return db.prepare(sql).all() as KvRow[];
  } finally {
    db.close();
  }
};

/** Every non-incident rehearsal row in pe.db (`rehearsal_run`, `_alt`, `_region`, `_pin`, `_created`, `_seq`). */
const nonIncidentRehearsalRows = (stateDir: string) =>
  kvRows(
    stateDir,
    "SELECT ns, key, value FROM kv WHERE ns LIKE 'rehearsal%' AND ns != 'rehearsal_incident' ORDER BY ns, key",
  );

const incidentRows = (stateDir: string) =>
  kvRows(stateDir, "SELECT ns, key, value FROM kv WHERE ns = 'rehearsal_incident' ORDER BY key");

type Asked = {
  run: string;
  alternative: { id: string; revision: number };
  recipeSha256?: string | null;
};

test("own-cut-astra-rehearsal-binding: contradictory reply on any admitted field is refused, quarantined as incident, drops staged region, and pins nothing", async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), "pe-cut-rehearsal-binding-"));
  let replyFn: (req: Asked) => unknown = () => null;
  const host = await bootSpaceHost({
    stateRoot,
    doc: DOC,
    fence: FENCE,
    sessions: true,
    reply: (key, body) => (key === "rehearsal.native-run" ? replyFn(body as Asked) : null),
  });
  const call = (key: string, request: unknown) =>
    host.http("/call", { key, request }, human, { document: DOC });
  try {
    const p0 = await host.http("/pe/history", { kind: "captured", document: DOC }, human);
    expect(p0.status, p0.text).toBe(200);
    const altA = await host.http(
      "/pe/alternatives",
      { document: DOC, point: p0.json.id, name: "A" },
      human,
    );
    const altB = await host.http(
      "/pe/alternatives",
      { document: DOC, point: p0.json.id, name: "B" },
      human,
    );
    expect([altA.status, altB.status]).toEqual([200, 200]);
    const aId = altA.json.alternativeId as string;
    const bId = altB.json.alternativeId as string;
    // Give A a revision 1 too so wrong-revision contradicts a real existing revision of A.
    const rev1Target: CanonicalTarget = {
      ownerKind: "element",
      stableTargetId: "6f1d2c3b-aaaa-4bbb-8ccc-0123456789ab-00000101",
      parameterId: -1002001,
      scope: "instance",
    };
    const aRev1 = await host.http(
      `/pe/alternatives/${aId}/work`,
      {
        expectedRevision: 0,
        work: [
          {
            key: parameterValuesWork(DOC as DocumentKey),
            doc: {
              targets: {
                [canonicalTargetKey(rev1Target)]: {
                  target: rev1Target,
                  name: "Comments",
                  value: "Rev 1",
                },
              },
            },
          },
        ],
      },
      human,
    );
    expect(aRev1.status, aRev1.text).toBe(200);

    const baseRequest = (run: string, recipeSha256?: string) => ({
      kind: "placement-commit",
      run,
      ...(recipeSha256 ? { recipeSha256 } : {}),
      alternative: { id: aId, revision: 0 },
      placement: { level: "Level 1", convertDraft: true },
    });

    const stageTrial = () =>
      stage(host.stateDir, {
        snapshot: trialSnapshot(),
        chunks: [trialDuct.chunk.bytes],
      });

    // ── 1. Exact Astra repro (`rehearsal2.txt`): requested A r0 + ASTRA_ADMITTED_RUN,
    //       scripted reply claimed B r0 + ASTRA_SWAPPED_RUN as `confirmed`. ──
    const beforeAstra = nonIncidentRehearsalRows(host.stateDir);
    const astraRegion = stageTrial();
    replyFn = () =>
      rehearsalOutcome(
        {
          run: ASTRA_SWAPPED_RUN,
          recipeSha256: RECIPE_A,
          alternative: { id: bId, revision: 0 },
          documentKey: DOC,
          openingFence: FENCE,
          createdUniqueIds: [TRIAL_DUCT],
          createdElementIds: [TRIAL_ELEMENT],
        },
        { region: astraRegion.receipt },
      );
    const astraRes = await call("rehearsal.run", baseRequest(ASTRA_ADMITTED_RUN, RECIPE_A));
    expect([astraRes.status, astraRes.json?.error?.code], astraRes.text).toEqual([
      409,
      "rehearsal.binding-mismatch",
    ]);
    expect(existsSync(astraRegion.folder), "contradictory staged region is discarded").toBe(false);
    expect(nonIncidentRehearsalRows(host.stateDir)).toEqual(beforeAstra);
    expect(nonIncidentRehearsalRows(host.stateDir).filter((r) => r.ns === "rehearsal_pin")).toEqual(
      [],
    );
    const astraIncidents = incidentRows(host.stateDir);
    expect(astraIncidents.map((r) => r.key)).toEqual([ASTRA_ADMITTED_RUN]);
    const astraIncident = JSON.parse(astraIncidents[0]!.value);
    expect(astraIncident).toMatchObject({
      run: ASTRA_ADMITTED_RUN,
      document: DOC,
      alternative: { id: aId, revision: 0 },
      reported: {
        run: ASTRA_SWAPPED_RUN,
        alternative: { id: bId, revision: 0 },
      },
    });
    expect(astraIncident.mismatches.map((m: { field: string }) => m.field).sort()).toEqual([
      "alternative",
      "run",
    ]);
    expect(JSON.stringify(astraIncident)).not.toContain(TRIAL_DUCT);
    expect(JSON.stringify(astraIncident)).not.toContain(String(TRIAL_ELEMENT));

    // Compare confirms neither A nor B received a rehearsal.
    const compared = await call("decision.compare", {
      document: DOC,
      left: { kind: "alternative", alternativeId: aId, revision: 0 },
      right: { kind: "alternative", alternativeId: bId, revision: 0 },
    });
    expect(compared.status, compared.text).toBe(200);
    expect([
      compared.json.left.side.rehearsalStanding,
      compared.json.right.side.rehearsalStanding,
    ]).toEqual([null, null]);
    expect([compared.json.left.rehearsals, compared.json.right.rehearsals]).toEqual([[], []]);

    // ── 2. Prove each of the 6 fields independently leaves rehearsal rows byte-identical
    //       except its single incident record and zero pins. ──
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly expectedField: string;
      readonly mutate: (req: Asked) => Partial<{
        run: string;
        alternative: { id: string; revision: number };
        documentKey: string;
        openingFence: { incarnationId: string; openId: string; keyEpoch: number };
        recipeSha256: string;
      }>;
    }> = [
      {
        label: "wrong run",
        expectedField: "run",
        mutate: () => ({ run: crypto.randomUUID() }),
      },
      {
        label: "wrong alternative",
        expectedField: "alternative",
        mutate: () => ({ alternative: { id: bId, revision: 0 } }),
      },
      {
        label: "wrong revision",
        expectedField: "revision",
        mutate: () => ({ alternative: { id: aId, revision: 1 } }),
      },
      {
        label: "wrong document",
        expectedField: "document",
        mutate: () => ({ documentKey: "doc-other-model" }),
      },
      {
        label: "wrong opening",
        expectedField: "opening",
        mutate: () => ({
          openingFence: { ...FENCE, openId: `${FENCE.openId}-other` },
        }),
      },
      {
        label: "wrong recipe",
        expectedField: "recipe",
        mutate: () => ({ recipeSha256: RECIPE_B }),
      },
    ];

    for (const c of cases) {
      const rowsBefore = nonIncidentRehearsalRows(host.stateDir);
      const incidentsBefore = incidentRows(host.stateDir).length;
      const staged = stageTrial();
      const runId = crypto.randomUUID();
      replyFn = (req) =>
        rehearsalOutcome(
          {
            run: req.run,
            recipeSha256: RECIPE_A,
            alternative: req.alternative,
            documentKey: DOC,
            openingFence: FENCE,
            createdUniqueIds: [TRIAL_DUCT],
            createdElementIds: [TRIAL_ELEMENT],
            ...c.mutate(req),
          },
          { region: staged.receipt },
        );
      const res = await call("rehearsal.run", baseRequest(runId, RECIPE_A));
      expect([res.status, res.json?.error?.code], `${c.label}: ${res.text}`).toEqual([
        409,
        "rehearsal.binding-mismatch",
      ]);
      expect(existsSync(staged.folder), `${c.label}: staged region discarded`).toBe(false);
      expect(nonIncidentRehearsalRows(host.stateDir), `${c.label}: sqlite byte-identical`).toEqual(
        rowsBefore,
      );
      const incidentsAfter = incidentRows(host.stateDir);
      expect(incidentsAfter.length, `${c.label}: one new incident`).toBe(incidentsBefore + 1);
      const rec = JSON.parse(incidentsAfter.find((r) => r.key === runId)!.value);
      expect(
        rec.mismatches.map((m: { field: string }) => m.field),
        c.label,
      ).toEqual([c.expectedField]);
      expect(rec.alternative, c.label).toEqual({ id: aId, revision: 0 });
    }

    // ── 3. Control: exact match on all 6 admitted fields still succeeds and pins RECIPE_A. ──
    const validRun = crypto.randomUUID();
    const validRegion = stageTrial();
    replyFn = (req) =>
      rehearsalOutcome(
        {
          run: req.run,
          recipeSha256: RECIPE_A,
          alternative: req.alternative,
          documentKey: DOC,
          openingFence: FENCE,
          createdUniqueIds: [TRIAL_DUCT],
          createdElementIds: [TRIAL_ELEMENT],
        },
        { region: validRegion.receipt },
      );
    const ok = await call("rehearsal.run", baseRequest(validRun, RECIPE_A));
    expect(ok.status, ok.text).toBe(200);
    expect(ok.json).toMatchObject({
      run: validRun,
      state: "confirmed",
      alternative: { id: aId, revision: 0 },
      recipeSha256: RECIPE_A,
    });
    expect(
      nonIncidentRehearsalRows(host.stateDir).filter((r) => r.ns === "rehearsal_pin"),
    ).toHaveLength(1);
  } finally {
    await host.close();
    rmSync(stateRoot, { recursive: true, force: true });
  }
}, 120_000);

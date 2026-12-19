/** owner-preland-3: a build citing a rehearsal of "convert the current draft" is bound to the exact
 * draft that rehearsal converted (generation and content digest, recorded by Revit on the run).
 * Real desktop host, journal, pe.db, CAS and the Release runner; only the Revit producer is
 * scripted. Revit's own refusal of another draft (`PlacementDraftRules.Pin`) is proven by the
 * portable `PrelandPlacementDraftTests` and the R25 rehearsal proof; here the host must carry the
 * rehearsed pins it alone may set, and refuse early when it already holds a re-solve.
 * preland-astra-01: a blank intent is refused at both doors before Revit sees it (#1), and a pinned
 * replacement earns its receipt by the generation Revit checked, not the one it made (#3); a pin is
 * admitted in Revit's canonical spelling, and a blank one is refused before Revit sees it (#3). */
import { actionReceiptSchema, type ActionReceipt } from "@pe/host-contracts/agent";
import type { PlacementBuild } from "@pe/host-contracts/generated";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { z } from "zod";
import { converted, PLACEMENT_REPORT } from "../../../packages/host-core/tests/j11-fixtures.ts";
import { rehearsalOutcome } from "../../../packages/host-core/tests/j9-fixtures.ts";
import { mintContext, retireContext } from "../src/page-identity.ts";
import { bootSpaceHost } from "./space-host.ts";
import { DOC, FENCE } from "./space-snapshot-fixtures.ts";

const key = "placement.build.apply";
/** The draft the rehearsal converted (G1) and the draft a later solve replaced it with (G2). */
const G1 = converted(DOC).generation!;
const G2 = "0b9e7d6c-5a4f-4e3d-9c2b-1a0f9e8d7c6b";
const REHEARSED = { generation: G1, digest: "rehearsed-content-g1" };
const json = (bytes: Uint8Array): any => JSON.parse(new TextDecoder().decode(bytes));

const drafted = (generation: string): PlacementBuild.Res.Response => ({
  ...converted(DOC),
  action: "solve",
  state: "drafted",
  generation,
  draftRetained: true,
  replaceable: false,
  jointsVerified: false,
  placedElementIds: [],
  placedUniqueIds: [],
  report: "VERDICT: clear to commit.",
});
/** What Revit answers when the live draft is not the pinned one (PlacementDraftRules.Pin). */
const draftChanged: PlacementBuild.Res.Response = {
  ...converted(DOC),
  state: "refused",
  replaceable: false,
  draftRetained: true,
  failureKind: "stale-draft",
  reason: "Draft content changed since it was pinned.",
  jointsVerified: false,
  clearanceVerified: false,
  placedElementIds: [],
  placedUniqueIds: [],
  report: "REFUSED: Draft content changed since it was pinned.",
};

/** One host over one state root, a forked alternative and a confirmed Level 1 rehearsal that
 * converted the existing draft; Revit recorded `rehearsed` as the draft it converted. */
async function world(
  rehearsed: typeof REHEARSED | null,
  run: (w: Awaited<ReturnType<typeof open>>) => Promise<void>,
) {
  const stateRoot = mkdtempSync(join(tmpdir(), "pe-preland-draft-"));
  const human = mintContext({ kind: "human", via: "local" });
  const w = await open(stateRoot, human, rehearsed);
  try {
    await run(w);
  } finally {
    await w.host.close();
    retireContext(human);
    rmSync(stateRoot, { recursive: true, force: true });
  }
}

async function open(
  stateRoot: string,
  human: ReturnType<typeof mintContext>,
  rehearsed: typeof REHEARSED | null,
) {
  const issued: unknown[] = [];
  const state = { outcome: null as unknown };
  const host = await bootSpaceHost({
    stateRoot,
    doc: DOC,
    fence: FENCE,
    sessions: true,
    reply: (operation, raw) => {
      if (operation === "placement.build") {
        issued.push(raw);
        return state.outcome;
      }
      if (operation !== "rehearsal.native-run") return null;
      const bound = z
        .object({ run: z.uuid(), alternative: z.object({ id: z.uuid(), revision: z.int() }) })
        .parse(raw);
      return rehearsalOutcome(
        {
          ...bound,
          documentKey: DOC,
          openingFence: FENCE,
          recipeSha256: "a".repeat(64),
          createdElementIds: [901, 902],
          createdUniqueIds: ["trial-duct", "trial-elbow"],
        },
        {
          region: null,
          placementReport: PLACEMENT_REPORT,
          state: "confirmed",
          ...(rehearsed ? { placementDraft: rehearsed } : {}),
        },
      );
    },
  });
  const point = await host.http("/pe/history", { kind: "captured", document: DOC }, human);
  expect(point.status, point.text).toBe(200);
  const fork = await host.http(
    "/pe/alternatives",
    { document: DOC, point: point.json.id, name: "Winner" },
    human,
  );
  expect(fork.status, fork.text).toBe(200);
  const alternative = { id: z.uuid().parse(fork.json.alternativeId), revision: 0 };
  const answer = await host.http(
    "/call",
    {
      key: "rehearsal.run",
      request: {
        kind: "placement-commit",
        alternative,
        placement: { level: "Level 1", convertDraft: true },
      },
    },
    human,
    { document: DOC },
  );
  expect(answer.status, answer.text).toBe(200);
  expect(answer.json.state).toBe("confirmed");
  const rehearsalRunId = z.uuid().parse(answer.json.run);

  const settled = async (id: string): Promise<ActionReceipt> => {
    const res = await host.get("/actions?id=" + id + "&wait=5000", human);
    expect(res.status).toBe(200);
    return actionReceiptSchema.array().parse(json(res.bytes))[0]!;
  };
  return {
    host,
    human,
    alternative,
    issued,
    rehearsalRunId,
    builds: async (): Promise<any[]> => {
      const res = await host.get("/pe/builds?document=" + encodeURIComponent(DOC), human);
      expect(res.status).toBe(200);
      return json(res.bytes);
    },
    /** Submit one build; its scripted native reply is `reply`. */
    submit: async (input: Record<string, unknown>, reply: unknown) => {
      state.outcome = reply;
      const id = crypto.randomUUID();
      const wire = host.wire.count();
      const res = await host.http(
        "/actions",
        { id, key, target: { kind: "document", key: DOC, fence: FENCE }, input },
        human,
      );
      return {
        status: res.status,
        code: res.json?.error?.code as string | undefined,
        text: res.text,
        sent: () => host.wire.keys().slice(wire),
        settled: () => settled(id),
      };
    },
  };
}

/** A build that settles with Revit's reply kept as its receipt. */
async function built(
  w: Awaited<ReturnType<typeof open>>,
  input: Record<string, unknown>,
  reply: unknown,
) {
  const res = await w.submit(input, reply);
  expect(res.status, res.text).toBe(202);
  const action = await res.settled();
  if (action.state !== "succeeded") throw Error(JSON.stringify(action));
  return action.result as any;
}

/** Refused at admission: the stated problem, nothing sent to Revit, nothing recorded. */
async function refusedBefore(
  w: Awaited<ReturnType<typeof open>>,
  input: Record<string, unknown>,
  problem: string,
) {
  const before = await w.builds();
  const res = await w.submit(input, converted(DOC));
  expect([res.status, res.code], res.text).toEqual([409, problem]);
  expect(res.sent()).toEqual([]);
  expect(await w.builds()).toEqual(before);
}

test("owner-preland-3: rehearse at G1, re-solve to G2, a build citing the G1 rehearsal is refused with no receipt citing it", async () => {
  await world(REHEARSED, async (w) => {
    const solve = await built(
      w,
      { action: "solve", level: "Level 1", intentJson: JSON.stringify({ terminal: 55 }) },
      drafted(G2),
    );
    expect(solve).toMatchObject({ state: "drafted", generation: G2, rehearsalRunId: null });
    for (const mode of ["manual", "automatic"])
      await refusedBefore(
        w,
        { action: "convert", mode, rehearsalRunId: w.rehearsalRunId },
        "rehearsal.draft-changed",
      );
    expect((await w.builds()).filter((r) => r.rehearsalRunId === w.rehearsalRunId)).toEqual([]);
  });
}, 120_000);

test("owner-preland-3: a build citing the rehearsal is pinned to the rehearsed generation and content, never the caller's", async () => {
  await world(REHEARSED, async (w) => {
    const { rehearsalRunId } = w;
    // The caller names no draft of its own: the rehearsal names it.
    await refusedBefore(
      w,
      { action: "convert", mode: "manual", expectedGeneration: G2, rehearsalRunId },
      "build.rehearsed-design",
    );
    // A designer dragged a placeholder after the rehearsal (the host cannot see it): the build carries
    // the rehearsed pins and Revit's refusal is what the receipt keeps, never a conversion.
    const refused = await built(
      w,
      { action: "convert", mode: "manual", rehearsalRunId },
      draftChanged,
    );
    expect(w.issued.at(-1)).toEqual({
      action: "convert",
      mode: "manual",
      level: "Level 1",
      expectedGeneration: G1,
      expectedDraftDigest: REHEARSED.digest,
      expectedDocumentKey: DOC,
    });
    expect(refused).toMatchObject({ state: "refused", failureKind: "stale-draft", rehearsalRunId });
    // The unchanged draft converts, and Keep of that increment is pinned to its generation and to the
    // rehearsed content, which Revit checks against the content the increment was converted from.
    const manual = await built(
      w,
      { action: "convert", mode: "manual", rehearsalRunId },
      converted(DOC),
    );
    expect(manual).toMatchObject({ state: "converted", generation: G1, rehearsalRunId });
    const kept = {
      ...converted(DOC),
      action: "keep",
      state: "kept",
      kept: true,
      replaceable: false,
    };
    expect(await built(w, { action: "keep", rehearsalRunId }, kept)).toMatchObject({
      state: "kept",
    });
    expect(w.issued.at(-1)).toEqual({
      action: "keep",
      mode: "manual",
      level: "Level 1",
      expectedGeneration: G1,
      expectedDraftDigest: REHEARSED.digest,
      expectedDocumentKey: DOC,
    });
  });
}, 120_000);

test("owner-preland-3: a convert-current-draft rehearsal that recorded no draft builds nothing", async () => {
  await world(null, async (w) => {
    await refusedBefore(
      w,
      { action: "convert", mode: "manual", rehearsalRunId: w.rehearsalRunId },
      "rehearsal.draft-unknown",
    );
  });
}, 120_000);

test("preland-astra-01 #1: a blank intentJson is refused at the build and rehearsal doors before Revit sees it", async () => {
  await world(REHEARSED, async (w) => {
    for (const intentJson of ["", "  "]) {
      const before = await w.builds();
      const res = await w.submit(
        { action: "convert", mode: "automatic", level: "Level 1", intentJson },
        converted(DOC),
      );
      expect([res.status, res.code], res.text).toEqual([400, "build.input"]);
      expect(res.sent()).toEqual([]);
      expect(await w.builds()).toEqual(before);

      const wire = w.host.wire.count();
      const rehearsal = await w.host.http(
        "/call",
        {
          key: "rehearsal.run",
          request: {
            kind: "placement-commit",
            alternative: w.alternative,
            placement: { level: "Level 1", intentJson, convertDraft: true },
          },
        },
        w.human,
        { document: DOC },
      );
      expect([rehearsal.status, rehearsal.json?.error?.code], rehearsal.text).toEqual([
        400,
        "read.invalid",
      ]);
      expect(w.host.wire.keys().slice(wire)).toEqual([]);
    }
  });
}, 120_000);

test("preland-astra-01 #3: a pinned replacement earns its receipt by the generation Revit checked, not the one it made", async () => {
  await world(REHEARSED, async (w) => {
    const design = { level: "Level 1", intentJson: JSON.stringify({ terminal: 55 }) };
    // Solve pinned to G1 replaces it with G2: Revit checked G1 and made G2.
    const solved = await built(
      w,
      { action: "solve", ...design, expectedGeneration: G1 },
      { ...drafted(G2), checkedGeneration: G1 },
    );
    expect(solved).toMatchObject({ state: "drafted", generation: G2, checkedGeneration: G1 });
    // Automatic conversion with an intent, pinned to G2, solves G3 and keeps it.
    const G3 = "7d1e2f3a-4b5c-4d6e-8f70-819203a4b5c6";
    const automatic = await built(
      w,
      { action: "convert", mode: "automatic", ...design, expectedGeneration: G2 },
      {
        ...converted(DOC),
        mode: "automatic",
        state: "kept",
        kept: true,
        replaceable: false,
        generation: G3,
        checkedGeneration: G2,
      },
    );
    expect(automatic).toMatchObject({ state: "kept", generation: G3, checkedGeneration: G2 });
    // Revit checked another draft than the pinned one: an incident, never a receipt.
    const wrong = await built(
      w,
      { action: "solve", ...design, expectedGeneration: G1 },
      { ...drafted(G2), checkedGeneration: G3 },
    );
    expect(wrong.state).toBe("incident");
    expect(wrong.reasons).toEqual([
      expect.stringMatching(/checked draft generation .* not the admitted/),
    ]);
    // A generation-preserving action still leaves exactly the pinned draft.
    const manual = await built(
      w,
      { action: "convert", mode: "manual", level: "Level 1", expectedGeneration: G1 },
      { ...converted(DOC), generation: G2, checkedGeneration: G1 },
    );
    expect(manual.state).toBe("incident");
    expect(manual.reasons).toEqual([
      expect.stringMatching(/reported draft generation .* not the admitted/),
    ]);
  });
}, 120_000);

test("preland-astra-01 #3: an uppercase or padded pin is admitted canonical and earns its receipt; a blank pin is refused before Revit", async () => {
  await world(REHEARSED, async (w) => {
    const design = { level: "Level 1", intentJson: JSON.stringify({ terminal: 55 }) };
    for (const pin of [G1.toUpperCase(), `  ${G1} `]) {
      // Solve pinned to G1 (spelled otherwise): Revit checked canonical G1 and made G2.
      const solved = await built(
        w,
        { action: "solve", ...design, expectedGeneration: pin },
        { ...drafted(G2), checkedGeneration: G1 },
      );
      expect(solved, pin).toMatchObject({
        state: "drafted",
        generation: G2,
        checkedGeneration: G1,
      });
      expect(w.issued.at(-1), "Revit is sent the canonical pin").toMatchObject({
        expectedGeneration: G1,
      });
      // Manual conversion pinned to G1 leaves G1.
      const manual = await built(
        w,
        { action: "convert", mode: "manual", level: "Level 1", expectedGeneration: pin },
        converted(DOC),
      );
      expect(manual.state, pin).toBe("converted");
    }
    for (const expectedGeneration of ["", "   ", "draft-1"]) {
      const before = await w.builds();
      const res = await w.submit(
        { action: "convert", mode: "manual", level: "Level 1", expectedGeneration },
        converted(DOC),
      );
      expect([res.status, res.code], res.text).toEqual([400, "build.input"]);
      expect(res.text).toMatch(/expectedGeneration/);
      expect(res.sent()).toEqual([]);
      expect(await w.builds()).toEqual(before);
    }
  });
}, 120_000);

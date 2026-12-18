/** Cutover hardening (Track 4): what a build receipt may claim. Real desktop host, journal, pe.db,
 * CAS and the Release runner; only the Revit producer is scripted. Each test is one reviewer row
 * (`own-cut-fable-build-rehearsal-unbound`, `own-cut-astra-receipt-binding`,
 * `own-cut-astra-build-match`, `own-cut-fable-build-incident-unrecorded`), with their inputs. */
import {
  actionReceiptSchema,
  bindWork,
  SPACE_PROPOSALS_ROUTE,
  type ActionReceipt,
} from "@pe/host-contracts/agent";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { z } from "zod";
import {
  converted,
  lateBlocker,
  PLACEMENT_REPORT,
} from "../../../packages/host-core/tests/j11-fixtures.ts";
import { rehearsalOutcome } from "../../../packages/host-core/tests/j9-fixtures.ts";
import { mintContext, retireContext } from "../src/page-identity.ts";
import { bootSpaceHost } from "./space-host.ts";
import { beam, DOC, FENCE, occupiedSnapshot, stage } from "./space-snapshot-fixtures.ts";

const key = "placement.build.apply";
const GENERATION = converted(DOC).generation!;
/** The draft Revit recorded the rehearsal converted (owner-preland-3): builds citing it are pinned to it. */
const REHEARSED = { generation: GENERATION, digest: "rehearsed-content" };
/** The reviewers' build: a manual convert pinned to one draft generation and terminal 55. */
const request = {
  action: "convert",
  level: "Level 1",
  mode: "manual",
  expectedGeneration: GENERATION,
  expectedTerminalIds: [55],
};
const json = (bytes: Uint8Array): any => JSON.parse(new TextDecoder().decode(bytes));
type Fence = typeof FENCE;

/** One host over one state root: a forked alternative, an observed capture and a confirmed
 * Level 1 rehearsal that converted the existing draft (the reviewers' recipe). */
async function world(run: (w: Awaited<ReturnType<typeof open>>) => Promise<void>) {
  const stateRoot = mkdtempSync(join(tmpdir(), "pe-cut-build-"));
  const human = mintContext({ kind: "human", via: "local" });
  const w = await open(stateRoot, human);
  try {
    await run(w);
  } finally {
    await w.close();
    retireContext(human);
    rmSync(stateRoot, { recursive: true, force: true });
  }
}

async function open(stateRoot: string, human: ReturnType<typeof mintContext>) {
  const issued: unknown[] = [];
  const state = { outcome: null as unknown, region: null as unknown };
  const boot = (fence: Fence) =>
    bootSpaceHost({
      stateRoot,
      doc: DOC,
      fence,
      sessions: true,
      reply: (operation, raw) => {
        if (operation === "revit.detail.space-scene")
          return { evidence: { documentKey: DOC, staging: state.region } };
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
            openingFence: fence,
            recipeSha256: "a".repeat(64),
            createdElementIds: [901, 902],
            createdUniqueIds: ["trial-duct", "trial-elbow"],
          },
          {
            region: state.region,
            placementReport: PLACEMENT_REPORT,
            state: "confirmed",
            placementDraft: REHEARSED,
          },
        );
      },
    });
  let fence = FENCE;
  let host = await boot(fence);
  const point = await host.http("/pe/history", { kind: "captured", document: DOC }, human);
  expect(point.status, point.text).toBe(200);
  const fork = await host.http(
    "/pe/alternatives",
    { document: DOC, point: point.json.id, name: "Winner" },
    human,
  );
  expect(fork.status, fork.text).toBe(200);
  const alternative = { id: z.uuid().parse(fork.json.alternativeId), revision: 0 };
  const capture = () =>
    stage(host.stateDir, { snapshot: occupiedSnapshot(), chunks: [beam.chunk.bytes] }).receipt;
  state.region = capture();
  const scene = await host.http(
    "/call",
    { key: "revit.detail.space-scene", request: { elementIds: [501] } },
    human,
    { document: DOC },
  );
  expect(scene.status, scene.text).toBe(200);
  const observationId = z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .parse(scene.json.evidence.observationId);
  state.region = capture();
  const rehearse = async (placement: Record<string, unknown>) => {
    const answer = await host.http(
      "/call",
      { key: "rehearsal.run", request: { kind: "placement-commit", alternative, placement } },
      human,
      { document: DOC },
    );
    expect(answer.status, answer.text).toBe(200);
    expect(answer.json.state).toBe("confirmed");
    return z.uuid().parse(answer.json.run);
  };
  const rehearsalRunId = await rehearse({ level: "Level 1", convertDraft: true });
  state.region = null;

  const target = () => ({ kind: "document", key: DOC, fence });
  const settled = async (id: string): Promise<ActionReceipt> => {
    const res = await host.get("/actions?id=" + id + "&wait=5000", human);
    expect(res.status).toBe(200);
    return actionReceiptSchema.array().parse(json(res.bytes))[0]!;
  };
  return {
    alternative,
    observationId,
    rehearsalRunId,
    rehearse,
    issued,
    get host() {
      return host;
    },
    /** Reopen the same model as a new opening over the same state. */
    reopen: async (openId: string) => {
      await host.close();
      fence = { ...FENCE, openId };
      host = await boot(fence);
    },
    builds: async (): Promise<any[]> => {
      const res = await host.get("/pe/builds?document=" + encodeURIComponent(DOC), human);
      expect(res.status).toBe(200);
      return json(res.bytes);
    },
    revise: async () => {
      const res = await host.http(
        `/pe/alternatives/${alternative.id}/work`,
        {
          expectedRevision: 0,
          work: [
            {
              key: bindWork(SPACE_PROPOSALS_ROUTE, DOC),
              doc: {
                edits: [
                  {
                    id: "mv",
                    kind: "remove",
                    subject: { placement: { hostDocumentKey: DOC }, uniqueId: "some-other-duct" },
                  },
                ],
              },
            },
          ],
        },
        human,
      );
      expect(res.status, res.text).toBe(200);
      expect(res.json.revision).toBe(1);
    },
    /** Submit one build; its scripted native reply is `reply`. */
    submit: async (input: Record<string, unknown>, reply: unknown) => {
      state.outcome = reply;
      const id = crypto.randomUUID();
      const wire = host.wire.count();
      const res = await host.http("/actions", { id, key, target: target(), input }, human);
      return {
        id,
        status: res.status,
        code: res.json?.error?.code as string | undefined,
        text: res.text,
        sent: () => host.wire.keys().slice(wire),
        settled: () => settled(id),
      };
    },
    close: () => host.close(),
  };
}

/** A refused admission: the stated problem, nothing sent to Revit, nothing recorded. */
async function refusedBefore(
  w: Awaited<ReturnType<typeof open>>,
  input: Record<string, unknown>,
  problem: string,
) {
  const before = (await w.builds()).length;
  const res = await w.submit(input, converted(DOC));
  expect([res.status, res.code], res.text).toEqual([409, problem]);
  expect(res.sent()).toEqual([]);
  expect((await w.builds()).length).toBe(before);
}

/** A reply the host records only as an incident: the action settles with a durable incident
 * receipt that keeps Revit's outcome verbatim, listed in /pe/builds, never a success receipt. */
async function incident(
  w: Awaited<ReturnType<typeof open>>,
  input: Record<string, unknown>,
  reply: Record<string, unknown>,
  because: RegExp,
) {
  const res = await w.submit(input, reply);
  expect(res.status, res.text).toBe(202);
  const action = await res.settled();
  expect(action.state, JSON.stringify(action)).toBe("succeeded");
  if (action.state !== "succeeded") return;
  const receipt = action.result as any;
  expect(receipt.state, JSON.stringify(receipt)).toBe("incident");
  expect(receipt.native).toEqual(reply);
  expect(receipt.reasons.join(" ")).toMatch(because);
  expect(await w.builds()).toContainEqual(receipt);
  return receipt;
}

// ── own-cut-fable-build-rehearsal-unbound ────────────────────────────────────────────────────

test("own-cut-fable-build-rehearsal-unbound: a build citing a Level 1 rehearsal cannot build Level 9 at terminal 77", async () => {
  await world(async (w) => {
    const { alternative, rehearsalRunId } = w;
    await refusedBefore(
      w,
      { ...request, level: "Level 9", expectedTerminalIds: [77], alternative, rehearsalRunId },
      "build.rehearsed-design",
    );
    // Citing the rehearsal alone builds exactly what it rehearsed: its level and the draft it converted,
    // nothing of the caller's.
    const res = await w.submit(
      { action: "convert", mode: "manual", rehearsalRunId },
      converted(DOC),
    );
    expect(res.status, res.text).toBe(202);
    expect((await res.settled()).state).toBe("succeeded");
    expect(w.issued.at(-1)).toEqual({
      action: "convert",
      mode: "manual",
      level: "Level 1",
      expectedGeneration: GENERATION,
      expectedDraftDigest: REHEARSED.digest,
      expectedDocumentKey: DOC,
    });
  });
}, 120_000);

test("own-cut-fable-build-rehearsal-unbound: a reopened model refuses the previous opening's observation and rehearsal", async () => {
  await world(async (w) => {
    const { observationId, rehearsalRunId } = w;
    await w.reopen("open-sp-2");
    await refusedBefore(
      w,
      { ...request, observationId, rehearsalRunId },
      "observation.other-opening",
    );
    await refusedBefore(w, { ...request, rehearsalRunId }, "rehearsal.other-opening");
    await refusedBefore(w, { ...request, observationId }, "observation.other-opening");
  });
}, 120_000);

test("own-cut-fable-build-rehearsal-unbound: a superseded alternative revision is never built", async () => {
  await world(async (w) => {
    const { alternative, rehearsalRunId } = w;
    await w.revise();
    await refusedBefore(w, { ...request, alternative, rehearsalRunId }, "alternative.superseded");
    await refusedBefore(w, { ...request, rehearsalRunId }, "alternative.superseded");
    await refusedBefore(w, { ...request, alternative }, "alternative.superseded");
  });
}, 120_000);

// ── own-cut-astra-receipt-binding ────────────────────────────────────────────────────────────

test("own-cut-astra-receipt-binding: a reply naming another draft generation is an incident", async () => {
  await world(async (w) => {
    await incident(
      w,
      request,
      { ...converted(DOC), generation: "821aef3e-057e-4cea-b698-f46e3eb28457" },
      /generation/,
    );
  });
}, 120_000);

test("own-cut-astra-receipt-binding: a reply converting terminal 88 for terminal 55 is an incident", async () => {
  await world(async (w) => {
    const reply = converted(DOC);
    const [only] = reply.targetRecheck.checkedTerminals;
    await incident(
      w,
      request,
      {
        ...reply,
        targetRecheck: {
          ...reply.targetRecheck,
          checkedTerminals: [{ ...only!, elementId: 88, uniqueId: "terminal-88" }],
        },
      },
      /terminal/,
    );
  });
}, 120_000);

test("own-cut-astra-receipt-binding: a passed recheck with unresolved level and system and no terminals is an incident", async () => {
  await world(async (w) => {
    const reply = converted(DOC);
    await incident(
      w,
      request,
      {
        ...reply,
        targetRecheck: {
          ...reply.targetRecheck,
          levelResolved: false,
          systemResolved: false,
          checkedTerminals: [],
        },
      },
      /level/,
    );
  });
}, 120_000);

// ── own-cut-astra-build-match ────────────────────────────────────────────────────────────────

test("own-cut-astra-build-match: a Level 3 automatic new-trunk build never matches a Level 1 existing-draft rehearsal", async () => {
  await world(async (w) => {
    const { alternative, rehearsalRunId } = w;
    const trunk = JSON.stringify({
      name: "new trunk",
      trunk: { from: [0, 0], to: [40, 0] },
      branches: { terminals: [55] },
    });
    await refusedBefore(
      w,
      {
        action: "convert",
        mode: "automatic",
        level: "Level 3",
        intentJson: trunk,
        alternative,
        rehearsalRunId,
      },
      "build.rehearsed-design",
    );
    // Following the recipe, the receipt records what was built from it and claims no match.
    const kept = {
      ...converted(DOC),
      mode: "automatic",
      state: "kept",
      kept: true,
      replaceable: false,
    };
    const res = await w.submit(
      { action: "convert", mode: "automatic", alternative, rehearsalRunId },
      kept,
    );
    expect(res.status, res.text).toBe(202);
    const action = await res.settled();
    if (action.state !== "succeeded") throw Error(JSON.stringify(action));
    const receipt = action.result as any;
    expect(receipt).toMatchObject({
      state: "kept",
      rehearsalRunId,
      request: { action: "convert", mode: "automatic", level: "Level 1" },
    });
    expect(receipt).not.toHaveProperty("rehearsalComparison");
    // No field claims the build matched its rehearsal (the recheck's `documentMatched` is Revit's).
    expect(JSON.stringify(receipt)).not.toMatch(
      /rehearsalComparison|matches(Clearance|Joints)|differences/,
    );
  });
}, 120_000);

// ── own-cut-fable-build-incident-unrecorded ──────────────────────────────────────────────────

test("own-cut-fable-build-incident-unrecorded: a refusal that left residue and lost the draft keeps a durable incident receipt", async () => {
  await world(async (w) => {
    await incident(
      w,
      request,
      { ...lateBlocker(DOC), residueCount: 2, draftRetained: false, reason: "Rollback failed" },
      /residue/,
    );
  });
}, 120_000);

test("own-cut-fable-build-incident-unrecorded: a converted reply with unpaired element identities keeps a durable incident receipt", async () => {
  await world(async (w) => {
    await incident(w, request, { ...converted(DOC), placedUniqueIds: ["duct-321"] }, /unpaired/);
  });
}, 120_000);

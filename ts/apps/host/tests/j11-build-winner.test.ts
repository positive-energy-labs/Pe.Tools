/** Real desktop host, journal, SQLite and CAS. Only the Revit producer is scripted.
 * Native rollback, lookalike ownership and connector geometry still need the R25 proofs. */
import {
  actionReceiptSchema,
  buildReceiptSchema,
  shellTimelineSchema,
  type BuildReceipt,
} from "@pe/host-contracts/agent";
import type { PlacementBuild } from "@pe/host-contracts/generated";
import { HISTORY_POINT_HEADER } from "@pe/host-core/selection";
import { trialIdentity } from "@pe/host-core/rehearsal";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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
const target = { kind: "document", key: DOC, fence: FENCE };
const request = {
  action: "convert",
  level: "Level 1",
  mode: "manual",
  expectedGeneration: converted(DOC).generation,
  expectedTerminalIds: [55],
};
const decode = (bytes: Uint8Array): unknown => JSON.parse(new TextDecoder().decode(bytes));
/** The draft Revit recorded the rehearsal converted (owner-preland-3): builds citing it are pinned to it. */
const REHEARSED = { generation: request.expectedGeneration!, digest: "rehearsed-content" };

function seedSync(root: string) {
  const folder = join(root, "state", "cache", "sync-spool");
  mkdirSync(folder, { recursive: true });
  const id = crypto.randomUUID();
  const basis = (revision: number) => ({ key: DOC, source: DOC, fence: FENCE, revision });
  writeFileSync(
    join(folder, id + ".sync.json"),
    JSON.stringify({
      schema: "pe.sync-occurrence/1",
      id,
      at: "2026-12-17T07:00:00Z",
      before: basis(8),
      after: basis(9),
      status: "succeeded",
      gaps: [],
      writer: { pid: 4242, startedAt: "2026-12-17T06:00:00Z" },
    }),
  );
  writeFileSync(
    join(folder, id + ".capture.json"),
    JSON.stringify({
      schema: "pe.sync-capture/1",
      id,
      outcome: "failed",
      reason: "Capture missed.",
    }),
  );
  return id;
}

function evidence(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db
      .prepare(
        "SELECT ns, key, value FROM kv WHERE ns LIKE 'rehearsal_%' OR ns LIKE 'space_obs%' OR ns LIKE 'sync_occ%' OR ns LIKE 'alternative%' ORDER BY ns, key",
      )
      .all();
  } finally {
    db.close();
  }
}

test("J11 live placement admission, verification, independent receipts, journal replay and offline restart", async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), "pe-build-"));
  const syncId = seedSync(stateRoot);
  const human = mintContext({ kind: "human", via: "local" });
  const page = mintContext({ kind: "page", page: "page:@test/demo" });
  const remote = mintContext({ kind: "human", via: "tailnet" });
  const issued: unknown[] = [];
  let outcome: unknown = null;
  let region: unknown = null;
  let confirmed = true;
  const boot = (sessions: boolean, doc: string = DOC, fence = FENCE) =>
    bootSpaceHost({
      stateRoot,
      doc,
      fence,
      sessions,
      reply: (operation, raw) => {
        if (operation === "revit.detail.space-scene")
          return { evidence: { documentKey: doc, staging: region } };
        if (operation === "placement.build") {
          issued.push(raw);
          return outcome;
        }
        if (operation !== "rehearsal.native-run") return null;
        const bound = z
          .object({ run: z.uuid(), alternative: z.object({ id: z.uuid(), revision: z.int() }) })
          .parse(raw);
        return rehearsalOutcome(
          {
            ...bound,
            documentKey: doc,
            openingFence: fence,
            recipeSha256: "a".repeat(64),
            createdElementIds: [901, 902],
            createdUniqueIds: ["trial-duct", "trial-elbow"],
          },
          {
            region,
            placementReport: PLACEMENT_REPORT,
            state: confirmed ? "confirmed" : "refused",
            placementDraft: REHEARSED,
          },
        );
      },
    });
  let host = await boot(true);
  const read = async (path: string) => {
    const response = await host.get(path, human);
    expect(response.status, new TextDecoder().decode(response.bytes)).toBe(200);
    return decode(response.bytes);
  };
  const builds = () => read("/pe/builds?document=" + encodeURIComponent(DOC));
  const settled = async (id: string) =>
    actionReceiptSchema.array().parse(await read("/actions?id=" + id + "&wait=5000"))[0]!;
  const fork = async (document: string, name: string) => {
    const point = await host.http("/pe/history", { kind: "captured", document }, human);
    expect(point.status, point.text).toBe(200);
    const alt = await host.http(
      "/pe/alternatives",
      { document, point: point.json.id, name },
      human,
    );
    expect(alt.status, alt.text).toBe(200);
    return { id: z.uuid().parse(alt.json.alternativeId), revision: 0 };
  };
  try {
    const alternative = await fork(DOC, "Winner");
    const wrong = await fork("another-model", "Foreign");
    const sibling = await fork(DOC, "Sibling");
    const rehearse = async () => {
      const answer = await host.http(
        "/call",
        {
          key: "rehearsal.run",
          request: {
            kind: "placement-commit",
            alternative,
            placement: { level: request.level, convertDraft: true },
          },
        },
        human,
        { document: DOC },
      );
      expect(answer.status, answer.text).toBe(200);
      expect(answer.json.state).toBe(confirmed ? "confirmed" : "refused");
      return z.uuid().parse(answer.json.run);
    };
    const capture = () =>
      stage(host.stateDir, {
        snapshot: occupiedSnapshot(),
        chunks: [beam.chunk.bytes],
      }).receipt;
    region = capture();
    const scene = await host.http(
      "/call",
      { key: "revit.detail.space-scene", request: { elementIds: [501] } },
      human,
      { document: DOC },
    );
    expect(scene.status, scene.text).toBe(200);
    const observedId = z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .parse(scene.json.evidence.observationId);
    region = capture();
    const rehearsalRunId = await rehearse();
    region = null;
    confirmed = false;
    const unconfirmed = await rehearse();
    const before = evidence(host.dbPath);
    expect(before).toContainEqual(expect.objectContaining({ ns: "sync_occ", key: syncId }));
    const observationId = z
      .string()
      .length(64)
      .parse(before.find((r) => r.ns === "rehearsal_region")?.value);
    expect(before).toContainEqual(expect.objectContaining({ ns: "space_obs", key: observationId }));
    expect(observedId).not.toBe(observationId);
    expect(before).toContainEqual(expect.objectContaining({ ns: "space_obs", key: observedId }));
    const start = host.wire.count();
    const submit = (
      input: unknown,
      who = human,
      headers: Record<string, string> = {},
      extra: Record<string, unknown> = {},
    ) =>
      host.http(
        "/actions",
        { id: crypto.randomUUID(), key, target, input, ...extra },
        who,
        undefined,
        headers,
      );
    const trial = trialIdentity(rehearsalRunId, "trial-duct");
    for (const bad of [
      { intentJson: JSON.stringify({ name: trial }) },
      { expectedTerminalIds: [trialIdentity(rehearsalRunId, 901)] },
      { alternative: { id: trial, revision: 0 } },
      { nested: [{ [trial]: false }] },
      { intentJson: JSON.stringify({ bytesBase64: btoa(trial) }) },
      { intentJson: JSON.stringify({ name: trial }).replace("trial:", "tri\\u0061l:") },
      { nested: { value: btoa(trial) } },
      { observationId },
      { intentJson: JSON.stringify({ observationId }) },
    ]) {
      const res = await submit({ ...request, ...bad });
      expect([res.status, res.json?.error?.code], res.text).toEqual([409, "rehearsal.not-reality"]);
    }
    for (const [extra, code] of [
      [{ alternative: wrong }, "selection.document-mismatch"],
      [{ alternative: sibling, rehearsalRunId }, "rehearsal.not-confirmed"],
      [{ rehearsalRunId: unconfirmed }, "rehearsal.not-confirmed"],
      [{ rehearsalRunId: crypto.randomUUID() }, "rehearsal.unknown"],
    ] as const) {
      const res = await submit({ ...request, ...extra });
      expect([res.status, res.json?.error?.code], res.text).toEqual([409, code]);
    }
    expect(
      (await submit(request, human, { [HISTORY_POINT_HEADER]: crypto.randomUUID() })).status,
    ).toBe(409);
    const badId = await submit(request, human, {}, { id: trial });
    expect([badId.status, badId.json?.error?.code]).toEqual([409, "rehearsal.not-reality"]);
    expect((await submit(request, page)).status).toBe(403);
    expect((await submit(request, remote)).status).toBe(403);
    expect(
      (
        await submit(
          request,
          human,
          {},
          { target: { ...target, fence: { ...FENCE, openId: "closed" } } },
        )
      ).status,
    ).toBe(409);
    expect((await submit(request, human, {}, { target: { kind: "host" } })).status).toBe(409);
    expect(
      (await submit(request, human, {}, { key: "placement.build" })).status,
    ).toBeGreaterThanOrEqual(400);
    expect((await host.get("/pe/builds?document=" + DOC, remote)).status).toBe(403);
    expect(await builds()).toEqual([]);
    expect(host.wire.keys().slice(start)).toEqual([]);

    const receipts: BuildReceipt[] = [];
    // Solve can start without an alternative or rehearsal. Its generation pins the subsequent convert.
    // The scripted draft keeps the rehearsed generation, so the rehearsal still names it; a solve that
    // replaced it refuses every build citing the rehearsal (preland-placement-rehearsal-draft.test.ts).
    const solveId = crypto.randomUUID();
    const solve = {
      action: "solve",
      level: request.level,
      intentJson: JSON.stringify({ terminal: 55 }),
    };
    outcome = {
      ...converted(DOC),
      action: "solve",
      state: "drafted",
      draftRetained: true,
      replaceable: false,
      jointsVerified: false,
      placedElementIds: [],
      placedUniqueIds: [],
      report: "VERDICT: clear to commit.",
    };
    expect((await submit(solve, human, {}, { id: solveId })).status).toBe(202);
    const drafted = await settled(solveId);
    if (drafted.state !== "succeeded") throw Error(JSON.stringify(drafted));
    const draft = buildReceiptSchema.parse(drafted.result);
    expect(draft).toMatchObject({
      state: "drafted",
      generation: request.expectedGeneration,
      alternative: null,
      observationId: null,
      rehearsalRunId: null,
    });
    expect(issued.at(-1)).toEqual({ ...solve, mode: "manual", expectedDocumentKey: DOC });
    receipts.unshift(draft);
    const apply = async (reply: PlacementBuild.Res.Response, useDo = false) => {
      // Citing the rehearsal builds its recipe (Level 1, convert the existing draft) pinned to the draft
      // it converted: no design and no draft of its own.
      const input = {
        mode: reply.mode,
        action: reply.action,
        observationId: observedId,
        alternative,
        rehearsalRunId,
      };
      const id = crypto.randomUUID();
      outcome = reply;
      const at = host.wire.count();
      if (useDo) {
        const res = await host.http(
          "/pe/do",
          { key: "op:" + key, target: { kind: "document", key: DOC }, input, id },
          human,
        );
        expect(res.json, res.text).toMatchObject({
          kind: "executed",
          result: { kind: "receipt", receipt: { id, state: "succeeded" } },
        });
      } else {
        const res = await submit(input, human, {}, { id });
        expect(res.status, res.text).toBe(202);
      }
      const action = await settled(id);
      expect(action, JSON.stringify(action)).toMatchObject({
        id,
        key,
        state: "succeeded",
        steps: [{ key: "placement.build", state: "succeeded" }],
      });
      if (action.state !== "succeeded") throw Error("Placement did not settle");
      const receipt = buildReceiptSchema.parse(action.result);
      expect(receipt.actionReceiptId).toBe(action.id);
      expect(receipt.receiptId).not.toBe(action.id);
      expect(receipt).toMatchObject({
        document: DOC,
        observationId: observedId,
        alternative,
        rehearsalRunId,
        state: reply.state,
        mode: reply.mode,
        action: reply.action,
        seq: receipts.length + 1,
        placed: reply.placedElementIds.map((elementId, i) => ({
          elementId,
          uniqueId: reply.placedUniqueIds[i],
        })),
      });
      expect(JSON.stringify(receipt)).not.toContain("trial:");
      expect(issued.at(-1)).toEqual({
        action: reply.action,
        mode: reply.mode,
        level: request.level,
        expectedGeneration: REHEARSED.generation,
        // Keep acts on the increment converted from the rehearsed draft: Revit binds the digest to the
        // placeholder content that increment records it was converted from (preland-astra-01 #2).
        expectedDraftDigest: REHEARSED.digest,
        expectedDocumentKey: DOC,
      });
      if (!useDo) {
        const replay = await submit(input, human, {}, { id });
        expect(replay.json.result).toEqual(receipt);
      }
      expect(host.wire.keys().slice(at)).toEqual(["placement.build"]);
      receipts.unshift(receipt);
      return receipt;
    };
    const refusal = await apply(lateBlocker(DOC));
    expect(refusal).toMatchObject({
      kept: false,
      replaceable: false,
      draftRetained: true,
      residueCount: 0,
      failureKind: "collision",
      blocker: "Pipe 509",
    });
    expect(JSON.stringify(await settled(refusal.actionReceiptId!))).toContain(
      "Unrelated PEA-TK-PLACE 888 untouched",
    );
    const loop = await apply({
      ...lateBlocker(DOC),
      failureKind: "terminal-loop",
      reason: "Through terminal body",
      blocker: "Terminal 55",
    });
    expect(loop).toMatchObject({
      state: "refused",
      failureKind: "terminal-loop",
      draftRetained: true,
      residueCount: 0,
    });
    const manual = await apply(converted(DOC));
    expect(manual).toMatchObject({
      kept: false,
      replaceable: true,
      jointsVerified: true,
      clearanceVerified: true,
    });
    const kept = { ...converted(DOC), state: "kept", kept: true, replaceable: false } as const;
    expect(await apply({ ...kept, action: "keep" })).toMatchObject({
      kept: true,
      replaceable: false,
    });
    expect(await apply({ ...kept, mode: "automatic" }, true)).toMatchObject({
      kept: true,
      replaceable: false,
    });
    for (const failureKind of ["collision", "joint-failure"] as const) {
      expect(await apply({ ...lateBlocker(DOC), mode: "automatic", failureKind })).toMatchObject({
        failureKind,
        kept: false,
        replaceable: false,
        residueCount: 0,
      });
    }
    expect(evidence(host.dbPath)).toEqual(before);
    expect(await builds()).toEqual(receipts);
    const timeline = await host.http(
      "/pe/reads/value",
      { read: "shell.timeline", args: { document: DOC } },
      human,
    );
    expect(timeline.status, timeline.text).toBe(200);
    const events = shellTimelineSchema.parse(timeline.json.value).events;
    for (const receipt of receipts)
      expect(events).toContainEqual(
        expect.objectContaining({
          label: key,
          source: expect.objectContaining({ owner: "receipt", id: receipt.actionReceiptId }),
        }),
      );
    expect(issued).toHaveLength(receipts.length);
    // A reply from the wrong document or a contradictory success can never manufacture a success
    // receipt: it is kept verbatim as an incident. A malformed reply has no outcome to keep; the sent
    // attempt stays inspectable as an incomplete action.
    for (const [bad, because] of [
      [converted("another-model"), /document another-model/],
      [{ ...converted(DOC), jointsVerified: false }, /verified joints/],
    ] as const) {
      outcome = bad;
      const id = crypto.randomUUID();
      expect((await submit(request, human, {}, { id })).status).toBe(202);
      const action = await settled(id);
      if (action.state !== "succeeded") throw Error(JSON.stringify(action));
      const receipt = buildReceiptSchema.parse(action.result);
      if (receipt.state !== "incident") throw Error(JSON.stringify(receipt));
      expect(receipt.native).toEqual(bad);
      expect(receipt.reasons.join(" ")).toMatch(because);
      receipts.unshift(receipt);
    }
    outcome = { ...converted(DOC), state: "other" };
    const malformed = crypto.randomUUID();
    expect((await submit(request, human, {}, { id: malformed })).status).toBe(202);
    expect(await settled(malformed)).toMatchObject({
      state: "incomplete",
      steps: [{ key: "placement.build", state: "succeeded" }],
    });
    expect(await builds()).toEqual(receipts);
    expect(host.wire.keys().slice(start)).toEqual(
      Array(receipts.length + 1).fill("placement.build"),
    );

    // FE #1: both IDs were accepted above. Switch only the open document, retaining pe.db.
    await host.close();
    const foreign = {
      kind: "document",
      key: "another-model",
      fence: { ...FENCE, openId: "other" },
    };
    host = await boot(true, foreign.key, foreign.fence);
    const initial = host.wire.count();
    for (const evidenceRef of [{ observationId: observedId }, { rehearsalRunId }]) {
      const res = await submit({ ...request, ...evidenceRef }, human, {}, { target: foreign });
      expect([res.status, res.json?.error?.code], res.text).toEqual([
        409,
        "selection.document-mismatch",
      ]);
      expect(host.wire.keys().slice(initial)).toEqual([]);
    }
    expect(await read("/pe/builds?document=" + foreign.key)).toEqual([]);

    await host.close();
    for (const name of ["cache", "cache.db", "cache.db-wal", "cache.db-shm"])
      rmSync(join(host.stateDir, name), { recursive: true, force: true });
    host = await boot(false);
    expect(await builds()).toEqual(receipts);
    for (const receipt of receipts)
      expect(await read("/pe/builds/" + receipt.receiptId)).toEqual(receipt);
    expect(evidence(host.dbPath)).toEqual(before);
    expect((await submit(request)).status).toBe(409);
    expect(host.wire.keys()).toEqual([]);
  } finally {
    await host.close();
    retireContext(human);
    retireContext(remote);
    retireContext(page);
    rmSync(stateRoot, { recursive: true, force: true });
  }
}, 120_000);

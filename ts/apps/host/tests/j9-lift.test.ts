/**
 * J9 · the hold-lift review's counterexamples (`review-lift-counterexamples.test.ts` on `802d6496b`),
 * held fixed. Zero mocks: the real desktop host (`bootSpaceHost`), real `pe.db`, real read door and
 * `RevitRead`, the real worker supervisor with only its `pe-revit` spawn replaced.
 *
 * - A Pod script bundle carrying a trial identity in its Base64 sources is refused like inline text.
 * - Created elements are named from what Revit observed (`createdElementIds`), 64-bit ids included,
 *   and no free text names a created element by a bare ElementId.
 * - The native rehearsal (`rehearsal.native-run`) has no public door; `rehearsal.run` answers
 *   `RehearsalAnswer` everywhere it is published, and through `/pe/do` with Revit's optionals omitted.
 * - A warm worker the SDK will not admit to starts cold; shutdown while busy lands at rest.
 * - Lift3: an outcome is spelled once as it comes in, so a refusal built from the kept run is
 *   spelled too (K1); the bar reads a Pod source under any letter case of its key (B1).
 */
import { native } from "@pe/host-contracts/agent/handle";
import { generatedJsonSchema } from "@pe/host-contracts/native-schemas";
import { parsePeRevitEnvelope } from "@pe/host-contracts/node/pe-revit-cli";
import { trialIdentity } from "@pe/host-core/rehearsal";
import { Cause, Context, Deferred, Effect, Exit, Fiber, Layer, Scope } from "effect";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import {
  RehearsalWorker,
  RehearsalWorkerCli,
  rehearsalWorkerLayer,
} from "../src/local/rehearsal-worker.ts";
import { mintContext } from "../src/page-identity.ts";
import { rehearsalOutcome } from "../../../packages/host-core/tests/j9-fixtures.ts";
import { effectTest } from "./effect-test.ts";
import { ok, opRunOk, queueUnresponsive, scriptedCli } from "./j9-worker-cli.ts";
import { bootSpaceHost } from "./space-host.ts";
import { encodeSolidBoxChunk } from "./space-fixtures.ts";
import {
  DOC,
  FENCE,
  OCCUPIED,
  hostSource,
  scenePsc1,
  sha,
  snapshotOf,
  stage,
} from "./space-snapshot-fixtures.ts";

/** The native rehearsal's wire key: only `dispatchRehearsal` sends it. */
const NATIVE = "rehearsal.native-run";
const human = mintContext({ kind: "human", via: "local" });
const pea = mintContext({ kind: "pea", context: "context-lift", thread: "thread-lift" });

const TRIAL_DUCT = "6f1d2c3b-aaaa-4bbb-8ccc-0123456789ab-000dbba1";
const TRIAL_ELEMENT = 900001;
/** A 64-bit ElementId (Revit 2024+): nine hex digits in its UniqueId's suffix. */
const TRIAL_64_ELEMENT = 4294967297;
const TRIAL_64_UID = "6f1d2c3b-aaaa-4bbb-8ccc-0123456789ab-100000001";
const RECIPE_A = sha(new TextEncoder().encode("recipe-lift-a"));
const RECIPE_B = sha(new TextEncoder().encode("recipe-lift-b"));

type Asked = { run: string; alternative: { id: string; revision: number } };
/** Revit's outcome for the asked run, naming its created elements both ways as Revit observed them. */
const outcomeFor = (
  req: Asked,
  created: { uid: string; id: number } | null,
  over: Record<string, unknown> = {},
  recipeSha256 = RECIPE_A,
) =>
  rehearsalOutcome(
    {
      run: req.run,
      recipeSha256,
      alternative: req.alternative,
      documentKey: DOC,
      openingFence: FENCE,
      createdUniqueIds: created ? [created.uid] : [],
      createdElementIds: created ? [created.id] : [],
    },
    over,
  );
const system = (elementIds: number[]) => ({
  id: 10163824,
  name: "EX 1",
  classification: "ExhaustAir",
  isWellConnected: true,
  baseEquipmentId: null,
  baseEquipmentConnector: null,
  criticalPathLossInWg: 0.1,
  criticalPath: [1],
  sections: [{ number: 1, flowCfm: 100, totalPressureLossInWg: 0.01, elementIds }],
});
/** Everything in a JSON answer outside its trial spellings. */
const outsideTrial = (value: unknown) => JSON.stringify(value).replace(/trial:[^"\s]+/g, "");

const chunkOf = (elementId: number, uniqueId: string) =>
  encodeSolidBoxChunk({
    docKey: DOC,
    elementId,
    uniqueId,
    category: "Ducts",
    box: { minX: 14, minY: 9, minZ: 5, maxX: 16, maxY: 11, maxZ: 7 },
  });
const snapshotFor = (
  token: string,
  elementId: number,
  uniqueId: string,
  chunk: ReturnType<typeof chunkOf>,
) =>
  snapshotOf({
    token,
    revision: 12,
    observedAt: "2026-12-17T09:00:00Z",
    reach: OCCUPIED,
    sources: [hostSource(12)],
    placed: [
      {
        sourceIndex: 0,
        elements: [
          {
            elementId,
            subjectUniqueId: uniqueId,
            chunkSha256: chunk.ref.sha256,
            outcome: "acquired",
            reason: "none",
          },
        ],
      },
    ],
    chunks: [chunk.ref],
  });

/** A host whose Revit answers the native rehearsal with `next`, and a script run with "ran". */
const bootLift = async (prefix: string) => {
  const stateRoot = mkdtempSync(join(tmpdir(), prefix));
  const state = { next: (_req: Asked): unknown => null };
  const host = await bootSpaceHost({
    stateRoot,
    doc: DOC,
    fence: FENCE,
    sessions: true,
    reply: (key, body) => {
      if (key === "scripting.execute") return { status: "Succeeded", output: "ran" };
      return key === NATIVE ? state.next(body as Asked) : null;
    },
  });
  const alternative = async (name: string) => {
    const p0 = (await host.http("/pe/history", { kind: "captured", document: DOC }, human)).json;
    const alt = (await host.http("/pe/alternatives", { document: DOC, point: p0.id, name }, human))
      .json;
    return { id: alt.alternativeId as string, revision: 0 };
  };
  const call = (key: string, request: unknown, as = human) =>
    host.http("/call", { key, request }, as, { document: DOC });
  const close = async () => {
    await host.close();
    rmSync(stateRoot, { recursive: true, force: true });
  };
  return { host, state, alternative, call, close };
};

test("J9 lift (L2): a Pod bundle's Base64 sources naming a trial element are refused on /call and /actions", async () => {
  const { host, state, alternative, call, close } = await bootLift("pe-lift-l2-");
  try {
    state.next = (req) => outcomeFor(req, { uid: TRIAL_DUCT, id: TRIAL_ELEMENT });
    const ran = await call("rehearsal.run", {
      kind: "duct-heal",
      alternative: await alternative("A"),
    });
    expect(ran.status, ran.text).toBe(200);
    const [handedUid] = ran.json.createdUniqueIds as string[];
    const handedElem = trialIdentity(ran.json.run, TRIAL_ELEMENT);
    const podSource = `var uid = "${handedUid}"; var eid = "${handedElem}";`;
    const bundle = {
      files: [{ path: "run.csx", bytesBase64: Buffer.from(podSource, "utf8").toString("base64") }],
    };

    const wireBeforeCall = host.wire.keys().length;
    const podCall = await call("scripting.execute", {
      sourcePath: "run.csx",
      sourceBundle: bundle,
      permissionMode: "ReadOnly",
    });
    expect(podCall.status, podCall.text).toBe(409);
    expect(podCall.text).toContain("rehearsal elements never address real writes");
    expect(host.wire.keys().slice(wireBeforeCall)).toEqual([]);

    const wireBeforeAct = host.wire.keys().length;
    const actionId = crypto.randomUUID();
    await host.http(
      "/actions",
      {
        id: actionId,
        key: "scripting.execute",
        target: { kind: "document", key: DOC, fence: FENCE },
        input: { sourcePath: "run.csx", sourceBundle: bundle, permissionMode: "WriteTransaction" },
      },
      human,
    );
    const settled = await host.get(`/actions?id=${actionId}&wait=5000`, human);
    const [receipt] = JSON.parse(new TextDecoder().decode(settled.bytes)) as unknown[];
    // The journal's reality bar ends the action before any step reaches Revit.
    expect(receipt).toMatchObject({ state: "failed" });
    expect(JSON.stringify(receipt)).toContain("rehearsal elements never address real writes");
    expect(host.wire.keys().slice(wireBeforeAct)).toEqual([]);

    // The bar reads only the bundle's sources: a host note citing the element is not refused.
    const podNote = await host.http(
      "/actions",
      {
        id: crypto.randomUUID(),
        key: "pod.member.write",
        target: { kind: "host" },
        input: { pod: "lift-pod", path: "trial-note.md", content: `Observed ${handedUid}` },
      },
      human,
    );
    expect([podNote.status, podNote.json.state]).toEqual([202, "running"]);
  } finally {
    await close();
  }
}, 120_000);

test("J9 lift (L3): created elements are named from Revit's observed ids, 64-bit included, never bare in text", async () => {
  const { host, state, alternative, call, close } = await bootLift("pe-lift-l3-");
  try {
    // A cancelled run whose created element survived rollback: the standing and the residue's
    // detail (as `RehearsalRunner` writes it) name it, by its trial UniqueId only.
    state.next = (req) =>
      outcomeFor(
        req,
        { uid: TRIAL_DUCT, id: TRIAL_ELEMENT },
        {
          state: "cancelled",
          reason: "Cancelled cooperatively",
          restoration: {
            opened: true,
            revisionBefore: 5,
            revisionAfter: 9,
            opaque: true,
            rollbackSucceeded: false,
            confirmed: false,
            residue: [
              {
                elementId: TRIAL_ELEMENT,
                uniqueId: TRIAL_DUCT,
                kind: "still-present",
                detail: `Element ${TRIAL_DUCT} created during rehearsal still exists after rollback.`,
              },
            ],
            checksPerformed: ["rollback-status", "modified-element-geometry"],
            reason: null,
          },
        },
      );
    const cancelled = await call("rehearsal.run", {
      kind: "duct-heal",
      alternative: await alternative("Leaks"),
    });
    expect(cancelled.status, cancelled.text).toBe(200);
    const uid = trialIdentity(cancelled.json.run, TRIAL_DUCT);
    expect(cancelled.json.state).toBe("incident");
    expect(cancelled.json.reason).toContain(`still-present ${uid}`);
    expect(cancelled.json.restoration.residue[0]).toMatchObject({
      elementId: trialIdentity(cancelled.json.run, TRIAL_ELEMENT),
      uniqueId: uid,
      detail: `Element ${uid} created during rehearsal still exists after rollback.`,
    });
    expect(outsideTrial(cancelled.json)).not.toContain(String(TRIAL_ELEMENT));

    // A 64-bit ElementId, in the answer and in a rehearsed space.query handle beside its UniqueId.
    const alt64 = await alternative("Id64");
    const chunk64 = chunkOf(TRIAL_64_ELEMENT, TRIAL_64_UID);
    const region64 = stage(host.stateDir, {
      snapshot: snapshotFor("trial64", TRIAL_64_ELEMENT, TRIAL_64_UID, chunk64),
      chunks: [chunk64.chunk.bytes],
    });
    state.next = (req) =>
      outcomeFor(
        req,
        { uid: TRIAL_64_UID, id: TRIAL_64_ELEMENT },
        { region: region64.receipt, systems: [system([TRIAL_64_ELEMENT])] },
        RECIPE_B,
      );
    const ran64 = await call("rehearsal.run", { kind: "duct-heal", alternative: alt64 });
    expect(ran64.status, ran64.text).toBe(200);
    const id64 = trialIdentity(ran64.json.run, TRIAL_64_ELEMENT);
    expect(ran64.json.createdUniqueIds).toEqual([trialIdentity(ran64.json.run, TRIAL_64_UID)]);
    expect(ran64.json.createdElementIds).toEqual([id64]);
    expect(ran64.json.systems[0].sections[0].elementIds).toEqual([id64]);
    const slice64 = await call("space.query", {
      alternative: { ...alt64, rehearsal: ran64.json.run },
      question: {
        kind: "slice",
        slice: {
          region: { kind: "box", box: [0, 0, 0, 32, 20, 12] },
          z0: 5.5,
          z1: 6.5,
          maxPieces: 50,
        },
      },
    });
    expect(slice64.status, slice64.text).toBe(200);
    expect(slice64.json.answer.elements[0].handle).toMatchObject({
      uniqueId: trialIdentity(ran64.json.run, TRIAL_64_UID),
      elementId: id64,
    });
    expect(outsideTrial(slice64.json)).not.toContain(String(TRIAL_64_ELEMENT));
  } finally {
    await close();
  }
}, 120_000);

/** `rehearsal.run`'s one published response schema, as `GET /ops` serves it. */
const publishedSchema = async (host: Awaited<ReturnType<typeof bootLift>>["host"]) => {
  const ops = JSON.parse(new TextDecoder().decode((await host.get("/ops", human)).bytes)) as {
    operations: { key: string; responseSchemaJson?: string }[];
  };
  const row = ops.operations.find((o) => o.key === "rehearsal.run")!;
  return generatedJsonSchema(JSON.parse(row.responseSchemaJson!));
};

test("J9 lift (L5): only rehearsal.run is public, with one published answer type; the native key has no door", async () => {
  const { host, state, alternative, call, close } = await bootLift("pe-lift-l5-");
  try {
    const alt = await alternative("Doors");
    const wireBefore = host.wire.keys().length;
    // The native key has no public door: /call, /pe/do, the read door and MCP refuse it, unsent.
    const directCall = await call(NATIVE, { kind: "duct-heal", alternative: alt });
    expect([directCall.status, directCall.json?.error?.code]).toEqual([404, "native.host-owned"]);
    expect(directCall.text).toContain("call that operation instead");
    const directDo = await host.http(
      "/pe/do",
      {
        key: `op:${NATIVE}`,
        target: { kind: "document", key: DOC, fence: FENCE },
        input: { kind: "duct-heal", alternative: alt },
      },
      human,
    );
    expect([directDo.json.kind, directDo.json.code]).toEqual(["refused", "native.host-owned"]);
    const directRead = await host.http(
      "/pe/reads/value",
      {
        read: NATIVE,
        args: {
          request: { kind: "duct-heal", alternative: alt },
          target: { kind: "document", key: DOC, fence: FENCE },
        },
      },
      human,
    );
    expect(directRead.status).toBe(400);
    expect(directRead.text).toContain(`Host read is not registered: ${NATIVE}`);
    const mcp = await host.mcp();
    const viaMcp = await mcp.callTool("pe_read", {
      key: `op:${NATIVE}`,
      documentKey: DOC,
      input: { kind: "duct-heal", alternative: alt },
    });
    expect(viaMcp.isError || viaMcp.parsed.ok === false).toBe(true);
    expect(host.wire.keys().length).toBe(wireBefore);
    // ...and no handle can be minted for either key.
    expect(() => native(NATIVE as never)).toThrow(`Not a catalog Read: ${NATIVE}`);
    expect(() => native("rehearsal.run" as never)).toThrow("Not a catalog Read: rehearsal.run");

    // Discovery lists rehearsal.run once, with the one published schema, and never the native key.
    const opsJson = JSON.parse(new TextDecoder().decode((await host.get("/ops", human)).bytes)) as {
      operations: { key: string; responseTypeName?: string; responseSchemaJson?: string }[];
    };
    const resource = await host.http(
      "/pe/reads/value",
      { read: "host.resource", args: { kind: "ops-catalog" } },
      human,
    );
    expect(resource.status, resource.text).toBe(200);
    const listed: { key: string; responseTypeName?: string; responseSchemaJson?: string }[][] = [
      opsJson.operations,
      resource.json.value.operations,
    ];
    for (const operations of listed) {
      expect(operations.filter((o) => o.key === NATIVE)).toEqual([]);
      expect(operations.filter((o) => o.key === "rehearsal.run")).toHaveLength(1);
    }
    const [opsRow, resourceRow] = listed.map((ops) => ops.find((o) => o.key === "rehearsal.run")!);
    expect(opsRow!.responseTypeName).toBe("RehearsalAnswer");
    expect(resourceRow!.responseSchemaJson).toBe(opsRow!.responseSchemaJson);
    // The web reads this same published schema: `apps/web/src/host/catalog-client.test.ts`.
    expect(host.wire.keys().length).toBe(wireBefore);
  } finally {
    await close();
  }
}, 120_000);

test("J9 lift (L1): /pe/do runs rehearsal.run with Revit's optionals omitted and answers RehearsalAnswer", async () => {
  const { host, state, alternative, call, close } = await bootLift("pe-lift-l1-");
  try {
    const alt = await alternative("Do");
    const wireBefore = host.wire.keys().length;
    const published = await publishedSchema(host);
    // `/pe/do` with every optional Revit omits omitted: executed, and the answer is RehearsalAnswer.
    const chunk = chunkOf(TRIAL_ELEMENT, TRIAL_DUCT);
    const region = stage(host.stateDir, {
      snapshot: snapshotFor("trial", TRIAL_ELEMENT, TRIAL_DUCT, chunk),
      chunks: [chunk.chunk.bytes],
      scene: scenePsc1,
    });
    state.next = (req) =>
      outcomeFor(
        req,
        { uid: TRIAL_DUCT, id: TRIAL_ELEMENT },
        { region: region.receipt, systems: [system([TRIAL_ELEMENT])] },
      );
    const act = await host.http(
      "/pe/do",
      {
        key: "op:rehearsal.run",
        target: { kind: "document", key: DOC, fence: FENCE },
        input: { kind: "duct-heal", alternative: alt },
      },
      human,
    );
    expect(act.status, act.text).toBe(200);
    expect(act.json.kind, act.text).toBe("executed");
    const answer = act.json.result.data;
    expect(answer.createdUniqueIds).toEqual([trialIdentity(answer.run, TRIAL_DUCT)]);
    expect(answer.systems[0].sections[0].elementIds).toEqual([
      trialIdentity(answer.run, TRIAL_ELEMENT),
    ]);
    expect(answer.region).toBeNull();
    expect(Object.hasOwn(answer, "ductHeal")).toBe(false);
    expect(published.safeParse(answer).error?.message).toBeUndefined();

    // The published schema refuses a bare created id and a leaked staging receipt.
    expect(published.safeParse({ ...answer, createdUniqueIds: [TRIAL_DUCT] }).success).toBe(false);
    expect(
      published.safeParse({ ...answer, region: { token: "leaked", chunks: [] } }).success,
    ).toBe(false);

    // Pea on /call gets the same answer type (this run captures no region).
    state.next = (req) =>
      outcomeFor(
        req,
        { uid: TRIAL_DUCT, id: TRIAL_ELEMENT },
        { systems: [system([TRIAL_ELEMENT])] },
      );
    const peaCall = await call("rehearsal.run", { kind: "duct-heal", alternative: alt }, pea);
    expect(peaCall.status, peaCall.text).toBe(200);
    expect(published.safeParse(peaCall.json).error?.message).toBeUndefined();
    expect(host.wire.keys().slice(wireBefore)).toEqual([NATIVE, NATIVE]);
  } finally {
    await close();
  }
}, 120_000);

/* ── Fix-check 2 (`8a7daacf9`): N1, N2, N4 ──────────────────────────────────────────────────── */

const TRIAL_FITTING_ELEMENT = 900002;

test("J9 lift (N1): a placement report names created elements only in their trial spelling", async () => {
  const { state, alternative, call, close } = await bootLift("pe-lift-n1-");
  try {
    // As `DuctPlacer.Commit()` and `DraftWriter` write it into the commit log.
    const placementReport = [
      "COMMIT 'supply-branch' (solved 2026-12-17, source=intent): 1 paths",
      `  takeoff 1: tap emitted by conversion (fitting ${TRIAL_FITTING_ELEMENT})`,
      "PLACED: 2 elements [Ducts 1, Duct Fittings 1]",
      `IDS: ${TRIAL_ELEMENT},${TRIAL_FITTING_ELEMENT}`,
      "COMMITTED.",
    ].join("\n");
    state.next = (req) =>
      rehearsalOutcome(
        {
          run: req.run,
          recipeSha256: RECIPE_A,
          alternative: req.alternative,
          documentKey: DOC,
          openingFence: FENCE,
          createdUniqueIds: [TRIAL_DUCT],
          createdElementIds: [TRIAL_ELEMENT, TRIAL_FITTING_ELEMENT],
        },
        { placementReport },
      );
    const ran = await call("rehearsal.run", {
      kind: "placement-commit",
      placement: { level: "Level 1", convertDraft: true },
      alternative: await alternative("Placement"),
    });
    expect(ran.status, ran.text).toBe(200);
    const [duct, fitting] = [TRIAL_ELEMENT, TRIAL_FITTING_ELEMENT].map((id) =>
      trialIdentity(ran.json.run, id),
    );
    expect(ran.json.placementReport).toContain(`IDS: ${duct},${fitting}`);
    expect(ran.json.placementReport).toContain(`(fitting ${fitting})`);
    // Unrelated numbers stay: path, takeoff and element counts.
    expect(ran.json.placementReport).toContain("PLACED: 2 elements [Ducts 1, Duct Fittings 1]");
    expect(outsideTrial(ran.json)).not.toMatch(/\b90000[12]\b/);
  } finally {
    await close();
  }
}, 120_000);

test("J9 lift (N2): a Pod source with a UTF-16 byte-order mark naming a trial element is refused", async () => {
  const { host, state, alternative, call, close } = await bootLift("pe-lift-n2-");
  try {
    state.next = (req) => outcomeFor(req, { uid: TRIAL_DUCT, id: TRIAL_ELEMENT });
    const ran = await call("rehearsal.run", {
      kind: "duct-heal",
      alternative: await alternative("U16"),
    });
    expect(ran.status, ran.text).toBe(200);
    const podSource = `var uid = "${ran.json.createdUniqueIds[0]}";`;
    const bytes = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(podSource, "utf16le")]);
    const bundle = { files: [{ path: "run.csx", bytesBase64: bytes.toString("base64") }] };

    const wireBefore = host.wire.keys().length;
    const podCall = await call("scripting.execute", {
      sourcePath: "run.csx",
      sourceBundle: bundle,
      permissionMode: "ReadOnly",
    });
    expect(podCall.status, podCall.text).toBe(409);
    expect(podCall.text).toContain("rehearsal elements never address real writes");
    const actionId = crypto.randomUUID();
    await host.http(
      "/actions",
      {
        id: actionId,
        key: "scripting.execute",
        target: { kind: "document", key: DOC, fence: FENCE },
        input: { sourcePath: "run.csx", sourceBundle: bundle, permissionMode: "WriteTransaction" },
      },
      human,
    );
    const settled = await host.get(`/actions?id=${actionId}&wait=5000`, human);
    const [receipt] = JSON.parse(new TextDecoder().decode(settled.bytes)) as unknown[];
    expect(receipt).toMatchObject({ state: "failed" });
    expect(JSON.stringify(receipt)).toContain("rehearsal elements never address real writes");
    expect(host.wire.keys().slice(wireBefore)).toEqual([]);
  } finally {
    await close();
  }
}, 120_000);

test("J9 lift (N4): a surviving element a failed step left is a trial element though Revit's lists are empty", async () => {
  const { state, alternative, call, close } = await bootLift("pe-lift-n4-");
  try {
    // A step created the duct, a later step threw, rollback left it behind: lists empty.
    state.next = (req) =>
      outcomeFor(req, null, {
        state: "incident",
        restoration: {
          opened: true,
          revisionBefore: 5,
          revisionAfter: 9,
          opaque: true,
          rollbackSucceeded: false,
          confirmed: false,
          residue: [
            {
              elementId: TRIAL_ELEMENT,
              uniqueId: TRIAL_DUCT,
              kind: "still-present",
              detail: `Element ${TRIAL_DUCT} created during rehearsal still exists after rollback.`,
            },
          ],
          checksPerformed: ["rollback-status", "modified-element-geometry"],
          reason: null,
        },
        reason: `Rehearsal restoration failed: still-present ${TRIAL_DUCT}.`,
      });
    const ran = await call("rehearsal.run", {
      kind: "duct-heal",
      alternative: await alternative("MidCancel"),
    });
    expect(ran.status, ran.text).toBe(200);
    const uid = trialIdentity(ran.json.run, TRIAL_DUCT);
    expect(ran.json.state).toBe("incident");
    expect(ran.json.restoration.residue[0]).toMatchObject({
      elementId: trialIdentity(ran.json.run, TRIAL_ELEMENT),
      uniqueId: uid,
      detail: `Element ${uid} created during rehearsal still exists after rollback.`,
    });
    expect(ran.json.reason).toContain(uid);
    expect(outsideTrial(ran.json)).not.toContain(TRIAL_DUCT);
    expect(outsideTrial(ran.json)).not.toContain(String(TRIAL_ELEMENT));
  } finally {
    await close();
  }
}, 120_000);

/* ── Spelled once, at the way in (lift3 counterexamples K1, B1) ─────────────────────────────── */

const SLICE = {
  kind: "slice",
  slice: { region: { kind: "box", box: [0, 0, 0, 32, 20, 12] }, z0: 5.5, z1: 6.5, maxPieces: 50 },
} as const;

test("J9 lift3 (K1): a refusal built from a kept run names its created elements only in trial spelling", async () => {
  const { state, alternative, call, close } = await bootLift("pe-lift3-k1-");
  try {
    const created = { uid: TRIAL_DUCT, id: TRIAL_ELEMENT };
    const askAfter = async (over: Record<string, unknown>, name: string) => {
      state.next = (req) => outcomeFor(req, created, over);
      const alt = await alternative(name);
      const ran = await call("rehearsal.run", { kind: "duct-heal", alternative: alt }, pea);
      expect(ran.status, ran.text).toBe(200);
      const asked = await call(
        "space.query",
        { alternative: { ...alt, rehearsal: ran.json.run }, question: SLICE },
        pea,
      );
      return { ran, asked };
    };
    // (a) Revit claims confirmed, a created element is still present: the host demotes it, and its
    // kept reason names the element.
    const a = await askAfter(
      {
        restoration: {
          opened: true,
          revisionBefore: 5,
          revisionAfter: 5,
          opaque: true,
          rollbackSucceeded: true,
          confirmed: true,
          residue: [
            {
              elementId: TRIAL_ELEMENT,
              uniqueId: TRIAL_DUCT,
              kind: "still-present",
              detail: `Element ${TRIAL_DUCT} created during rehearsal still exists after rollback.`,
            },
          ],
          checksPerformed: ["rollback-status", "modified-element-geometry"],
          reason: null,
        },
      },
      "K1a",
    );
    // (b) Revit's own incident reason names a created ElementId.
    const b = await askAfter(
      {
        state: "incident",
        reason: `Rehearsal TransactionGroup.RollBack() threw InvalidOperationException: element ${TRIAL_ELEMENT} is locked.`,
      },
      "K1b",
    );
    for (const { ran, asked } of [a, b]) {
      expect(ran.json.state).toBe("incident");
      expect(asked.status, asked.text).toBe(409);
      expect(asked.text).toContain("rehearsal.not-confirmed");
      expect(outsideTrial(asked.json)).not.toContain(TRIAL_DUCT);
      expect(outsideTrial(asked.json)).not.toContain(String(TRIAL_ELEMENT));
    }
    expect(a.asked.text).toContain(`still-present ${trialIdentity(a.ran.json.run, TRIAL_DUCT)}`);
    expect(b.asked.text).toContain(
      `element ${trialIdentity(b.ran.json.run, TRIAL_ELEMENT)} is locked`,
    );
  } finally {
    await close();
  }
}, 120_000);

test("J9 lift3 (B1): a Pod source under any case of bytesBase64, in any order, is refused before Revit", async () => {
  const { host, state, alternative, call, close } = await bootLift("pe-lift3-b1-");
  try {
    state.next = (req) => outcomeFor(req, { uid: TRIAL_DUCT, id: TRIAL_ELEMENT });
    const ran = await call("rehearsal.run", {
      kind: "duct-heal",
      alternative: await alternative("B1"),
    });
    expect(ran.status, ran.text).toBe(200);
    const [handed] = ran.json.createdUniqueIds as string[];
    const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
    const evil = b64(`var uid = "${handed}";`);
    const benign = b64('var uid = "real";');
    // The SDK binder matches `BytesBase64` ignoring case and keeps the last of two: every order.
    // `/call` does not hold a read's input to the catalog schema (`/actions` does, and refuses the
    // extra key), so the bar is what stops it here.
    for (const file of [
      { path: "run.csx", BytesBase64: evil },
      { path: "run.csx", bytesBase64: benign, BytesBase64: evil },
      { path: "run.csx", BytesBase64: evil, bytesBase64: benign },
    ]) {
      const wireBefore = host.wire.keys().length;
      const sent = await call("scripting.execute", {
        sourcePath: "run.csx",
        sourceBundle: { files: [file] },
        permissionMode: "ReadOnly",
      });
      expect(sent.status, sent.text).toBe(409);
      expect(sent.text).toContain("rehearsal elements never address real writes");
      expect(host.wire.keys().slice(wireBefore)).toEqual([]);
    }
  } finally {
    await close();
  }
}, 120_000);

/* ── L4: the worker supervisor ─────────────────────────────────────────────────────────────── */

const WORKER_JOB = {
  basis: {
    path: "C:/models/Chadds.rvt",
    year: 2025,
    sizeBytes: 1024,
    mtimeMs: 1_700_000_000_000,
    sha256: "a".repeat(64),
  },
  key: NATIVE,
  body: {},
};
const LAUNCH = { cmd: "pe-revit", args: [] };
const verbs = (calls: ReadonlyArray<string>) =>
  calls.map((c) => c.split(" ").slice(0, 2).join(" "));
const workerOn = (cli: Layer.Layer<RehearsalWorkerCli>, scope: Scope.Scope) =>
  Effect.map(Layer.buildWithScope(rehearsalWorkerLayer.pipe(Layer.provide(cli)), scope), (built) =>
    Context.get(built, RehearsalWorker),
  );

effectTest(
  "J9 lift (L4): a warm worker whose Revit died while idle is cleared and starts cold",
  () =>
    Effect.gen(function* () {
      const cli = scriptedCli();
      const worker = yield* workerOn(cli.layer, yield* Scope.Scope);
      cli.script("session start", ok());
      cli.script("doc open", ok());
      cli.script("op run", opRunOk({ run: "r1" }));
      expect(yield* worker.run(WORKER_JOB)).toEqual({ run: "r1" });
      expect(yield* worker.phase).toBe("warm");

      // Its Revit died while idle: the SDK refuses the next op before dispatch, in the recorded frame.
      const frame = JSON.parse(queueUnresponsive("placeholder")) as Record<string, unknown>;
      const sessionGone = (requestId: string) =>
        JSON.stringify({
          ...frame,
          exitCode: 3,
          result: { state: "refused", requestId },
          diagnostics: [
            {
              code: "op.admission-unavailable",
              detail: "Session pe-rehearsal-worker is no longer running.",
              fix: null,
              data: null,
            },
          ],
        });
      cli.calls.length = 0;
      cli.script("op run", sessionGone);
      cli.script("session stop", ok());
      const failed = yield* Effect.exit(worker.run(WORKER_JOB));
      expect(Exit.isFailure(failed) && Cause.squash(failed.cause)).toMatchObject({
        problem: "rehearsal.worker-unavailable",
      });
      expect(yield* worker.phase).toBe("cold");
      expect(verbs(cli.calls)).toEqual(["op run", "session stop"]);

      // The next job warms a fresh worker rather than sending to the dead one.
      cli.calls.length = 0;
      cli.script("session start", ok());
      cli.script("doc open", ok());
      cli.script("op run", opRunOk({ run: "r2" }));
      expect(yield* worker.run(WORKER_JOB)).toEqual({ run: "r2" });
      expect(verbs(cli.calls)).toEqual(["session start", "doc open", "op run"]);
      expect(yield* worker.phase).toBe("warm");
    }),
);

effectTest("J9 lift (L4): host shutdown while the worker is busy lands it at rest, no defect", () =>
  Effect.gen(function* () {
    const opStarted = yield* Deferred.make<void>();
    const releaseOp = yield* Deferred.make<void>();
    const sent: string[] = [];
    const cliLayer = Layer.succeed(
      RehearsalWorkerCli,
      RehearsalWorkerCli.of({
        envelope: (args) =>
          Effect.gen(function* () {
            const verb = `${args[0]} ${args[1]}`;
            sent.push(verb);
            const at = args.indexOf("--request-id");
            const requestId = at >= 0 ? args[at + 1]! : args[2]!;
            if (verb === "op run") {
              yield* Deferred.succeed(opStarted, undefined);
              yield* Deferred.await(releaseOp);
              return parsePeRevitEnvelope(opRunOk({ run: "late" })(requestId), args, LAUNCH);
            }
            return parsePeRevitEnvelope(ok()(requestId), args, LAUNCH);
          }),
      }),
    );
    const scope = yield* Scope.make();
    const worker = yield* workerOn(cliLayer, scope);
    const running = yield* Effect.forkChild(worker.run(WORKER_JOB));
    yield* Deferred.await(opStarted);
    expect(yield* worker.phase).toBe("busy");

    yield* Scope.close(scope, Exit.void);
    yield* Deferred.succeed(releaseOp, undefined);
    const exit = yield* Fiber.await(running);
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) expect(Cause.hasDies(exit.cause)).toBe(false);
    expect(yield* worker.phase).toBe("cold");
    expect(sent).toEqual(["session start", "doc open", "op run", "session stop"]);
    // Closed is closed: a job after shutdown starts no Revit.
    const after = yield* Effect.exit(worker.run(WORKER_JOB));
    expect(Exit.isFailure(after) && Cause.squash(after.cause)).toMatchObject({
      problem: "rehearsal.worker-closed",
    });
    expect(sent).toHaveLength(4);
  }),
);

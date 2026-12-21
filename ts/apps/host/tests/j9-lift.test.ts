import { native } from "@pe/host-contracts/agent/handle";
import { generatedJsonSchema } from "@pe/host-contracts/native-schemas";
import { trialIdentity } from "@pe/host-core/rehearsal";
import { expect, test } from "vite-plus/test";
import { mintContext } from "../src/page-identity.ts";
import { rehearsalOutcome } from "../../../packages/host-core/tests/j9-fixtures.ts";
import { bootRehearsalHost, NATIVE_REHEARSAL, type RehearsalAsk } from "./space-host.ts";
import {
  DOC,
  FENCE,
  scenePsc1,
  sha,
  stage,
  TRIAL_DUCT,
  TRIAL_ELEMENT,
  trialRegion,
} from "./space-snapshot-fixtures.ts";

const human = mintContext({ kind: "human", via: "local" });
const pea = mintContext({ kind: "pea", context: "context-lift", thread: "thread-lift" });

const TRIAL_64_ELEMENT = 4294967297;
const TRIAL_64_UID = "6f1d2c3b-aaaa-4bbb-8ccc-0123456789ab-100000001";
const RECIPE_A = sha(new TextEncoder().encode("recipe-lift-a"));
const RECIPE_B = sha(new TextEncoder().encode("recipe-lift-b"));

const outcomeFor = (
  req: RehearsalAsk,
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
const bootLift = (prefix: string) =>
  bootRehearsalHost(prefix, (key) =>
    key === "scripting.execute" ? { status: "Succeeded", output: "ran" } : null,
  );
const outsideTrial = (value: unknown) => JSON.stringify(value).replace(/trial:[^"\s]+/g, "");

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
    expect(receipt).toMatchObject({ state: "failed" });
    expect(JSON.stringify(receipt)).toContain("rehearsal elements never address real writes");
    expect(host.wire.keys().slice(wireBeforeAct)).toEqual([]);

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
    const alt64 = await alternative("Id64");
    const region64 = stage(
      host.stateDir,
      trialRegion({ elementId: TRIAL_64_ELEMENT, uniqueId: TRIAL_64_UID, token: "trial64" }),
    );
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

const publishedSchema = async (host: Awaited<ReturnType<typeof bootLift>>["host"]) => {
  const ops = JSON.parse(new TextDecoder().decode((await host.get("/ops", human)).bytes)) as {
    operations: { key: string; responseSchemaJson?: string }[];
  };
  const row = ops.operations.find((o) => o.key === "rehearsal.run")!;
  return generatedJsonSchema(JSON.parse(row.responseSchemaJson!));
};

test("J9 lift (L5): only rehearsal.run is public, with one published answer type; the native key has no door", async () => {
  const { host, alternative, call, close } = await bootLift("pe-lift-l5-");
  try {
    const alt = await alternative("Doors");
    const wireBefore = host.wire.keys().length;
    const directCall = await call(NATIVE_REHEARSAL, { kind: "duct-heal", alternative: alt });
    expect([directCall.status, directCall.json?.error?.code]).toEqual([404, "native.host-owned"]);
    expect(directCall.text).toContain("call that operation instead");
    const directDo = await host.http(
      "/pe/do",
      {
        key: `op:${NATIVE_REHEARSAL}`,
        target: { kind: "document", key: DOC, fence: FENCE },
        input: { kind: "duct-heal", alternative: alt },
      },
      human,
    );
    expect([directDo.json.kind, directDo.json.code]).toEqual(["refused", "native.host-owned"]);
    const directRead = await host.http(
      "/pe/reads/value",
      {
        read: NATIVE_REHEARSAL,
        args: {
          request: { kind: "duct-heal", alternative: alt },
          target: { kind: "document", key: DOC, fence: FENCE },
        },
      },
      human,
    );
    expect(directRead.status).toBe(400);
    expect(directRead.text).toContain(`Host read is not registered: ${NATIVE_REHEARSAL}`);
    const mcp = await host.mcp();
    const viaMcp = await mcp.callTool("pe_read", {
      key: `op:${NATIVE_REHEARSAL}`,
      documentKey: DOC,
      input: { kind: "duct-heal", alternative: alt },
    });
    expect(viaMcp.isError || viaMcp.parsed.ok === false).toBe(true);
    expect(host.wire.keys().length).toBe(wireBefore);
    expect(() => native(NATIVE_REHEARSAL as never)).toThrow(
      `Not a catalog Read: ${NATIVE_REHEARSAL}`,
    );
    expect(() => native("rehearsal.run" as never)).toThrow("Not a catalog Read: rehearsal.run");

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
      expect(operations.filter((o) => o.key === NATIVE_REHEARSAL)).toEqual([]);
      expect(operations.filter((o) => o.key === "rehearsal.run")).toHaveLength(1);
    }
    const [opsRow, resourceRow] = listed.map((ops) => ops.find((o) => o.key === "rehearsal.run")!);
    expect(opsRow!.responseTypeName).toBe("RehearsalAnswer");
    expect(resourceRow!.responseSchemaJson).toBe(opsRow!.responseSchemaJson);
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
    const region = stage(host.stateDir, { ...trialRegion(), scene: scenePsc1 });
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

    expect(published.safeParse({ ...answer, createdUniqueIds: [TRIAL_DUCT] }).success).toBe(false);
    expect(
      published.safeParse({ ...answer, region: { token: "leaked", chunks: [] } }).success,
    ).toBe(false);

    state.next = (req) =>
      outcomeFor(
        req,
        { uid: TRIAL_DUCT, id: TRIAL_ELEMENT },
        { systems: [system([TRIAL_ELEMENT])] },
      );
    const peaCall = await call("rehearsal.run", { kind: "duct-heal", alternative: alt }, pea);
    expect(peaCall.status, peaCall.text).toBe(200);
    expect(published.safeParse(peaCall.json).error?.message).toBeUndefined();
    expect(host.wire.keys().slice(wireBefore)).toEqual([NATIVE_REHEARSAL, NATIVE_REHEARSAL]);
  } finally {
    await close();
  }
}, 120_000);

test("J9 lift (N4): a surviving element a failed step left is a trial element though Revit's lists are empty", async () => {
  const { state, alternative, call, close } = await bootLift("pe-lift-n4-");
  try {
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

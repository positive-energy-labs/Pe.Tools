import { generatedJsonSchema } from "@pe/host-contracts/native-schemas";
import { RunRegistry } from "@pe/host-core";
import { Context } from "effect";
import { expect, test } from "vite-plus/test";
import { mintContext } from "../src/page-identity.ts";
import { rehearsalOutcome } from "../../../packages/host-core/tests/j9-fixtures.ts";
import { settle } from "./settle.ts";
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

const RECIPE_A = sha(new TextEncoder().encode("recipe-lift-a"));

/** Revit's outcome for the asked run, naming its created elements both ways as Revit observed them. */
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
/** `rehearsal.run`'s one published response schema, as `GET /ops` serves it. */
const publishedSchema = async (host: Awaited<ReturnType<typeof bootRehearsalHost>>["host"]) => {
  const ops = JSON.parse(new TextDecoder().decode((await host.get("/ops", human)).bytes)) as {
    operations: { key: string; responseSchemaJson?: string }[];
  };
  const row = ops.operations.find((o) => o.key === "rehearsal.run")!;
  return generatedJsonSchema(JSON.parse(row.responseSchemaJson!));
};

test("J9 lift (L5): only rehearsal.run is public, with one published answer type; the native key has no door", async () => {
  const { host, alternative, call, close } = await bootRehearsalHost("pe-lift-l5-");
  try {
    const alt = await alternative("Doors");
    const wireBefore = host.wire.keys().length;
    // The native key has no public door: /call, /pe/do, the read door and MCP refuse it, unsent.
    const directCall = await call(NATIVE_REHEARSAL, { kind: "duct-heal", alternative: alt });
    expect([directCall.status, directCall.json?.error?.code]).toEqual([404, "read.contract"]);
    const action = await host.http(
      "/actions",
      {
        id: crypto.randomUUID(),
        key: NATIVE_REHEARSAL,
        target: { kind: "document", key: DOC, fence: FENCE },
        input: { kind: "duct-heal", alternative: alt },
      },
      human,
    );
    expect([action.status, action.json?.error?.code], action.text).toEqual([
      409,
      "capability.not-actionable",
    ]);
    const directDo = await host.http(
      "/pe/do",
      {
        key: `op:${NATIVE_REHEARSAL}`,
        target: { kind: "document", key: DOC, fence: FENCE },
        input: { kind: "duct-heal", alternative: alt },
      },
      human,
    );
    expect([directDo.json.kind, directDo.json.code]).toEqual([
      "refused",
      "capability.not-actionable",
    ]);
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
    const connected = JSON.parse(
      new TextDecoder().decode((await host.get("/ops?session=revit-space-session", human)).bytes),
    );
    expect(connected.nativeBoundKeys).toContain(NATIVE_REHEARSAL);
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
      connected.operations,
      opsJson.operations,
      resource.json.value.operations,
    ];
    for (const operations of listed) {
      expect(operations.filter((o) => o.key === NATIVE_REHEARSAL)).toEqual([]);
      expect(operations.filter((o) => o.key === "rehearsal.run")).toHaveLength(1);
    }
    const [, opsRow, resourceRow] = listed.map(
      (ops) => ops.find((o) => o.key === "rehearsal.run")!,
    );
    expect(opsRow!.responseTypeName).toBe("RehearsalOutcome");
    expect(resourceRow!.responseSchemaJson).toBe(opsRow!.responseSchemaJson);
    // The web reads this same published schema: `apps/web/src/host/catalog-client.test.ts`.
    expect(
      host.wire
        .keys()
        .slice(wireBefore)
        .every((key) => key === "host.ops.catalog"),
    ).toBe(true);
  } finally {
    await close();
  }
}, 120_000);

test("J9 lift (L1): /pe/do runs rehearsal.run with Revit's optionals omitted and answers RehearsalOutcome", async () => {
  const { host, state, alternative, call, close } = await bootRehearsalHost("pe-lift-l1-");
  try {
    const alt = await alternative("Do");
    const wireBefore = host.wire.keys().length;
    const published = await publishedSchema(host);
    // `/pe/do` with every optional Revit omits omitted: executed, and the answer is RehearsalOutcome.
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
    expect(answer.createdUniqueIds).toEqual([TRIAL_DUCT]);
    expect(answer.systems[0].sections[0].elementIds).toEqual([TRIAL_ELEMENT]);
    expect(answer.region).toBeNull();
    expect(Object.hasOwn(answer, "ductHeal")).toBe(false);
    expect(published.safeParse(answer).error?.message).toBeUndefined();

    // The published schema refuses an invalid created id and a leaked staging receipt.
    expect(published.safeParse({ ...answer, createdElementIds: [TRIAL_DUCT] }).success).toBe(false);
    expect(
      published.safeParse({ ...answer, region: { token: "leaked", chunks: [] } }).success,
    ).toBe(false);

    // Rehearsal retains evidence, so Pea between turns cannot dispatch it.
    const pea = { kind: "pea", context: "context-lift", thread: "thread-lift" } as const;
    const request = { kind: "duct-heal", alternative: alt };
    const denied = await call("rehearsal.run", request, mintContext(pea));
    expect([denied.status, denied.json?.error?.code], denied.text).toEqual([403, "run.none"]);
    expect(host.wire.rehearsals).toHaveLength(1);

    // The same Pea in a running turn gets the published answer type (no region).
    const run = { thread: pea.thread, turn: "turn-lift" };
    await settle(Context.get(host.context, RunRegistry).open(run, [], false));
    state.next = (req) =>
      outcomeFor(req, { uid: TRIAL_DUCT, id: 4294967297 }, { systems: [system([4294967297])] });
    const peaCall = await call("rehearsal.run", request, mintContext({ ...pea, run, root: run }));
    expect(peaCall.status, peaCall.text).toBe(200);
    expect(peaCall.json.createdElementIds).toEqual([4294967297]);
    expect(published.safeParse(peaCall.json).error?.message).toBeUndefined();
    expect(
      host.wire
        .keys()
        .slice(wireBefore)
        .filter((k) => k !== "host.ops.catalog"),
    ).toEqual([NATIVE_REHEARSAL, NATIVE_REHEARSAL]);
    expect(host.wire.rehearsals).toEqual(
      [1, 2].map(() => ({ via: "rehearsal.run", target: { key: DOC, fence: FENCE } })),
    );
  } finally {
    await close();
  }
}, 120_000);

import { sha256Hex } from "@pe/host-core";
import { citedDocument, readDecisions } from "@pe/host-core/decisions";
import { Effect } from "effect";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { supplyDecision } from "@pe/rooms-contract/product";
import { decisionPlace } from "../src/decisions-verbs.ts";
import { DOC_KEY, SESSION_ID } from "./action-host.ts";
import { settle } from "./effect-test.ts";
import {
  bootRooms,
  FOLDER,
  reportBytes,
  reportRow,
  reportSystem,
  SET,
  type House,
} from "./rooms-house-world.ts";

const PLANS = [
  {
    view: "plan-1",
    level: "Level 1",
    name: "Level 1",
    rooms: ["Kitchen", "Hall", "Office"],
    zone: "Living Zone",
  },
  { view: "plan-2", level: "Level 2", name: "Level 2", rooms: ["Open Office", "Store"] },
  { view: "plan-3", level: "Roof", name: "Roof", rooms: [], fails: "This plan has no level." },
];
const FIRST = [
  reportRow(1, "Kitchen", 120, 150),
  reportRow(2, "Hall north", 40, 30),
  reportRow(3, "Hall south", 60, 50, 2),
  reportRow(4, "Offices", 300, 200),
  reportRow(5, "Plant", 90, 80),
];
const REVISED = [
  reportRow(1, "Kitchen", 140, 150),
  ...FIRST.slice(1, 2),
  reportRow(3, "Hall south", 60, 95, 2),
  ...FIRST.slice(3),
];
const id = (n: number) => `name:["${n}"]`;
const room = (house: House, name: string) => house.rooms.find((row) => row.name === name)!;

test("One native read lists the house, and a report chosen for the project is matched, accepted, revised, kept and withdrawn from two computers", async () => {
  let refusal: string | null = null;
  const a = await bootRooms({ plans: PLANS, refusal: () => refusal });
  const path = join(a.isolatedRoot, "clinic.r10");
  writeFileSync(path, reportBytes(FIRST));
  const match = async (name: string, parts: object[]) => {
    const row = room(await a.house(), name);
    return a.act("rooms.match", { room: row.subject, parts, saw: row.matchSaw });
  };
  const accept = async (name: string, over: object = {}) => {
    const house = await a.house();
    const row = room(house, name);
    return a.act("rooms.accept-cfm", {
      room: row.subject,
      report: house.report.sha256,
      cfm: row.offer?.CFMSupplyActual ?? 0,
      saw: row.cfmSaw,
      ...over,
    });
  };
  try {
    const bare = await a.house();
    expect(a.asked).toEqual([{ key: "rooms.snapshot", body: {} }]);
    expect(bare.rooms.map(({ name, level }) => [name, level])).toEqual([
      ["Kitchen", "Level 1"],
      ["Hall", "Level 1"],
      ["Office", "Level 1"],
      ["Open Office", "Level 2"],
      ["Store", "Level 2"],
    ]);
    expect(bare.unread).toEqual([
      { reason: expect.stringContaining("This plan has no level."), plans: ["Roof · Roof"] },
    ]);
    expect(await match("Kitchen", [{ id: id(1) }])).toMatchObject({
      state: "refused",
      error: expect.stringContaining("choose one first"),
    });

    await a.chooseReport(path);
    expect((await a.house()).report.rooms).toHaveLength(5);
    expect(await match("Kitchen", [{ id: id(9) }])).toMatchObject({ state: "refused" });
    expect(await accept("Kitchen")).toMatchObject({
      error: expect.stringContaining("not matched to a report room"),
    });
    for (const [name, parts] of [
      ["Kitchen", [{ id: id(1) }]],
      ["Hall", [{ id: id(2) }, { id: id(3) }]],
      ["Office", [{ id: id(4) }]],
      ["Open Office", [{ id: id(4) }]],
    ] as const)
      expect(await match(name, [...parts])).toMatchObject({ state: "succeeded" });
    let house = await a.house();
    expect(room(house, "Hall").offer).toEqual({
      CFMSupplyActual: 100,
      CFMSupplyCooling: 100,
      CFMSupplyHeating: 80,
    });
    expect(room(house, "Store")).toMatchObject({ parts: [], offer: null, blocked: null });
    for (const name of ["Office", "Open Office"])
      expect(room(house, name)).toMatchObject({
        offer: null,
        blocked: "104 Offices is 2 rooms here; give each its share",
      });
    expect(await accept("Office", { cfm: 300 })).toMatchObject({
      error: expect.stringContaining("give each its share"),
    });
    await match("Office", [{ id: id(4), share: 0.4 }]);
    await match("Open Office", [{ id: id(4), share: 0.5 }]);
    expect(room(await a.house(), "Office").blocked).toContain("make 90%, not 100%");
    await match("Open Office", [{ id: id(4), share: 0.6 }]);
    house = await a.house();
    expect(room(house, "Office").offer?.CFMSupplyActual).toBe(120);
    expect(room(house, "Open Office").offer?.CFMSupplyActual).toBe(180);

    expect(await accept("Kitchen", { cfm: 121 })).toMatchObject({
      error: expect.stringContaining("Nothing was recorded"),
    });
    const stored = join(a.project, "Pe.Tools", ".pe");
    for (const name of ["Kitchen", "Hall", "Office", "Open Office"])
      expect(await accept(name)).toMatchObject({ state: "succeeded" });
    expect(await accept("Kitchen", { saw: [] })).toMatchObject({
      state: "failed",
      error: expect.stringContaining("have not seen"),
    });
    const sha256 = sha256Hex(readFileSync(path));
    expect(readdirSync(join(stored, "blobs"))).toEqual([sha256]);
    house = await a.house();
    expect(house.rooms.map(({ review }) => review?.state ?? null)).toEqual([
      "unchanged",
      "unchanged",
      "unchanged",
      "unchanged",
      null,
    ]);

    writeFileSync(path, reportBytes(REVISED));
    expect(room(await a.house(), "Kitchen").review?.state).toBe("unchanged");
    await a.chooseReport(path);
    house = await a.house();
    const changed = house.rooms.flatMap(({ name, review }) =>
      review?.state === "changed" ? [[name, review.changes]] : [],
    );
    const cfm = (value: number) => ({ value, unit: "cfm" });
    expect(changed).toEqual([
      [
        "Kitchen",
        [
          {
            label: "101 Kitchen",
            field: "CFMSupplyActual",
            recorded: cfm(120),
            current: cfm(140),
          },
          {
            label: "101 Kitchen",
            field: "CFMSupplyCooling",
            recorded: cfm(120),
            current: cfm(140),
          },
        ],
      ],
      [
        "Hall",
        [
          {
            label: "103 Hall south",
            field: "CFMSupplyHeating",
            recorded: cfm(50),
            current: cfm(95),
          },
        ],
      ],
    ]);
    expect(room(house, "Kitchen").accepted.map(({ cfm }) => cfm)).toEqual([120]);

    const read = await a.consume("rooms.cfm");
    if (!read.ok) throw Error(read.reason);
    expect(read.declaration.fields.supply?.unit).toBe("cfm");
    expect(read.rows.get(room(house, "Kitchen").subject as never)).toEqual({
      label: "Kitchen",
      values: {
        supply: cfm(120),
        level: { value: "Level 1" },
        decision: { value: room(house, "Kitchen").inEffect },
        contested: { value: false },
        review: { value: "changed" },
        zone: { value: "UniqueId:region-living-zone" },
        area: { value: 180, unit: "ft²" },
        system: { value: id(31) },
      },
      facts: { outline: room(house, "Kitchen").outer, noSystem: null },
    });
    expect(room(house, "Kitchen").zone?.name).toBe("Living Zone");
    expect(read.rows.get(room(house, "Hall").subject as never)).toMatchObject({
      values: { system: { value: null } },
      facts: { noSystem: "its report rooms are on 2 systems" },
    });
    const systems = await a.consume("loads.systems");
    if (!systems.ok) throw Error(systems.reason);
    expect(systems).toMatchObject({ sha256: house.report.sha256, facts: { origin: "imported" } });
    expect([...systems.rows.keys()]).toEqual([id(31), id(32)]);
    expect(read.rows.get(room(house, "Store").subject as never)?.values.supply).toEqual({
      value: null,
      unit: "cfm",
    });

    const sha = await a.coworker(room(house, "Hall"), 95);
    await expect
      .poll(async () => room(await a.house(), "Hall"), { timeout: 5_000 })
      .toMatchObject({ inEffect: sha, accepted: [{ cfm: 95, by: "ben@firm" }] });

    const pea = await a.pea();
    const on = { documentKey: DOC_KEY, session: SESSION_ID };
    const search = await pea.callTool("pe_find", { query: "rooms", kind: "tool" });
    const [tool] = search.parsed.matches as { key: string }[];
    expect(tool.key).toBe("route:rooms.open");
    const sheet = await pea.callTool("pe_read", { key: tool.key.replace(".open", ""), ...on });
    const { graph, handle } = sheet.parsed.result as any;
    const readHouse = async (): Promise<House> => {
      const answer = await pea.callTool("pe_read", {
        key: "route:reads.value",
        input: { read: "rooms.house", args: { target: DOC_KEY } },
      });
      expect(answer.parsed, answer.text).toMatchObject({ ok: true });
      return (answer.parsed.result as any).value;
    };
    const does = async (verb: string, input: object) => {
      const { key, input: schema } = graph.verbs[verb];
      expect(Object.keys(schema.properties)).toEqual(expect.arrayContaining(Object.keys(input)));
      expect(Object.keys(input)).toEqual(expect.arrayContaining(schema.required));
      const done = await pea.callTool("pe_do", { key, ...on, input });
      expect(done.parsed, done.text).toMatchObject({ ok: true });
      const row = ((await a.decisions()) as any).decisions.find((d: any) => d.waiting);
      expect(row.inEffect).toBeNull();
      expect(await a.act(verb, { ...input, saw: row.replaces })).toMatchObject({
        state: "succeeded",
      });
    };
    house = await readHouse();
    const store = room(house, "Store");
    await does("rooms.match", {
      room: store.subject,
      parts: [{ id: id(5) }],
      saw: store.matchSaw,
      work: handle,
    });
    house = await readHouse();
    const { sha256: report } = house.report;
    await does("rooms.accept-cfm", {
      room: store.subject,
      use: "CFMSupplyActual",
      report,
      cfm: 90,
      saw: [],
    });
    expect(room(await a.house(), "Store")).toMatchObject({
      accepted: [{ cfm: 90 }],
      review: { state: "unchanged" },
    });

    refusal = "Pe.Rhvac.Tool timed out after 120s";
    await a.documentChanged(2);
    expect((await a.house()).report.error).toBeNull();
    writeFileSync(path, reportBytes(REVISED, [reportSystem(31, 1)]));
    await a.chooseReport(path);
    house = await a.house();
    expect(house.report.error).toBe(refusal);
    expect(house.rooms).toHaveLength(5);
    expect(room(house, "Kitchen")).toMatchObject({
      accepted: [{ cfm: 120 }],
      review: { state: "cant-check", reason: refusal },
    });
    writeFileSync(path, reportBytes(REVISED));
    await a.chooseReport(path);
  } finally {
    await a.close();
  }

  const other = mkdtempSync(join(tmpdir(), "pe-rooms-ben-"));
  symlinkSync(join(a.isolatedRoot, "shared-drive"), join(other, "shared-drive"));
  const b = await bootRooms({ plans: PLANS, isolatedRoot: other, person: "ben@firm" });
  try {
    const shared = sha256Hex(Buffer.from(reportBytes(REVISED)));
    const blob = join(b.project, "Pe.Tools", ".pe", "blobs", shared);
    renameSync(blob, join(other, "not-synced-yet"));
    expect((await b.house()).report).toMatchObject({
      sha256: null,
      error: expect.stringContaining("may still be arriving"),
    });
    renameSync(join(other, "not-synced-yet"), blob);
    await expect
      .poll(async () => (await b.house()).report, { timeout: 5_000 })
      .toMatchObject({ fileName: "clinic.r10", sha256: shared, error: null });
    const seen = room(await b.house(), "Kitchen");
    expect(seen).toMatchObject({
      accepted: [
        {
          cfm: 120,
          by: "ana@firm",
          citations: [{ sha256: sha256Hex(Buffer.from(reportBytes(FIRST))), label: "clinic.r10" }],
        },
      ],
      review: { state: "changed" },
    });
    const [place, all] = await settle(
      Effect.gen(function* () {
        const place = yield* decisionPlace(FOLDER, SET);
        return [place, yield* readDecisions(place)] as const;
      }).pipe(Effect.provide(b.services)),
    );
    const held = all.decisions.find((entry) => entry.inEffect?.sha256 === seen.inEffect);
    const decision = held?.inEffect?.decision;
    if (decision?.kind !== "value") throw Error("Ben cannot see Ana's value");
    expect(decision).toMatchObject({
      why: "From the load report clinic.r10",
      unit: "cfm",
      basis: {
        calc: "rooms.supply-from-report@1/CFMSupplyActual",
        covers: [seen.subject],
        inputs: [
          { reading: "loads.report", subject: id(1), values: { CFMSupplyActual: { value: 120 } } },
        ],
      },
    });
    const opened = await settle(
      citedDocument(place, decision.citations![0]!.sha256).pipe(Effect.provide(b.services)),
    );
    expect(new TextDecoder().decode(opened)).toBe(reportBytes(FIRST));

    const { basis, fingerprints, citations } = seen.keep!;
    const keep = {
      ...supplyDecision(seen),
      kind: "value",
      value: 120,
      unit: "cfm",
      why: "Measured on site.",
      basis,
      fingerprints,
      citations,
    };
    expect(await b.act("decisions.record", { decision: keep, saw: seen.cfmSaw })).toMatchObject({
      state: "succeeded",
    });
    let kept = room(await b.house(), "Kitchen");
    expect(kept).toMatchObject({
      accepted: [{ cfm: 120, by: "ben@firm", citations: [{ sha256: shared }] }],
      review: { state: "unchanged" },
      keep: null,
    });

    const path = join(other, "clinic.r10");
    writeFileSync(path, reportBytes([reportRow(1, "Kitchen", 155, 150), ...REVISED.slice(1)]));
    await b.chooseReport(path);
    kept = room(await b.house(), "Kitchen");
    expect(kept.review).toMatchObject({ state: "changed" });
    expect(
      await b.act("decisions.record", {
        decision: { kind: "withdrawal", ...supplyDecision(kept), why: "" },
        saw: kept.cfmSaw,
      }),
    ).toMatchObject({ state: "succeeded" });
    expect(room(await b.house(), "Kitchen")).toMatchObject({
      accepted: [],
      inEffect: null,
      contested: false,
      review: null,
      offer: { CFMSupplyActual: 155 },
    });
    writeFileSync(path, reportBytes([reportRow(1, "Garage", 120, 150), ...FIRST.slice(1)]));
    await b.chooseReport(path);
    expect(room(await b.house(), "Kitchen").blocked).toBe(
      "101 Kitchen is now called 101 Garage in the report; match it again",
    );
  } finally {
    await b.close();
  }
});

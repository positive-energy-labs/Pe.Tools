import { routeAddress, subjectCode, subjectRefCodeSchema } from "@pe/host-contracts/agent";
import { decisionSubject } from "@pe/host-contracts/agent/decision-key";
import { CALCULATED_MARK, houseChoice, NO_TABLES } from "@pe/loads-contract/calculated-loads";
import {
  IMPORTED_MARK,
  reportChoice,
  reportRoomFields,
  type ImportedLoadReport,
} from "@pe/loads-contract/imported-report";
import { regionCode, SUPPLY, supplyDecision } from "@pe/rooms-contract/product";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { loadFiles } from "./rooms.inputs.ts";
import type { Output } from "./src/host.ts";
import { withRevit, type Proof } from "./src/with-revit.ts";

type House = Output<"rooms.house">;
type Room = House["rooms"][number];
type ReportRoom = ImportedLoadReport["rooms"][number];

const MODEL = { year: 2026, model: "snowdon-26", host: { web: true } };
const USE = "CFMSupplyActual";
const USES = Object.keys(SUPPLY) as (keyof typeof SUPPLY)[];
const FIELDS = Object.keys(reportRoomFields);

const PLANS = `using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Mechanical;
Result(((Newtonsoft.Json.Linq.JArray)Input["views"]!).Select(id => (ViewPlan)doc.GetElement(id.ToString())).Select(view => {
    var air = new FilteredElementCollector(doc, view.Id).OfCategory(BuiltInCategory.OST_DuctTerminal).OfClass(typeof(FamilyInstance)).Cast<FamilyInstance>()
        .Where(e => e.LevelId == view.GenLevel?.Id && e.Location is LocationPoint)
        .Select(e => new { At = ((LocationPoint)e.Location).Point, System = e.MEPModel?.ConnectorManager?.Connectors.Cast<Connector>()
            .Select(c => c.MEPSystem).OfType<MechanicalSystem>().FirstOrDefault(s => s.SystemType == DuctSystemType.SupplyAir)?.Name }).ToList();
    return new { view = view.UniqueId, count = air.Count, x = air.Select(t => t.At.X).DefaultIfEmpty().Average(), y = air.Select(t => t.At.Y).DefaultIfEmpty().Average(),
        supply = air.Where(t => t.System is not null).Select(t => new { x = t.At.X, y = t.At.Y, system = t.System }).FirstOrDefault() };
}).OrderByDescending(row => row.count).ToList());
`;
const REGIONS = `using Autodesk.Revit.DB;
var view = (ViewPlan)doc.GetElement(Arg<string>("view"));
var type = new FilteredElementCollector(doc).OfClass(typeof(FilledRegionType)).FirstElementId();
double x = Arg<double>("x"), y = Arg<double>("y");
CurveLoop Loop(params (double X, double Y)[] at) => CurveLoop.Create(at.Select((p, i) => (Curve)Line.CreateBound(
    new XYZ(x + p.X, y + p.Y, 0), new XYZ(x + at[(i + 1) % at.Length].X, y + at[(i + 1) % at.Length].Y, 0))).ToList());
var made = new List<string>();
Transact("Draw two designer regions", () => {
    made.Add(FilledRegion.Create(doc, type, view.Id, new List<CurveLoop> { Loop((0, 0), (24, 0), (24, 8), (10, 8), (10, 16), (0, 16)) }).UniqueId);
    made.Add(FilledRegion.Create(doc, type, view.Id, new List<CurveLoop> { Loop((30, 0), (40, 0), (40, 16), (30, 16)) }).UniqueId);
});
var seen = new FilteredElementCollector(doc, view.Id).OfClass(typeof(FilledRegion)).Select(e => e.UniqueId).ToHashSet();
Result(new { made, visible = made.All(seen.Contains) });
`;

const byName = <T extends { name: string | null }>(rows: readonly T[]) =>
  new Map(rows.map((row) => [row.name!, row]));
const partId = ({ identifier }: Pick<ReportRoom, "identifier">) =>
  decisionSubject({ keyKind: "name", key: [String(identifier)] });
const number = (room: ReportRoom | undefined, field: string) => room?.values[field]?.value;
const cfmOf = (room: ReportRoom) => Number(number(room, USE));
const airflowMoved = (was: ReportRoom, now: ReportRoom | undefined) =>
  !now || USES.some((use) => number(was, use) !== number(now, use));
const between = (text: string, from: string, to: string) => {
  const start = text.indexOf(from);
  const end = text.indexOf(to, start);
  return start < 0 ? "" : text.slice(start, end < 0 ? undefined : end);
};
const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

let files: ReturnType<typeof loadFiles>;
beforeAll(() => {
  files = loadFiles();
});
afterAll(() => files && rmSync(files.folder, { recursive: true, force: true }));

async function openProject({ host, shared, script }: Proof, name: string) {
  const project = `Projects/${name}`;
  mkdirSync(join(shared, project), { recursive: true });
  await host.run("project.home.set", { path: project });
  const [v1, v2] = [
    await host.run("loads.report", { path: files.v1 }),
    await host.run("loads.report", { path: files.v2 }),
  ];
  expect(v1.source.sha256).not.toBe(v2.source.sha256);
  const { levels } = await host.run("rooms.plans", {});
  const views = levels.flatMap(
    (level) => level.views.find(({ type }) => type === "FloorPlan")?.view ?? [],
  );
  type Plan = {
    view: string;
    x: number;
    y: number;
    supply: { x: number; y: number; system: string } | null;
  };
  return { project, v1, v2, plans: await script<Plan[]>(PLANS, { input: { views } }) };
}

const draw = ({ host }: Proof, view: string, name: string, x: number, y: number, width = 10) =>
  host.stage("rooms.draw", {
    view,
    name,
    loops: [
      [
        [x, y],
        [x + width, y],
        [x + width, y + 10],
        [x, y + 10],
      ],
    ],
  });

async function matchAndAccept({ host }: Proof, rooms: readonly ReportRoom[]) {
  const drawn = byName((await host.run("rooms.house", {})).rooms);
  for (const room of rooms) {
    const { subject, matchSaw } = drawn.get(room.name!)!;
    await host.run("rooms.match", {
      room: subject,
      parts: [{ id: partId(room) }],
      saw: matchSaw,
    });
  }
  const matched = await host.run("rooms.house", {});
  const offered = byName(matched.rooms);
  for (const room of rooms) {
    const { subject, offer, cfmSaw } = offered.get(room.name!)!;
    for (const use of USES) expect(offer![use] ?? 0).toBeCloseTo(Number(number(room, use) ?? 0), 2);
    await host.run("rooms.accept-cfm", {
      room: subject,
      use: USE,
      report: matched.report.sha256!,
      cfm: offer![USE]!,
      saw: cfmSaw,
    });
  }
  const held = await host.run("rooms.house", {});
  const rows = byName(held.rooms);
  for (const room of rooms)
    expect(rows.get(room.name!)).toMatchObject({
      accepted: [{ cfm: cfmOf(room) }],
      review: { state: "unchanged" },
    });
  return held;
}

function hostSays({ host }: Proof, name: string) {
  const ask = async (what: string, answer: () => Promise<unknown>) => {
    const from = Date.now();
    const said = await Promise.race([
      answer().then((value) => JSON.stringify(value), String),
      delay(20_000, "no answer in 20 s"),
    ]);
    return `${what}, asked ${new Date(from).toISOString()}, ${Date.now() - from} ms: ${said}`;
  };
  const receipts = async () => {
    type Row = { key: string; id: string; state: string; startedAt: string; error?: string };
    const rows = (await (await host.fetch("/actions")).json()) as Row[];
    return rows
      .filter(({ key }) => key === "decisions.record")
      .map(({ id, state, startedAt, error }) => ({ id, state, startedAt, error }));
  };
  const house = async () => {
    const { accepted, review, keep } = byName((await host.run("rooms.house", {})).rooms).get(name)!;
    return { keep: keep !== null, review: review?.state, written: accepted.map(({ at }) => at) };
  };
  return [ask("decisions.record", receipts), ask("rooms.house", house)];
}

async function peerAgrees(proof: Proof, project: string, report: ImportedLoadReport) {
  const { host, shared } = proof;
  const place = { folder: project, set: (await host.run("project.home.get", {})).set! };
  const mine = await host.run("decisions.read", place);
  expect(mine).toMatchObject({ decisions: expect.arrayContaining([expect.anything()]) });
  const peer = await proof.peer();
  expect(await peer.run("decisions.read", place)).toEqual(mine);
  const kept = join(".pe", "blobs", report.source.sha256);
  const folder = join(shared, project);
  const blob = readdirSync(folder, { recursive: true, encoding: "utf8" }).find((path) =>
    path.endsWith(kept),
  );
  expect(blob, `no ${kept} in ${project}`).toBeDefined();
  const path = join(folder, blob!);
  expect(sha256(path)).toBe(report.source.sha256);
  const theirs = await peer.run("loads.report", { path });
  expect(theirs.source.sha256).toBe(report.source.sha256);
  expect(theirs.rooms).toEqual(report.rooms);
}

test(
  "four rooms: a revised report flags only what changed, in Rooms, in Ducts and for a second Host",
  { timeout: 1_200_000 },
  withRevit(MODEL, async (p) => {
    const { host } = p;
    const copy = await p.script<{ detached: boolean; workshared: boolean }>(
      "Result(new { detached = doc.IsDetached, workshared = doc.IsWorkshared });",
    );
    expect(copy.detached || !copy.workshared).toBe(true);
    const { project, v1, v2, plans } = await openProject(p, "four-rooms");
    const wanted = v1.rooms.slice(0, 4);
    expect(wanted).toHaveLength(4);
    const revised = new Map(v2.rooms.map((room) => [room.identifier, room]));
    const [first, ...rest] = wanted as [ReportRoom, ...ReportRoom[]];
    const [name, was] = [first.name!, cfmOf(first)];
    const now = cfmOf(revised.get(first.identifier)!);
    expect(now).not.toBe(was);
    expect(rest.some((room) => !airflowMoved(room, revised.get(room.identifier)))).toBe(true);

    const plan = plans.find(({ supply }) => supply)!;
    const { x, y, system } = plan.supply!;
    for (const [index, room] of wanted.entries())
      await draw(p, plan.view, room.name!, x - 6 + index * 14, y - 5, 12);
    const drawn = await host.run("rooms.house", {});
    expect(drawn.rooms.map((row) => row.name)).toEqual(
      expect.arrayContaining(wanted.map((room) => room.name)),
    );
    expect(drawn.unread).toEqual([]);

    const { subject } = byName(drawn.rooms).get(name)!;
    const page = await p.page(
      routeAddress("rooms").link(
        { view: plan.view, room: { kind: "ids", ids: [subjectRefCodeSchema.parse(subject)] } },
        { target: p.doc.key },
      ),
    );
    const report = { role: "textbox", name: "Load report file" };
    await expect.poll(page.text).toContain(`${name} in the load report`);
    await page.type(report, files.v1, { submit: true });
    await expect.poll(page.text).toContain("in the report not matched");
    await page.choose({ role: "combobox", name: `Add a report room to ${name}` }, partId(first));
    await page.click({ role: "button", name: `Accept actual ${was} cfm for ${name}` });
    await expect.poll(page.text).toContain(`from ${basename(files.v1)}`);
    expect(await page.text()).not.toContain("Needs review");
    expect(byName((await host.run("rooms.house", {})).rooms).get(name)).toMatchObject({
      accepted: [{ cfm: was }],
      review: { state: "unchanged" },
    });

    const openDucts = () =>
      p.page(
        routeAddress("duct-systems").link(
          { system: { kind: "ids", ids: [subjectCode({ keyKind: "system-name", key: system })] } },
          { target: p.doc.key },
        ),
      );
    const inDucts = async () => {
      const { roomTerminals } = await host.run("ducts.pricing", { system: [system] });
      return roomTerminals.find(({ room }) => String(room) === subject);
    };
    const ducts = await openDucts();
    await ducts.click({ role: "button", name: "Find terminals in each room" });
    const row = async () => between(await ducts.text(), "Room airflow", "In no room");
    await expect.poll(row).toMatch(new RegExp(`${name} · [^·]+ · ${was} cfm`));
    await ducts.click({ role: "button", name: `Accept ${name}` });
    await expect.poll(inDucts).toMatchObject({ recorded: true, blocked: null, cfm: was });
    const priced = (await inDucts())!.terminals;
    expect(priced.length).toBeGreaterThan(0);
    expect(priced.reduce((sum, { cfm }) => sum + cfm!, 0)).toBeCloseTo(was, 6);
    await expect.poll(row).toContain("Withdraw");

    await matchAndAccept(p, rest);
    await peerAgrees(p, project, v1);

    await page.type(report, files.v2, { submit: true });
    await expect.poll(page.text).toContain("Needs review:");
    expect(await page.text()).toContain(`${was} → ${now} cfm`);
    expect(await page.text()).toContain(`Withdraw ${was}`);
    await page.shot("flagged.png");
    const flagged = byName((await host.run("rooms.house", {})).rooms);
    const expected = (room: ReportRoom) => ({
      accepted: [{ cfm: cfmOf(room) }],
      review: {
        state: airflowMoved(room, revised.get(room.identifier)) ? "changed" : "unchanged",
      },
    });
    for (const room of wanted) expect(flagged.get(room.name!)).toMatchObject(expected(room));

    const warned = await openDucts();
    await expect
      .poll(warned.text)
      .toContain(
        `Needs review: the load report changed since ${was} cfm was accepted. This airflow was not updated.`,
      );
    expect(await inDucts()).toMatchObject({ cfm: was, review: "changed", terminals: priced });

    await page.click({
      role: "button",
      name: `Keep ${was} cfm for ${name} against ${basename(files.v2)}`,
    });
    await expect
      .poll(page.text)
      .not.toContain(`Keep ${was} against the new report`)
      .catch(async (error: Error) => {
        const shot = page.shot("keep-stayed.png").then(() => "keep-stayed.png saved", String);
        error.message += `\n${(await Promise.all([...hostSays(p, name), shot])).join("\n")}`;
        throw error;
      });
    expect(await page.text()).toContain(`Withdraw ${was}`);
    await page.click({ role: "button", name: `Withdraw ${was} cfm for ${name}` });
    await expect.poll(page.text).not.toContain(`Withdraw ${was}`);
    const settled = byName((await host.run("rooms.house", {})).rooms);
    expect(settled.get(name)).toMatchObject({ accepted: [], review: null });
    for (const room of rest) expect(settled.get(room.name!)).toMatchObject(expected(room));
  }),
);

test(
  "a whole house on two plans settles room by room, and calculated loads stay apart from imported ones",
  { timeout: 1_800_000 },
  withRevit(MODEL, async (p) => {
    const { host } = p;
    const { project, v1, v2, plans } = await openProject(p, "house");
    const revised = new Map(v2.rooms.map((room) => [room.identifier, room]));
    const names = v1.rooms.map((room) => room.name!);
    expect(new Set(names.filter(Boolean)).size).toBe(names.length);
    expect(plans.length).toBeGreaterThanOrEqual(2);
    const half = Math.ceil(names.length / 2);
    for (const [index, name] of names.entries()) {
      const { view, x, y } = plans[Math.floor(index / half)]!;
      const place = index % half;
      await draw(p, view, name, x - 33 + (place % 6) * 11, y - 22 + Math.floor(place / 6) * 11);
    }
    await host.run("decisions.record", { decision: reportChoice(v1.source, files.v1), saw: [] });
    const drawn = await host.run("rooms.house", {});
    expect(drawn.rooms.map(({ name }) => name).toSorted()).toEqual(names.toSorted());
    expect(drawn.unread).toEqual([]);
    expect(new Set(drawn.rooms.map(({ view }) => view)).size).toBe(2);
    const held = await matchAndAccept(p, v1.rooms);

    const moved = v1.rooms.filter((room) => airflowMoved(room, revised.get(room.identifier)));
    const [gone, kept, taken] = moved
      .filter((room) => revised.has(room.identifier))
      .map((room) => byName(held.rooms).get(room.name!)!) as [Room, Room, Room];
    expect(moved.length).toBeGreaterThanOrEqual(4);
    const withdrawal = { kind: "withdrawal" as const, ...supplyDecision(gone), why: "" };
    await host.run("decisions.record", { decision: withdrawal, saw: gone.cfmSaw });
    await host.run("decisions.record", {
      decision: reportChoice(v2.source, files.v2),
      saw: held.report.saw,
    });
    const flagged = await host.run("rooms.house", {});
    const rows = byName(flagged.rooms);
    expect(rows.get(gone.name)).toMatchObject({ accepted: [], review: null });
    for (const room of v1.rooms.filter(({ name }) => name !== gone.name)) {
      const row = rows.get(room.name!)!;
      expect(row.accepted).toEqual(byName(held.rooms).get(room.name!)!.accepted);
      if (revised.has(room.identifier))
        expect(row.review?.state).toBe(moved.includes(room) ? "changed" : "unchanged");
      else expect(row.review?.state).not.toBe("unchanged");
    }

    const [earlier, ...others] = (await host.run("rooms.report-changes", {})).earlier;
    expect(others).toEqual([]);
    const told = new Map(earlier!.changes.map((change) => [change.id, change]));
    const kinds = { changed: 0, added: 0, removed: 0 };
    for (const [id, was, now] of [
      ...v1.rooms.map((room) => [partId(room), room, revised.get(room.identifier)] as const),
      ...v2.rooms
        .filter(({ identifier }) => !v1.rooms.some((room) => room.identifier === identifier))
        .map((room) => [partId(room), undefined, room] as const),
    ]) {
      const fields = FIELDS.filter((field) => number(was, field) !== number(now, field));
      const same = (["name", "number", "system"] as const).every(
        (key) => was?.[key] === now?.[key],
      );
      const kind = !was ? "added" : !now ? "removed" : fields.length || !same ? "changed" : null;
      expect(told.get(id)?.kind ?? null).toBe(kind);
      if (kind) kinds[kind] += 1;
      if (kind === "changed")
        expect(
          told
            .get(id)!
            .fields.map(({ field }) => field)
            .filter((field) => FIELDS.includes(field))
            .toSorted(),
        ).toEqual(fields.toSorted());
    }
    expect(told.size).toBe(kinds.changed + kinds.added + kinds.removed);
    expect(earlier!.acceptedFor.toSorted()).toEqual(
      flagged.rooms.flatMap((row) => (row.accepted.length ? [String(row.subject)] : [])).toSorted(),
    );

    const openRooms = () =>
      p.page(routeAddress("rooms").link({ view: kept.view }, { target: p.doc.key }));
    const page = await openRooms();
    await page.click(
      '[role=grid][aria-label="Rooms of the house"] [role=row]:nth-child(6) > [role=gridcell]:has(svg[data-room-shape] > path)',
    );
    await page.click({ role: "radio", name: /^report changes \(\d+\)/ });
    const changes = async () => between(await page.text(), "Report changes up to", "\0");
    await expect
      .poll(changes)
      .toContain(`${kinds.changed} changed, ${kinds.added} added, ${kinds.removed} removed`);
    const find = async (name: string, hidden: Room) => {
      await page.type({ role: "textbox", name: "Find a changed room" }, name);
      await expect.poll(changes).not.toContain(`${hidden.name} · needs review`);
    };
    const [wasKept, nowKept] = [v1, v2].map(({ rooms }) => cfmOf(byName(rooms).get(kept.name)!));
    await find(kept.name, taken);
    expect(await changes()).toContain(`${kept.name} · needs review`);
    expect(await changes()).toContain(`actual airflow ${wasKept} cfm ${nowKept} cfm`);
    await page.shot("changes.png");
    const added = v2.rooms.find(
      ({ identifier }) => told.get(partId({ identifier }))?.kind === "added",
    );
    if (added) {
      await find(added.name!, kept);
      expect(await changes()).toMatch(new RegExp(`${added.name} added — in the report`));
    }
    const quiet = v1.rooms.find((room) => !told.has(partId(room)))!;
    await find(quiet.name!, kept);
    await expect.poll(changes).toMatch(/\b0 of \d+ Clear search/);

    const before = rows.get(kept.name)!;
    await host.run("decisions.record", {
      decision: {
        kind: "value",
        ...supplyDecision(before),
        value: before.accepted[0]!.cfm,
        unit: "cfm",
        why: "",
        ...before.keep!,
      },
      saw: before.cfmSaw,
    });
    const replacing = rows.get(taken.name)!;
    await host.run("rooms.accept-cfm", {
      room: replacing.subject,
      use: USE,
      report: flagged.report.sha256!,
      cfm: replacing.offer![USE]!,
      saw: replacing.cfmSaw,
    });
    const settled = byName((await host.run("rooms.house", {})).rooms);
    for (const [row, cfm] of [
      [before, wasKept],
      [replacing, replacing.offer![USE]],
    ] as const)
      expect(settled.get(row.name)).toMatchObject({
        accepted: [{ cfm }],
        review: { state: "unchanged" },
      });
    const waiting = (await host.run("rooms.report-changes", {})).earlier[0]!.acceptedFor;
    expect(earlier!.acceptedFor.filter((room) => !waiting.includes(room)).toSorted()).toEqual(
      [before, replacing].map(({ subject }) => String(subject)).toSorted(),
    );
    await peerAgrees(p, project, v2);

    const refused = await host.fetch("/call", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ key: "loads.calculated", request: { path: files.house } }),
    });
    expect([refused.status, await refused.text()]).toEqual([
      422,
      expect.stringContaining(NO_TABLES),
    ]);
    const alone = await host.run("rooms.loads", {});
    expect(alone).toMatchObject({
      calculated: null,
      imported: { mark: IMPORTED_MARK, error: null },
    });
    const settings = join(p.shared, "Software", "Pe.Tools", "Settings");
    mkdirSync(settings, { recursive: true });
    writeFileSync(join(settings, "loads.json"), JSON.stringify({ manualJTables: files.tables }));
    const calculated = await host.run("loads.calculated", { path: files.house });
    expect(calculated).toMatchObject({
      origin: "calculated",
      mark: CALCULATED_MARK,
      notice: expect.stringMatching(/not acca approved/i),
    });
    expect(calculated.systems.length).toBeGreaterThan(0);
    await host.run("decisions.record", {
      decision: houseChoice(calculated.source, files.house),
      saw: [],
    });
    const beside = await host.run("rooms.loads", {});
    expect(beside.imported).toEqual(alone.imported);
    const values = (rows: readonly { values: object }[]) => rows.map((row) => row.values);
    expect(values(beside.imported!.systems)).toEqual(values(v2.systems));
    expect(beside.calculated).toMatchObject({ mark: CALCULATED_MARK, error: null });
    expect(values(beside.calculated!.systems)).toEqual(values(calculated.systems));

    const loads = await openRooms();
    await loads.click({ role: "radio", name: /calculated loads$/ });
    await expect.poll(loads.text).toContain(CALCULATED_MARK);
    const text = await loads.text();
    const sides = [
      [between(text, IMPORTED_MARK, CALCULATED_MARK), v2],
      [between(text, CALCULATED_MARK, "Report changes up to"), calculated],
    ] as const;
    const numbersIn = (said: string) => new Set(said.match(/\d[\d,]*(\.\d+)?/g));
    const heat = ({ systems, building }: (typeof sides)[number][1]) =>
      [...systems, building].map(({ values: held }) =>
        Number((held.CalculatedHeatingLoad ?? held.BuildingHeatingLoad)!.value).toLocaleString(
          "en-US",
          { maximumFractionDigits: 1 },
        ),
      );
    for (const [index, [said, own]] of sides.entries()) {
      const [, other] = sides[1 - index]!;
      expect(said).toContain(own.source.fileName);
      expect(said).not.toContain(other.source.fileName);
      expect([...numbersIn(said)]).toEqual(expect.arrayContaining(heat(own)));
      expect(heat(other).filter((total) => numbersIn(said).has(total))).toEqual([]);
    }
    expect(sides[0][0]).not.toMatch(/acca/i);
    expect(sides[1][0]).not.toContain(IMPORTED_MARK);
    await loads.shot("loads.png");
  }),
);

test(
  "a person adopts one drawn region by name and tag, and its neighbour stays as drawn",
  withRevit(MODEL, async (p) => {
    const { host } = p;
    const { plans } = await openProject(p, "regions");
    let drawn: { view: string; made: [string, string] } | undefined;
    for (const { view, x, y } of plans.slice(0, 5)) {
      const { made, visible } = await p.script<{ made: [string, string]; visible: boolean }>(
        REGIONS,
        { input: { view, x, y } },
      );
      if (visible) drawn = { view, made };
      if (drawn) break;
    }
    expect(drawn, "no plan shows both regions").toBeDefined();
    const { view, made } = drawn!;
    const [chosen, other] = made;
    const offered = async () =>
      new Map(
        (await host.run("takeoffs.adoption", { views: [view] })).rows.map((row) => [
          row.uniqueId,
          row,
        ]),
      );
    const inRevit = async () =>
      new Map(
        (await host.run("takeoffs.candidates", { view })).regions.map((row) => [row.uniqueId, row]),
      );
    const [listed, before] = [await offered(), await inRevit()];
    for (const id of made) expect(listed.get(id)).toMatchObject({ adopted: false, checked: false });
    const area = `${Math.round(listed.get(chosen)!.sqft)} sf`;
    expect(
      [...listed.values()].filter(({ sqft }) => `${Math.round(sqft)} sf` === area),
    ).toHaveLength(1);

    const page = await p.page(
      routeAddress("takeoffs").link({ views: [view] }, { target: p.doc.key }),
    );
    const row = (id: string) =>
      `[role=grid][aria-label="Regions on the chosen plans"] [role=row][id$=${JSON.stringify(encodeURIComponent(regionCode(id)))}]`;
    for (const id of made)
      await page.click(`${row(id)} > [role=gridcell]:has(svg[data-room-shape] > path)`);
    for (const [label, typed] of [
      ["Name of ", "Guest wing"],
      ["System tag of ", "S-2"],
    ] as const) {
      await page.type(`${row(chosen)} input[aria-label^="${label}"]`, typed);
      await page.press("Tab");
      await expect
        .poll(async () => (await offered()).get(chosen))
        .toMatchObject(label === "Name of " ? { name: typed } : { systemTag: typed });
    }
    await page.click(`${row(chosen)} input[type=checkbox]`);
    await page.click({ role: "button", name: "adopt" });
    await expect.poll(page.text).toContain("Record these zoning regions");
    expect(await page.text()).toContain(`Guest wing (${chosen}) S-2`);
    expect(await page.text()).not.toContain(other);
    await page.click({ role: "button", name: "apply" });
    await expect.poll(page.text).toContain(`${area} adopted`);
    await page.shot("adopted.png");

    const after = await inRevit();
    const { blob, role } = after.get(chosen)!;
    expect(role).toBe("zoning-region");
    expect(JSON.parse(blob)).toMatchObject({ name: "Guest wing", systemTag: "S-2" });
    expect(after.get(other)).toEqual(before.get(other));
    expect(after.get(other)!.role).not.toBe("zoning-region");
    expect((await offered()).get(chosen)!.adopted).toBe(true);
    expect((await offered()).get(other)!.adopted).toBe(false);
  }),
);

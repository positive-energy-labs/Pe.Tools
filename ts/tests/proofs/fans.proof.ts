import {
  JOIN_KEY,
  buildCalc,
  encounterRulings,
  resolveCriteria,
  resolveInputs,
  rosterInputs,
  suggestRoster,
  toCapture,
  toGrids,
  type Calc,
  type DuctSnapshot,
  type WorkLayer,
} from "@pe/ducts";
import { TABLE_IDS } from "@pe/ducts/domain/table-ids";
import { followAcceptedJoins } from "@pe/ducts/domain/calc/joins";
import type { DuctsCalcOverview } from "@pe/ducts/contract/fans/calc-read";
import { writtenFanValuesSchema, type WrittenFanValue } from "@pe/ducts/contract/fans/put-back";
import { ductSlotRequest } from "@pe/ducts/contract/system-work";
import { firmLayer, terminalFlowSlot } from "@pe/ducts/host/ducts-inputs";
import { routeAddress, subjectRefCodeSchema } from "@pe/host-contracts/agent";
import type { DuctsApplyPlan } from "@pe/host-contracts/generated";
import { createPeClient } from "@pe/product-catalog/catalog";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import type { ProofHost } from "./src/host.ts";
import { withRevit, type Proof } from "./src/with-revit.ts";

type Port = { unitId: number; portIndex: number; uniqueId: string; mark?: string | null };
type Page = Awaited<ReturnType<Proof["page"]>>;
type At = { uniqueId: string; parameterId: number };

const LONG = { timeout: 1_500_000 };
const FIRM = {
  requiredEsp: "Fan ESP",
  fanFlow: "Flow",
  terminalFlow: "Grille CFM",
  terminalDrop: "Pressure Drop",
  label: "Mark",
};
const SETTING: Record<keyof typeof FIRM, string> = {
  fanFlow: "fanFlow slot",
  terminalFlow: "terminalFlow slot",
  terminalDrop: "terminalDrop slot",
  label: "Equipment label",
  requiredEsp: "requiredEsp slot (empty writes nowhere)",
};
const STAGED_CFM = 150;
const CFM_INSIDE_REVIT = 1 / 60;

const STATE = `using Autodesk.Revit.DB;
Result(new {
    detached = doc.IsDetached, workshared = doc.IsWorkshared, modified = doc.IsModified,
    links = new FilteredElementCollector(doc).OfClass(typeof(RevitLinkType)).Cast<RevitLinkType>()
        .Select(link => new { id = link.Id.Value, status = link.GetLinkedFileStatus().ToString(), loaded = RevitLinkType.IsLoaded(doc, link.Id) })
});`;
const FIND = `using Autodesk.Revit.DB;
var found = Arg<string>("at").Split(',').Select(at => at.Split(':')).Select(at => doc.GetElement(at[0])
    .Parameters.Cast<Parameter>().Single(parameter => parameter.Id.Value == long.Parse(at[1]))).ToList();
`;
const READ = `${FIND}Result(found.Select(parameter => parameter.AsDouble()).ToList());`;
const CHANGE_BY_HAND = `${FIND}using var edit = new Transaction(doc, "Hand edit");
edit.Start();
foreach (var parameter in found) parameter.Set(Arg<double>("to"));
edit.Commit();
Result(found.Select(parameter => parameter.AsDouble()).ToList());`;

const stateOf = (p: Proof) =>
  p.script<{ detached: boolean; workshared: boolean; modified: boolean; links: object[] }>(STATE);
const at = (where: readonly At[]) => ({
  input: { at: where.map((one) => `${one.uniqueId}:${one.parameterId}`).join(",") },
});
const inRevit = (p: Proof, where: readonly At[]) => p.script<number[]>(READ, at(where));

const noPeNames = (what: string, said: unknown) =>
  expect(typeof said === "string" ? said : JSON.stringify(said), what).not.toContain("PE_");

async function calcOf(host: ProofHost, { unitId, portIndex }: Port): Promise<DuctsCalcOverview> {
  const asked = { mode: "fan" as const, unitId, portIndex };
  const calc = await host.run("fans.calc-detail", asked);
  if (calc.kind !== "overview") throw Error(`Fan ${unitId} answered ${calc.kind}.`);
  return calc;
}

async function census(host: ProofHost) {
  const { rows } = await host.run("fans.roster", {});
  expect(rows.length, "the model has fan ports").toBeGreaterThan(0);
  const read = [];
  for (const port of rows as readonly Port[]) read.push({ port, calc: await calcOf(host, port) });
  return read;
}

const complete = ({ calc }: { calc: DuctsCalcOverview }) =>
  calc.claim?.kind === "complete" && !calc.blockers.length;

async function stage(p: Proof, route: string, patches: readonly [string[], unknown][]) {
  const client = createPeClient(p.host.url, p.host.fetch);
  const where = { params: { route }, query: { target: p.doc.key } };
  const revision = async () =>
    ((await client.call("work.get", where)) as unknown as { revision: number }).revision;
  const body = {
    expectedRevision: await revision(),
    press: randomUUID(),
    label: "fans proof",
    patches: patches.map(([path, value]) => ({ path: [...path, "edit"], value: { value } })),
  };
  await client.call("work.apply", { ...where, body } as never);
  const key = { binding: "document" as const, route, target: p.doc.key };
  return { work: { key, revision: await revision() } };
}

const writeScope = ({ unitId, portIndex }: Port): [string[], unknown] => [
  ["writeIntent"],
  { walk: { unitId, portIndex } },
];

async function plan(p: Proof, patches: readonly [string[], unknown][]) {
  const planned = await p.host.run("sheet.plan", await stage(p, "fans", patches));
  const { value } = planned as unknown as { value: DuctsApplyPlan.Res.Response };
  noPeNames("the plan", value.writes);
  return value.writes;
}

async function planComplete(p: Proof, fans: Awaited<ReturnType<typeof census>>) {
  const read = fans.map((fan) => ({
    port: fan.port,
    complete: complete(fan),
    ...verdictOf(fan.calc),
  }));
  writeFileSync(join(p.evidence, "census.json"), JSON.stringify(read, null, 2));
  const before = await stateOf(p);
  const writable = [];
  for (const fan of fans.filter(complete)) {
    const writes = await plan(p, [writeScope(fan.port)]);
    if (writes.some((w) => w.kind === "equipment" && /^(planned|unchanged)$/.test(w.outcome)))
      writable.push(fan);
  }
  expect(await stateOf(p), "planning leaves the document as it was").toEqual(before);
  return writable;
}

const fansAddress = (p: Proof, { uniqueId, portIndex }: Port) =>
  routeAddress("fans").link(
    {
      fan: {
        kind: "ids",
        ids: [subjectRefCodeSchema.parse(`UniqueId:${uniqueId}#port:${portIndex}`)],
      },
    },
    { target: p.doc.key },
  );

async function settled(page: Page, shows: RegExp) {
  let last = "";
  const still = async () => {
    const now = await page.text();
    const same = now === last;
    last = now;
    return same && shows.test(now) && !/\bLoading [^.…]{1,40}…/.test(now);
  };
  await expect
    .poll(still, { timeout: 180_000, message: `the page settles and shows ${shows}` })
    .toBe(true);
  return last;
}

const writeOutcome = ({ page }: Page) =>
  page.evaluate(() => {
    let node = document.querySelector('button[aria-label="Write to Revit"]')?.nextElementSibling;
    while (node && node.tagName !== "OUTPUT") node = node.nextElementSibling;
    const kind = node?.getAttribute("data-outcome");
    return kind && !/^(advisory|busy)$/.test(kind) ? { kind, says: node!.textContent } : null;
  });

async function offlineCalc(host: ProofHost) {
  const firm = firmLayer({ refused: "no-shared-root" }, []);
  const tables = await host.run("ducts.tables", {
    ids: [...TABLE_IDS],
  });
  const grids = toGrids(tables);
  const roster = await host.run("ducts.snapshot.roster", {
    slots: ductSlotRequest([]),
    selector: { kind: "roster" },
  });
  const flow = terminalFlowSlot([], toCapture(roster as DuctSnapshot));
  const walks = new Map<number, Promise<DuctSnapshot>>();
  const candidateBoxIn = resolveCriteria({}, firm).healBoxIn.value;
  const walk = (unitId: number) => {
    const kept =
      walks.get(unitId) ??
      host
        .run("ducts.snapshot.walk", {
          slots: flow.slots,
          selector: { kind: "from", unitId, candidateBoxIn },
        })
        .then((snapshot) => toCapture(snapshot as DuctSnapshot));
    walks.set(unitId, kept);
    return kept;
  };
  return async ({ unitId, portIndex }: Port, joins: readonly string[] = []) => {
    const work: WorkLayer = {
      assumptions: Object.fromEntries(
        joins.map((key) => [
          key,
          { value: { kind: "verdict", verdict: "connect" }, by: "human" as const, ref: "proof" },
        ]),
      ),
    };
    const inputsOf = (snapshot: ReturnType<typeof toCapture>) =>
      resolveInputs({ terminalFlow: flow.terminalFlow, snapshot, work, firm });
    const snapshot = await followAcceptedJoins(
      await walk(unitId),
      (seen) => inputsOf(seen).rulings.joins,
      walk,
    );
    const inputs = inputsOf(snapshot);
    const ports = suggestRoster(snapshot, [], rosterInputs(inputs));
    const calc = buildCalc({
      terminalFlowNote: flow.terminalFlowNote,
      snapshot,
      grids,
      inputs,
      roster: [...ports.fans, ...ports.suggestions],
      fan: { unitId, portIndex },
      encounterRulings: encounterRulings({ work }),
    });
    const elements = new Map([...snapshot.nodes, ...snapshot.segments].map((e) => [e.id, e]));
    const joinKeys = calc.blockers.flatMap(({ kind, proposal, closer }) => {
      const pair = proposal?.pair ?? closer.candidate?.pair;
      const known = pair?.every((end) => elements.has(Number(end.split(":")[0])));
      return kind === "inferred-join" && pair && known ? [JOIN_KEY(elements, pair)] : [];
    });
    return { calc, joinKeys };
  };
}

const verdictOf = ({ claim, totals, blockers }: DuctsCalcOverview | Calc) => ({
  claim: claim?.kind,
  requiredEspInWg: totals?.requiredEspInWg,
  blockers: blockers.map(({ kind, elementId }) => `${kind} ${elementId}`).sort(),
});

test(
  "every fan of a hard model answers, says what blocks it, and agrees with the offline calculation across a join",
  LONG,
  withRevit({ year: 2026, model: "project-g-26", host: { web: true } }, async (p) => {
    const { host } = p;
    const opened = await stateOf(p);
    expect(opened.detached || !opened.workshared, "the copy is apart from its central").toBe(true);

    const fans = await census(host);
    await planComplete(p, fans);

    const offline = await offlineCalc(host);
    const measured = [];
    for (const { port, calc } of fans) {
      const ours = await offline(port);
      expect(verdictOf(calc), `fan ${port.unitId}:${port.portIndex} today`).toEqual(
        verdictOf(ours.calc),
      );
      measured.push({ port, joinKeys: ours.joinKeys });
    }

    const [blocked] = fans.flatMap(({ port, calc }) =>
      calc.blockers
        .filter(({ kind, causedBy }) => /^(write-target|no-flow)$/.test(kind) && !causedBy)
        .map(({ id }) => ({ port, id, basis: calc.basis })),
    );
    expect(blocked, "a fan is blocked by its flow or its write target").toBeDefined();
    const asked = {
      mode: "fan" as const,
      unitId: blocked!.port.unitId,
      portIndex: blocked!.port.portIndex,
      basis: blocked!.basis,
      detail: { kind: "inputs" as const },
    };
    const inputs = await host.run("fans.calc-detail", asked);
    if (inputs.kind !== "inputs") throw Error(`The inputs detail answered ${inputs.kind}.`);
    const blocker = inputs.blockers.find(({ id }) => id === blocked!.id)!;
    const page = await p.page(fansAddress(p, blocked!.port));
    const shown = await settled(page, /Velocity limit/);
    await page.shot("blocked-fan.png");
    expect(shown).toMatch(/required ESP/i);
    expect(shown).toContain("in-wg");
    expect(blocker.closer.note, "the blocker names its remedy").toMatch(/\S/);
    expect(shown).toContain(`${blocker.detail}. ${blocker.closer.note}`.replace(/\s+/g, " "));
    await page.click(`[data-blocker=${JSON.stringify(blocker.id)}]`);

    let joined: { port: Port; key: string } | undefined;
    for (const { port, joinKeys } of measured)
      for (const key of joined ? [] : joinKeys)
        if (!joined && !(await offline(port, [key])).joinKeys.includes(key)) joined = { port, key };
    expect(joined, "the model has a join a person can accept").toBeDefined();
    const { key } = joined!;
    await stage(p, "duct-systems", [
      [["assumptions", key], { kind: "verdict", verdict: "connect" }],
    ]);
    for (const { port } of measured.filter(({ joinKeys }) => joinKeys.includes(key))) {
      const now = verdictOf(await calcOf(host, port));
      const name = `fan ${port.unitId}:${port.portIndex}`;
      expect(now, `${name} with the join`).toEqual(verdictOf((await offline(port, [key])).calc));
      const was = fans.find((fan) => fan.port === port)!;
      expect(now, `the join changes ${name}`).not.toEqual(verdictOf(was.calc));
    }
    expect(await stateOf(p), "nothing in the model changed").toEqual(opened);
  }),
);

async function typeSetting(page: Page, label: string, words: string) {
  const value = '[role="gridcell"][aria-colindex="2"]';
  await page.click(`[data-sheet-cell="${label}"] ${value}`);
  for (const key of words) await page.press(key);
  await page.press("Enter");
}

async function saveFirmNames(p: Proof) {
  const settings = join(p.shared, "Software", "Pe.Tools", "Settings");
  const page = await p.page(`/settings?target=${encodeURIComponent(p.doc.key)}`);
  await page.choose({ role: "combobox", name: "Setting owner" }, "ducts");
  await page.click({ role: "radio", name: "firm" });
  await settled(page, /ducts firm settings/);
  for (const [slot, words] of Object.entries(FIRM))
    await typeSetting(page, SETTING[slot as keyof typeof FIRM], words);
  await settled(page, new RegExp(`"label": "${FIRM.label}"`));
  await page.click({ role: "button", name: "Save ducts settings at firm" });
  const saved = () => {
    try {
      return JSON.parse(readFileSync(join(settings, "ducts.json"), "utf8")) as unknown;
    } catch {
      return null;
    }
  };
  await expect.poll(saved, { message: "the typed names are saved" }).toMatchObject({
    parameters: FIRM,
  });
  noPeNames("the saved settings", saved());
  noPeNames("the Settings page", await settled(page, /Setting|settings/));
  await page.shot("firm-names.png");
}

test(
  "a firm's own parameter names carry a fan from Settings to Revit and back, and a hand edit is kept",
  LONG,
  withRevit({ year: 2026, model: "snowdon-26", host: { web: true } }, async (p) => {
    const { host } = p;
    const seeded = await p.script<{
      builtIn: string[];
      flows: number;
      pressures: number;
      restored: boolean;
    }>(readFileSync(join(import.meta.dirname, "fans.seed.cs"), "utf8"), {
      input: { flow: FIRM.terminalFlow, pressure: FIRM.requiredEsp },
    });
    expect(seeded).toMatchObject({ builtIn: [], restored: true });
    expect(Math.min(seeded.flows, seeded.pressures)).toBeGreaterThan(0);
    const { documents } = await p.revit.client.listDocs(p.signal);
    const { fence } = documents.find(({ key }) => key.id === p.doc.key)!;
    await p.revit.client.saveDocument(
      { documentKeyId: p.doc.key, mode: "in-place", expectedFence: fence },
      { signal: p.signal },
    );
    expect((await stateOf(p)).modified, "the prepared copy is saved").toBe(false);

    await saveFirmNames(p);
    noPeNames("the roster", await host.run("fans.roster", {}));
    const fans = await census(host);
    noPeNames("the calculations", fans);
    const writable = await planComplete(p, fans);
    expect((await stateOf(p)).modified, "planning writes nothing").toBe(false);

    const served = writable.flatMap(({ port, calc }) =>
      [...calc.paths.supply.paths, ...calc.paths.return.paths]
        .filter(({ end }) => end.kind === "terminal" && end.subject)
        .map(({ end }) => ({ port, terminal: end.subject! })),
    )[0];
    expect(served, "a fan that can be written serves a terminal").toBeDefined();
    const { port, terminal } = served!;
    noPeNames(
      "the walk",
      await host.run("ducts.snapshot.walk", {
        slots: FIRM,
        selector: { kind: "from", unitId: port.unitId, candidateBoxIn: 36 },
      }),
    );

    const planned = await plan(p, [writeScope(port), [["flows", terminal], STAGED_CFM]]);
    const targets = planned
      .flatMap(({ changes }) => changes ?? [])
      .flatMap(({ was }) => (was?.hasValue ? [was] : []));
    const flowAt = targets.find(
      ({ uniqueId, parameterName }) =>
        `UniqueId:${uniqueId}` === terminal && parameterName === FIRM.terminalFlow,
    );
    const pressureAt = targets.find(
      ({ uniqueId, parameterName }) =>
        uniqueId === port.uniqueId && parameterName === FIRM.requiredEsp,
    );
    expect([flowAt, pressureAt], "the plan names both values").not.toContain(undefined);
    const both = [pressureAt!, flowAt!];
    const before = await inRevit(p, both);

    const page = await p.page(fansAddress(p, port));
    const shown = await settled(page, /Velocity limit/);
    expect(shown).toMatch(/required ESP [\d.]+ in-wg/i);
    await page.click({ role: "button", name: "Write to Revit" });
    await expect
      .poll(page.text)
      .toMatch(/You can put back ([2-9]|\d{2,}) parameter values later\./);
    expect(await inRevit(p, both), "the page's plan writes nothing").toEqual(before);
    await page.click({ role: "button", name: "apply" });
    try {
      await expect
        .poll(() => writeOutcome(page), { timeout: 180_000, message: "the write ends" })
        .not.toBeNull();
    } finally {
      await page.shot("applied.png");
    }
    expect(await writeOutcome(page), "the write is kept").toMatchObject({ kind: "ok" });

    const written = async () =>
      writtenFanValuesSchema.parse(await host.run("fans.written", {})).values;
    const rowsOf = async () => {
      const rows = await written();
      return both.flatMap((one) =>
        rows.filter(
          ({ value: { wrote } }) =>
            wrote.uniqueId === one.uniqueId && wrote.parameterId === one.parameterId,
        ),
      );
    };
    await expect.poll(rowsOf, { timeout: 180_000 }).toHaveLength(2);
    const [pressure, flow] = (await rowsOf()) as [WrittenFanValue, WrittenFanValue];
    noPeNames("the written values", await written());
    const receipts = createPeClient(host.url, host.fetch);
    const receipt = await receipts.response("actions.read", { query: { id: flow.receipt } });
    noPeNames("the write's receipt", await receipt.text());

    const after = await inRevit(p, both);
    expect(after[0], "Revit holds the pressure").toBeCloseTo(Number(pressure.value.wrote.rawValue));
    expect(after[0], "the pressure changed").not.toBe(before[0]);
    expect(after[1], "Revit holds the airflow").toBeCloseTo(STAGED_CFM * CFM_INSIDE_REVIT);

    const typeByHand = async (to: number) => {
      const { input } = at([flowAt!]);
      return (await p.script<number[]>(CHANGE_BY_HAND, { input: { ...input, to } }))[0];
    };
    const byHand = await typeByHand(after[1]! * 1.25);
    expect(byHand).not.toBe(after[1]);
    const putBack = ({ value: { wrote } }: WrittenFanValue) =>
      page.click({
        role: "button",
        name: `Put back ${wrote.elementLabel} · #${wrote.elementId} ${wrote.parameterName}`,
      });
    await page.press("Escape");
    await page.click({ role: "button", name: "Put back" });
    await putBack(pressure);
    await expect.poll(page.text).toContain(`Put back to ${pressure.value.was.displayValue}`);
    expect(await inRevit(p, both), "one value went back exactly").toEqual([before[0], byHand]);

    await putBack(flow);
    await expect
      .poll(page.text)
      .toMatch(/Pe wrote .{1,80}; Revit now has .{1,80} Nothing was written\./);
    await page.shot("hand-edit-kept.png");
    expect(await inRevit(p, both), "the hand edit stays").toEqual([before[0], byHand]);

    expect(await typeByHand(after[1]!), "Pe's airflow is typed again").toBe(after[1]);
    await putBack(flow);
    await expect
      .poll(() => inRevit(p, both), { message: "the airflow went back exactly too" })
      .toEqual(before);

    noPeNames("the Fans page", await page.text());
    const ducts = await p.page(routeAddress("duct-systems").link({}, { target: p.doc.key }));
    noPeNames("the Ducts page", await settled(ducts, /in-wg|cfm/i));
    await ducts.shot("ducts.png");
  }),
);

test(
  "untouched model supplies fan flows directly from Revit",
  LONG,
  withRevit({ year: 2026, model: "snowdon-26" }, async (p) => {
    const save = (name: string, value: unknown) =>
      writeFileSync(join(p.evidence, name + ".json"), JSON.stringify(value));
    const before = await stateOf(p);
    const raw = await p.script<{
      terminals: { id: number; cfm: number | null; pressure: number | null }[];
      equipment: { id: number; cfm: number | null; exhaust: number[] }[];
      fittings: number[];
      stored: Record<string, string>;
    }>(`using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Mechanical;
using Autodesk.Revit.DB.ExternalService;
IEnumerable<Element> All(BuiltInCategory category) => new FilteredElementCollector(doc).OfCategory(category).WhereElementIsNotElementType();
double? Cfm(Parameter p) => p is { HasValue: true, StorageType: StorageType.Double } ? p.AsDouble() * 60 : (double?)null;
double? Pressure(Element e) {
    var parameter = e.LookupParameter("Pressure Drop") ?? (e as FamilyInstance)?.Symbol.LookupParameter("Pressure Drop");
    if (parameter is { HasValue: true, StorageType: StorageType.Double } && parameter.Definition.GetDataType() == SpecTypeId.HvacPressure)
        return UnitUtils.ConvertFromInternalUnits(parameter.AsDouble(), UnitTypeId.InchesOfWater60DegreesFahrenheit);
    var port = (e as FamilyInstance)?.MEPModel?.ConnectorManager?.Connectors.Cast<Connector>()
        .FirstOrDefault(c => c.Domain == Autodesk.Revit.DB.Domain.DomainHvac && c.ConnectorType != ConnectorType.Logical);
    if (port == null || port.AssignedDuctLossMethod != DuctLossMethodType.SpecificLoss) return null;
    return UnitUtils.ConvertFromInternalUnits(port.AssignedPressureDrop, UnitTypeId.InchesOfWater60DegreesFahrenheit);
}
var terminals = All(BuiltInCategory.OST_DuctTerminal).Select(e => new {
    id = e.Id.Value, cfm = Cfm(e.LookupParameter("Flow")), builtin = Cfm(e.get_Parameter(BuiltInParameter.RBS_DUCT_FLOW_PARAM)),
    pressure = Pressure(e), drop = e.LookupParameter("Pressure Drop")?.AsValueString()
}).ToList();
var equipment = All(BuiltInCategory.OST_MechanicalEquipment).OfType<FamilyInstance>().Select(e => new {
    id = e.Id.Value, cfm = Cfm(e.Symbol.LookupParameter("Air Flow")),
    exhaust = e.MEPModel.ConnectorManager.Connectors.Cast<Connector>()
        .Where(c => c.Domain == Autodesk.Revit.DB.Domain.DomainHvac && c.ConnectorType != ConnectorType.Logical && c.DuctSystemType == DuctSystemType.ExhaustAir)
        .Select(c=>c.Id).ToList()
}).ToList();
var service = ExternalServiceRegistry.GetService(ExternalServices.BuiltInExternalServices.DuctFittingAndAccessoryPressureDropService);
var server = new Guid("8baf7d75-8b9b-46d0-b8ce-3ad1c19e6b19");
var schema = ((IDuctFittingAndAccessoryPressureDropServer)service.GetServer(server)).GetDataSchema();
var field = schema.GetField("ASHRAETableName");
var parts = All(BuiltInCategory.OST_DuctFitting).ToList();
var stored = new Dictionary<string,string>();
foreach (var e in parts) {
    var method = e.get_Parameter(BuiltInParameter.RBS_DUCT_FITTING_LOSS_METHOD_SERVER_PARAM)?.AsString();
    if (!Guid.TryParse(method, out var guid) || guid != server) continue;
    var entity = e.GetEntity(schema);
    if (entity.IsValid() && entity.Get<string>(field) is { Length: > 0 } name) stored[e.Id.Value.ToString()] = name;
}
Result(new { terminals, equipment, fittings = parts.Select(e => e.Id.Value).ToList(), stored });`);
    save("revit", raw);
    const roster = await p.host.run("fans.roster", {});
    save("roster", roster);
    save("snapshot", await p.host.run("ducts.snapshot.roster", {}));
    const fittings = [];
    for (let i = 0; i < raw.fittings.length; i += 1000) {
      const snapshot = await p.host.run("ducts.snapshot.walk", {
        selector: { kind: "ids", ids: raw.fittings.slice(i, i + 1000) },
      });
      fittings.push(...snapshot.nodes);
    }
    save("fittings", fittings);
    const ids = [...new Set([...TABLE_IDS, ...Object.values(raw.stored)])];
    const installed = await p.host.run("ducts.tables", { ids });
    save("tables", installed);
    expect.soft(toGrids(installed)["CR3-1"]?.K?.x.length).toBeGreaterThan(1);
    const flows = new Map(
      raw.terminals.filter((t) => t.cfm && t.cfm > 0).map((t) => [t.id, t.cfm!]),
    );
    expect.soft(flows.size).toBeGreaterThan(0);
    expect.soft(roster.slots.find((s) => s.slot === roster.activeSlot)).toMatchObject({
      covered: flows.size,
      total: raw.terminals.length,
    });
    expect.soft(new Set(fittings.map((f) => f.id))).toEqual(new Set(raw.fittings));
    expect.soft(Object.keys(raw.stored).length).toBeGreaterThan(0);
    for (const f of fittings) expect.soft(f.loss?.table ?? null).toBe(raw.stored[f.id] ?? null);
    const expectedExhaust = raw.equipment.flatMap((e) => e.exhaust.map((index) => [e.id, index]));
    expect.soft(expectedExhaust.length).toBeGreaterThan(0);
    expect
      .soft(
        roster.rows
          .filter((r) => r.side === "exhaust")
          .map((r) => [r.unitId, r.portIndex])
          .sort(),
      )
      .toEqual(expectedExhaust.sort());
    const walked = new Set<number>();
    const prices = new Map<number, unknown[]>();
    const checked = new Set<number>();
    const storedPrices = new Set<string>();
    const smooth = new Set<number>();
    const teeTables = new Set<string>();
    let completed = 0,
      split = 0;
    let conflicts = 0,
      missingExhaust = 0;
    const captured = new Set<number>();
    for (const { unitId, portIndex, side } of roster.rows) {
      const asked = { mode: "fan" as const, unitId, portIndex };
      if (!captured.has(unitId))
        save(
          `walk-${unitId}`,
          await p.host.run("ducts.snapshot.walk", {
            selector: { kind: "from", unitId, candidateBoxIn: 36 },
            slots: { terminalFlow: roster.activeSlot },
          }),
        );
      captured.add(unitId);
      const overview = await p.host.run("fans.calc-detail", asked);
      const detail = await p.host.run("fans.calc-detail", { ...asked, detail: { kind: "inputs" } });
      save(`fan-${unitId}-${portIndex}`, { overview, detail });
      if (detail.kind !== "inputs" || overview.kind !== "overview") throw Error(detail.kind);
      const worksheet = await p.host.run("fans.calc-detail", {
        ...asked,
        basis: overview.basis,
        detail: { kind: "worksheet" },
      });
      if (worksheet.kind !== "worksheet") throw Error(worksheet.kind);
      save(`worksheet-${unitId}-${portIndex}`, worksheet);
      const unit = raw.equipment.find((e) => e.id === unitId)!;
      if (side === "exhaust" && overview.blockers.some((b) => b.kind === "no-flow")) {
        expect.soft(overview.claim?.kind).toBe("incomplete");
        expect.soft(overview.totals?.requiredEspInWg).toBeNull();
        missingExhaust++;
      }
      if (side === "supply" && unit.cfm != null && unit.cfm > 0) {
        expect.soft(detail.inputs.units[unitId]?.cfm.value).toBeCloseTo(unit.cfm, 3);
        const sum = [...new Set(worksheet.supply.runs.map((r) => r.end.elementId))].reduce(
          (v, id) => v + (flows.get(id) ?? 0),
          0,
        );
        if (Math.abs(unit.cfm - sum) > 0.5) {
          expect
            .soft(
              overview.warnings?.some(
                (s) => s.includes("conflicts") && s.includes(Number(sum.toFixed(6)) + " cfm"),
              ),
            )
            .toBe(true);
          conflicts++;
        }
      }
      for (const leg of Object.values(worksheet.legs)) {
        if (
          leg.evidence.kind === "unpriced" &&
          leg.evidence.issueId.startsWith("implausible-loss:") &&
          fittings.some((f) => f.id === leg.elementId && f.partType === "Tee")
        ) {
          const id = leg.evidence.issueId;
          expect
            .soft(overview.blockers.find((b) => b.id === id))
            .toMatchObject({ elementId: leg.elementId, connector: leg.outConnector });
        }
        const reaches = leg.reaches ?? [];
        if (new Set(reaches.map((r) => r.cfm)).size < 2) continue;
        split++;
        const straight = leg.straightLosses ?? [];
        expect.soft(straight.length).toBeGreaterThan(0);
        for (const loss of straight) {
          if (loss.lossInWg == null) expect.soft(loss.ref).toMatch(/\S/);
        }
        if (leg.lossInWg != null && [...reaches, ...straight].every((p) => p.lossInWg != null))
          expect.soft(leg.lossInWg).toBeCloseTo(
            [...reaches, ...straight].reduce((a, p) => a + p.lossInWg!, 0),
            6,
          );
      }
      if (overview.claim?.kind === "complete") {
        completed++;
        const total = (["supply", "return"] as const).reduce(
          (sum, side) =>
            sum +
            overview.totals![side].allowanceInWg +
            Math.max(
              0,
              ...worksheet[side].runs.map((r) =>
                r.legIds.reduce((v, k) => v + worksheet.legs[k]!.lossInWg!, 0),
              ),
            ),
          0,
        );
        expect.soft(overview.totals?.requiredEspInWg).toBeCloseTo(total, 5);
      }
      for (const row of detail.fittings) {
        if (row.elementId == null) continue;
        const id = row.elementId;
        prices.set(id, [
          ...(prices.get(id) ?? []),
          {
            unitId,
            portIndex,
            table: row.table,
            source: row.tableSource,
            unpriced: row.unpriced,
            loss: row.lossInWg,
          },
        ]);
        if (row.table && ["SR5-15", "SD5-18", "ED5-4"].includes(row.table)) {
          teeTables.add(row.table);
          expect.soft(row.derivation).toContain("Cb1");
        }
        const stored = raw.stored[id];
        if (
          row.derivation?.includes("rectangular CR3-1 K(") &&
          row.family === "Round Elbow" &&
          row.lossInWg != null
        ) {
          smooth.add(id);
          expect.soft(stored).toBeUndefined();
          expect.soft(row.tableSource).toBe("default");
          expect
            .soft(
              overview.warnings?.some((w) => w.includes("CR3-1 K") && /default.*smooth/.test(w)),
            )
            .toBe(true);
          expect.soft(row.derivation).toMatch(/CD3-[12] Co .+K\(.+°\)/);
          expect.soft(row.derivation).toMatch(/tabulated K|interpolated K/);
        }
        if (stored && row.lossInWg != null) {
          storedPrices.add(stored);
          expect.soft(row.table).toBe(stored.trim().toUpperCase());
          expect.soft(row.tableSource).toBe("stored");
        }
      }
      const elements = await p.host.run("fans.calc-detail", {
        ...asked,
        detail: { kind: "elements" },
      });
      if (elements.kind !== "elements") throw Error(elements.kind);
      expect
        .soft(overview.blockers.filter((b) => b.kind === "no-flow" && flows.has(b.elementId)))
        .toEqual([]);
      for (const id of elements.walkedElementIds) {
        walked.add(id);
        const read = flows.get(id);
        if (read == null) continue;
        const cfm = detail.inputs.terminals[String(id)]?.cfm;
        expect.soft(cfm?.source, `fan ${unitId} outlet ${id}`).toBe("model");
        expect.soft(cfm?.value).toBeCloseTo(read, 3);
        const pressure = raw.terminals.find((t) => t.id === id)!.pressure;
        if (pressure != null && pressure > 0) {
          const drop = detail.inputs.terminals[id]?.drop;
          expect.soft(drop?.source).toBe("model");
          expect.soft(drop?.value).toBeCloseTo(pressure, 4);
        }
        checked.add(id);
      }
    }
    save(
      "census",
      fittings.map((f) => ({
        id: f.id,
        family: f.family,
        part: f.partType,
        shape: f.connectors.map((c) => c.shape),
        angle: f.facts.find((v) => v.key === "angle")?.value ?? null,
        stored: raw.stored[f.id] ?? null,
        walked: walked.has(f.id),
        prices: prices.get(f.id) ?? [],
      })),
    );
    expect.soft(checked).toEqual(new Set(flows.keys()));
    expect.soft(smooth.size).toBeGreaterThan(0);
    expect.soft(teeTables).toEqual(new Set(["SR5-15", "SD5-18", "ED5-4"]));
    expect.soft(storedPrices).toEqual(new Set(Object.values(raw.stored)));
    expect.soft(conflicts).toBeGreaterThan(0);
    expect.soft(missingExhaust).toBe(expectedExhaust.length);
    expect.soft(split).toBeGreaterThan(0);
    expect.soft(completed).toBeGreaterThan(0);
    expect.soft(await stateOf(p)).toEqual(before);
  }),
);

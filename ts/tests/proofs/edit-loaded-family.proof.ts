import { RevitAgentRpcError } from "@positive-energy/sdk-client/client";
import type { JsonObject, OpenFence, OpEnvelope } from "@positive-energy/sdk-client/protocol";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, test } from "vite-plus/test";
import { checkout } from "./src/prepare.ts";
import { withRevit, type Proof } from "./src/with-revit.ts";

const FAMILY_NAME = "Nailor_D3001";
const FIXTURE_SHA256 = "2ab3b6122dea5c49a6558c073c7db7558e12a2eb103dfec3012c96b5c8fa1469";
const SKILL_PATH = join(checkout, "ts/products/families/skills/edit-loaded-families/SKILL.md");
const EDIT_MARKER = "// Edit family geometry here when needed.";

const NAILOR_TYPES: JsonObject = {
  "Size 8": { "Casing Length": 15.5, Width: 12, Height: 12.5, "Inlet Diameter": 7.875 },
  "Size 10": { "Casing Length": 15.5, Width: 14, Height: 12.5, "Inlet Diameter": 9.875 },
};

const SEEDED_TYPE = "Size 8";
const SEEDED_COST = 1234.5;
const SEEDED_COMMENTS = "project-keep-w44";

const FORCE_REFUSAL_EDIT = `
int refuseLeft = 1;
EventHandler<Autodesk.Revit.DB.Events.FailuresProcessingEventArgs>? forceRefuse = null;
forceRefuse = (_, ev) => {
  var acc = ev.GetFailuresAccessor();
  if (acc.GetTransactionName() != "Load Family") return;
  if (--refuseLeft <= 0) app.Application.FailuresProcessing -= forceRefuse;
  acc.SetFailureHandlingOptions(acc.GetFailureHandlingOptions().SetClearAfterRollback(true));
  ev.SetProcessingResult(FailureProcessingResult.ProceedWithRollBack);
};
app.Application.FailuresProcessing += forceRefuse;
`;

function injectFamilyEdit(skillSource: string, editBody: string): string {
  if (!skillSource.includes(EDIT_MARKER)) {
    throw Error(`Missing edit marker in ${SKILL_PATH}`);
  }
  return skillSource.replace(EDIT_MARKER, editBody.trim());
}

function savedFixturePath(): string {
  const fixtures =
    process.env.PE_PRIVATE_FIXTURES ??
    join(
      dirname(
        execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
          cwd: checkout,
          encoding: "utf8",
        }).trim(),
      ),
      ".private",
      "fixtures",
    );
  return join(fixtures, "s15", "nailor-d3001-before.rvt");
}

const want = { year: 2026, model: savedFixturePath() } as const;

interface ConnectorSnapshot {
  readonly id: number;
  readonly shape: string;
  readonly diaIn: number | null;
  readonly widthIn: number | null;
  readonly heightIn: number | null;
  readonly dirX: number;
  readonly originX: number;
  readonly originY: number;
  readonly originZ: number;
  readonly connected: boolean;
  readonly peers: readonly number[];
  readonly reachableDuctIds: readonly number[];
  readonly viaFittingIds: readonly number[];
}

interface UnitSnapshot {
  readonly id: number;
  readonly mark: string;
  readonly typeName: string;
  readonly dxIn: number;
  readonly dyIn: number;
  readonly dzIn: number;
  readonly connectors: readonly ConnectorSnapshot[];
}

interface TypeParamSnapshot {
  readonly id: number;
  readonly name: string;
  readonly cost: number | null;
  readonly typeComments: string;
}

interface ModelSnapshot {
  readonly families: readonly { readonly id: number; readonly name: string }[];
  readonly types: readonly TypeParamSnapshot[];
  readonly units: readonly UnitSnapshot[];
  readonly ductCount: number;
  readonly fittingCount: number;
}

interface SystemSnapshot {
  readonly id: number;
  readonly name: string;
  readonly systemType: string;
  readonly isEmpty: boolean;
  readonly baseEquipmentId: number | null;
  readonly elementIds: readonly number[];
  readonly ductIds: readonly number[];
}

interface KeptEntry {
  readonly unitId: number;
  readonly unit: string;
  readonly curveId: number;
  readonly domain: string;
}

interface DerivedChange {
  readonly scope: string;
  readonly owner: string;
  readonly name: string;
  readonly before: string;
  readonly after: string;
  readonly reason: string;
}

interface RunResult {
  readonly family: string;
  readonly placed: number;
  readonly checkedCount: number;
  readonly keptCount: number;
  readonly lostCount: number;
  readonly kept: readonly KeptEntry[];
  readonly derivedChanges: readonly DerivedChange[];
}

interface RunResponse<T> {
  readonly runId: string;
  readonly verdict: string;
  readonly mode: string;
  readonly result?: T;
  readonly output?: string | null;
  readonly envelope?: {
    readonly outerTransactionGroupOpened: boolean;
    readonly assimilated?: boolean | null;
    readonly rolledBack?: boolean | null;
    readonly recoveryUncertain: boolean;
    readonly postRollbackRestored?: boolean | null;
    readonly postRollbackResidue?: readonly unknown[];
    readonly blockedIrreversibleEvents: readonly unknown[];
  } | null;
  readonly changes?: {
    readonly added?: { readonly total: number };
    readonly modified?: { readonly total: number };
    readonly deleted?: { readonly total: number };
  } | null;
  readonly error?: { readonly code: string; readonly message: string } | null;
  readonly diagnostics?: readonly { readonly severity: string; readonly message: string }[];
}

interface FreshTypeCheck {
  readonly typeName: string;
  readonly dxIn: number;
  readonly dyIn: number;
  readonly dzIn: number;
  readonly connectors: readonly {
    readonly shape: string;
    readonly diaIn: number | null;
    readonly widthIn: number | null;
    readonly heightIn: number | null;
    readonly dirX: number;
  }[];
}

function extractSkillScript(): string {
  const md = readFileSync(SKILL_PATH, "utf8");
  const match = /```csharp\r?\n([\s\S]*?)\r?\n```/.exec(md);
  if (!match) throw Error(`No C# example block found in ${SKILL_PATH}`);
  return match[1];
}

const SEED_PROJECT_TYPE_VALUE = `
var typeName = Arg<string>("typeName");
var cost = Arg<double>("cost");
var comments = Arg<string>("typeComments");
var sym = new FilteredElementCollector(doc!).OfClass(typeof(FamilySymbol)).Cast<FamilySymbol>()
  .First(s => s.Family.Name == "${FAMILY_NAME}" && s.Name == typeName);
using var tx = new Transaction(doc, "Seed project type values");
tx.Start();
sym.get_Parameter(BuiltInParameter.ALL_MODEL_COST)!.Set(cost);
sym.get_Parameter(BuiltInParameter.ALL_MODEL_TYPE_COMMENTS)!.Set(comments);
doc.Regenerate();
tx.Commit();
Result(new {
  typeName = sym.Name,
  cost = sym.get_Parameter(BuiltInParameter.ALL_MODEL_COST)!.AsDouble(),
  typeComments = sym.get_Parameter(BuiltInParameter.ALL_MODEL_TYPE_COMMENTS)!.AsString() ?? "",
});
`;

const READ_STATE = `
static IEnumerable<Connector> Ports(Element e) =>
  ((e as MEPCurve)?.ConnectorManager ?? (e as FamilyInstance)?.MEPModel?.ConnectorManager)?.Connectors.Cast<Connector>()
    .Where(c => c.Domain == Domain.DomainHvac && c.ConnectorType != ConnectorType.Logical) ?? [];

static (List<long> ducts, List<long> fittings) Walk(Connector from) {
  HashSet<ElementId> seen = [from.Owner.Id];
  Queue<Connector> q = new([from]);
  List<long> ducts = [];
  List<long> fittings = [];
  while (q.Count > 0) {
    foreach (Connector r in q.Dequeue().AllRefs) {
      if (r.ConnectorType == ConnectorType.Logical || !seen.Add(r.Owner.Id)) continue;
      if (r.Owner is Duct) ducts.Add(r.Owner.Id.Value);
      else if (r.Owner is FamilyInstance fi && fi.Category?.BuiltInCategory == BuiltInCategory.OST_DuctFitting) {
        fittings.Add(fi.Id.Value);
        foreach (var c in Ports(fi)) q.Enqueue(c);
      }
    }
  }
  ducts.Sort();
  fittings.Sort();
  return (ducts, fittings);
}

var families = new FilteredElementCollector(doc!).OfClass(typeof(Family)).Cast<Family>()
  .Where(f => f.Name.StartsWith("${FAMILY_NAME}"))
  .Select(f => new { id = f.Id.Value, name = f.Name })
  .OrderBy(f => f.name).ToList();

var types = new FilteredElementCollector(doc).OfClass(typeof(FamilySymbol)).Cast<FamilySymbol>()
  .Where(s => s.Family.Name == "${FAMILY_NAME}")
  .OrderBy(s => s.Name)
  .Select(s => {
    var cp = s.get_Parameter(BuiltInParameter.ALL_MODEL_COST);
    return new {
      id = s.Id.Value,
      name = s.Name,
      cost = cp is not null && cp.HasValue ? Math.Round(cp.AsDouble(), 4) : (double?)null,
      typeComments = s.get_Parameter(BuiltInParameter.ALL_MODEL_TYPE_COMMENTS)?.AsString() ?? "",
    };
  }).ToList();

var units = new FilteredElementCollector(doc).OfClass(typeof(FamilyInstance)).Cast<FamilyInstance>()
  .Where(i => i.Symbol.Family.Name == "${FAMILY_NAME}")
  .OrderBy(i => i.Id.Value)
  .Select(u => {
    var bb = u.get_BoundingBox(null);
    return new {
      id = u.Id.Value,
      mark = u.get_Parameter(BuiltInParameter.ALL_MODEL_MARK)?.AsString() ?? "",
      typeName = u.Symbol.Name,
      dxIn = Math.Round((bb.Max.X - bb.Min.X) * 12, 3),
      dyIn = Math.Round((bb.Max.Y - bb.Min.Y) * 12, 3),
      dzIn = Math.Round((bb.Max.Z - bb.Min.Z) * 12, 3),
      connectors = Ports(u).OrderBy(c => c.Id).Select(c => {
        var (ducts, fittings) = Walk(c);
        return new {
          id = c.Id,
          shape = c.Shape.ToString(),
          diaIn = c.Shape == ConnectorProfileType.Round ? Math.Round(c.Radius * 24, 3) : (double?)null,
          widthIn = c.Shape == ConnectorProfileType.Rectangular ? Math.Round(c.Width * 12, 3) : (double?)null,
          heightIn = c.Shape == ConnectorProfileType.Rectangular ? Math.Round(c.Height * 12, 3) : (double?)null,
          dirX = Math.Round(c.CoordinateSystem.BasisZ.X, 3),
          originX = Math.Round(c.Origin.X, 4),
          originY = Math.Round(c.Origin.Y, 4),
          originZ = Math.Round(c.Origin.Z, 4),
          connected = c.IsConnected,
          peers = c.AllRefs.Cast<Connector>().Where(r => r.ConnectorType != ConnectorType.Logical && r.Owner.Id != u.Id)
            .Select(r => r.Owner.Id.Value).OrderBy(x => x).ToList(),
          reachableDuctIds = ducts,
          viaFittingIds = fittings,
        };
      }).ToList(),
    };
  }).ToList();

Result(new {
  families,
  types,
  units,
  ductCount = new FilteredElementCollector(doc).OfClass(typeof(Duct)).GetElementCount(),
  fittingCount = new FilteredElementCollector(doc).OfCategory(BuiltInCategory.OST_DuctFitting).WhereElementIsNotElementType().GetElementCount(),
});
`;

const READ_SYSTEMS = `
Result(new FilteredElementCollector(doc!).OfClass(typeof(MechanicalSystem)).Cast<MechanicalSystem>()
  .OrderBy(s => s.Id.Value).Select(s => new {
    id = s.Id.Value,
    name = s.Name,
    systemType = s.SystemType.ToString(),
    isEmpty = s.IsEmpty,
    baseEquipmentId = s.BaseEquipment?.Id.Value,
    elementIds = s.Elements.Cast<Element>().Select(e => e.Id.Value).OrderBy(x => x).ToList(),
    ductIds = s.DuctNetwork.Cast<Element>().OfType<Duct>().Select(x => x.Id.Value).OrderBy(x => x).ToList(),
  }).ToList());
`;

const VERIFY_FRESH_PROJECT = `
static IEnumerable<Connector> Ports(Element e) =>
  ((e as MEPCurve)?.ConnectorManager ?? (e as FamilyInstance)?.MEPModel?.ConnectorManager)?.Connectors.Cast<Connector>()
    .Where(c => c.Domain == Domain.DomainHvac && c.ConnectorType != ConnectorType.Logical) ?? [];

var fam = new FilteredElementCollector(doc!).OfClass(typeof(Family)).Cast<Family>().First(f => f.Name == "${FAMILY_NAME}");
var rfaPath = Path.Combine(Arg<string>("folder"), "${FAMILY_NAME}_edited.rfa");
var fdoc = doc.EditFamily(fam);
try {
  fdoc.SaveAs(rfaPath, new SaveAsOptions { OverwriteExistingFile = true });
} finally { fdoc.Close(false); }

var fresh = app.Application.NewProjectDocument(UnitSystem.Imperial);
try {
  using (var tx = new Transaction(fresh, "Load and place edited family")) {
    tx.Start();
    fresh.LoadFamily(rfaPath, out var loaded);
    var level = new FilteredElementCollector(fresh).OfClass(typeof(Level)).Cast<Level>().First();
    var syms = loaded.GetFamilySymbolIds().Select(id => (FamilySymbol)fresh.GetElement(id)).OrderBy(s => s.Name).ToList();
    double x = 0;
    var rows = new List<object>();
    foreach (var sym in syms) {
      if (!sym.IsActive) sym.Activate();
      var inst = fresh.Create.NewFamilyInstance(new XYZ(x, 0, 0), sym, level, StructuralType.NonStructural);
      x += 12;
      fresh.Regenerate();
      var bb = inst.get_BoundingBox(null);
      rows.Add(new {
        typeName = sym.Name,
        dxIn = Math.Round((bb.Max.X - bb.Min.X) * 12, 3),
        dyIn = Math.Round((bb.Max.Y - bb.Min.Y) * 12, 3),
        dzIn = Math.Round((bb.Max.Z - bb.Min.Z) * 12, 3),
        connectors = Ports(inst).OrderBy(c => c.Id).Select(c => new {
          shape = c.Shape.ToString(),
          diaIn = c.Shape == ConnectorProfileType.Round ? Math.Round(c.Radius * 24, 3) : (double?)null,
          widthIn = c.Shape == ConnectorProfileType.Rectangular ? Math.Round(c.Width * 12, 3) : (double?)null,
          heightIn = c.Shape == ConnectorProfileType.Rectangular ? Math.Round(c.Height * 12, 3) : (double?)null,
          dirX = Math.Round(c.CoordinateSystem.BasisZ.X, 3),
        }).ToList(),
      });
    }
    tx.Commit();
    Result(rows);
  }
} finally { fresh.Close(false); }
`;

const POST_ONE_UNDO = `
var undoId = RevitCommandId.LookupPostableCommandId(PostableCommand.Undo);
var canPost = undoId is not null && app.CanPostCommand(undoId);
if (!canPost) throw new InvalidOperationException("Revit cannot post Undo on the active document.");
app.PostCommand(undoId);
Result(new { posted = true, command = undoId!.Name });
`;

const SAVE_CLEAN = `
doc!.Save();
Result(new { saved = true, isModified = doc.IsModified });
`;

async function liveFenceOf(p: Proof, fence: OpenFence): Promise<OpenFence> {
  const listed = (await p.revit.client.listDocs(p.signal)).documents;
  return (
    listed.find(
      (d) =>
        d.fence.openIncarnationId === fence.openIncarnationId &&
        d.fence.openSequence === fence.openSequence,
    )?.fence ?? fence
  );
}

async function peRun<T>(
  p: Proof,
  fence: OpenFence,
  source: string,
  input: JsonObject,
  options: {
    readonly mode: "read" | "commit";
    readonly allowIrreversible: boolean;
    readonly sourceName: string;
  },
): Promise<{ readonly envelope: OpEnvelope; readonly response: RunResponse<T> }> {
  const expectedFence = await liveFenceOf(p, fence);
  let envelope: OpEnvelope;
  try {
    envelope = await p.revit.client.invokeOp(
      {
        requestId: randomUUID(),
        opName: "pe.run",
        expectedFence,
        input: {
          source,
          input,
          mode: options.mode,
          allowIrreversible: options.allowIrreversible,
          workspace: { sourceName: options.sourceName, suppressDialogs: true },
        },
      },
      p.signal,
    );
  } catch (err) {
    if (err instanceof RevitAgentRpcError && err.opEnvelope) {
      envelope = err.opEnvelope;
    } else {
      throw err;
    }
  }
  return { envelope, response: envelope.result as unknown as RunResponse<T> };
}

async function openWorkCopy(p: Proof, tag: string) {
  const fixtureFile = savedFixturePath();
  const sha = createHash("sha256").update(readFileSync(fixtureFile)).digest("hex");
  expect(sha).toBe(FIXTURE_SHA256);

  const workPath = join(p.folder, `${tag}.rvt`);
  copyFileSync(fixtureFile, workPath);
  const active = await p.revit.client.openDocument(
    { path: workPath, windowMode: "windowed" },
    { signal: p.signal },
  );

  const runStep = async <T>(
    source: string,
    input: JsonObject,
    mode: "read" | "commit",
    allowIrreversible: boolean,
    sourceName: string,
  ) => {
    const { response } = await peRun<T>(p, active.fence, source, input, {
      mode,
      allowIrreversible,
      sourceName,
    });
    expect(response.verdict, JSON.stringify(response)).toBe("ok");
    return response;
  };

  return { fixtureFile, active, runStep };
}

test(
  "resizing a loaded family preserves project type values, keeps every connected duct, preserves systems, verifies in a fresh project, and one undo restores all",
  withRevit(want, async (p) => {
    const { fixtureFile, runStep } = await openWorkCopy(p, "w44-resize-copy");

    await runStep(
      SEED_PROJECT_TYPE_VALUE,
      { typeName: SEEDED_TYPE, cost: SEEDED_COST, typeComments: SEEDED_COMMENTS },
      "commit",
      false,
      "seed-type-values.cs",
    );

    const before = (await runStep<ModelSnapshot>(READ_STATE, {}, "read", false, "before.cs"))
      .result!;
    const beforeSystems = (
      await runStep<SystemSnapshot[]>(READ_SYSTEMS, {}, "read", false, "systems-before.cs")
    ).result!;
    expect(before.families.map((f) => f.name)).toEqual([FAMILY_NAME]);
    expect(before.types.find((t) => t.name === SEEDED_TYPE)).toMatchObject({
      cost: SEEDED_COST,
      typeComments: SEEDED_COMMENTS,
    });
    expect(before.units).toHaveLength(3);
    for (const unit of before.units) {
      expect(unit.connectors).toHaveLength(2);
      expect(unit.connectors.every((c) => c.connected && c.reachableDuctIds.length === 1)).toBe(
        true,
      );
    }

    const job = await runStep<RunResult>(
      extractSkillScript(),
      { family: FAMILY_NAME, types: NAILOR_TYPES },
      "commit",
      false,
      "edit-loaded-families.SKILL.cs",
    );
    expect(job.envelope?.outerTransactionGroupOpened).toBe(true);
    expect(job.envelope?.assimilated).toBe(true);
    expect(job.envelope?.blockedIrreversibleEvents).toEqual([]);

    const result = job.result!;
    expect(result.family).toBe(FAMILY_NAME);
    expect(result.placed).toBe(3);
    expect(result.checkedCount).toBe(6);
    expect(result.keptCount).toBe(6);
    expect(result.lostCount).toBe(0);
    expect(result.derivedChanges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          scope: "type",
          owner: "Size 8",
          name: "Half Height",
          reason: "formula: Height / 2",
        }),
        expect.objectContaining({
          scope: "type",
          owner: "Size 8",
          name: "Neg Half Height",
          reason: "formula: -Height / 2",
        }),
        expect.objectContaining({
          scope: "type",
          owner: "Size 10",
          name: "Half Height",
          reason: "formula: Height / 2",
        }),
        expect.objectContaining({
          scope: "type",
          owner: "Size 10",
          name: "Neg Half Height",
          reason: "formula: -Height / 2",
        }),
      ]),
    );

    const after = (await runStep<ModelSnapshot>(READ_STATE, {}, "read", false, "after.cs")).result!;
    const afterSystems = (
      await runStep<SystemSnapshot[]>(READ_SYSTEMS, {}, "read", false, "systems-after.cs")
    ).result!;
    expect(after.families.map((f) => f.name)).toEqual([FAMILY_NAME]);
    expect(after.types.find((t) => t.name === SEEDED_TYPE)).toMatchObject({
      cost: SEEDED_COST,
      typeComments: SEEDED_COMMENTS,
    });
    const afterSize10 = after.types.find((t) => t.name === "Size 10")!;
    expect(afterSize10.cost).not.toBe(SEEDED_COST);
    expect(afterSize10.cost === null || afterSize10.cost === 0).toBe(true);
    expect(afterSize10.typeComments).toBe("");

    const byMark = (snap: ModelSnapshot, mark: string) => snap.units.find((u) => u.mark === mark)!;
    const a1 = byMark(after, "VAV-1");
    const a2 = byMark(after, "VAV-2");
    const a3 = byMark(after, "VAV-3");
    expect(a1.dxIn).toBeCloseTo(15.5, 1);
    expect(a1.dyIn).toBeCloseTo(12.0, 1);
    expect(a1.dzIn).toBeCloseTo(12.5, 1);
    expect(a2.dxIn).toBeCloseTo(15.5, 1);
    expect(a2.dyIn).toBeCloseTo(14.0, 1);
    expect(a2.dzIn).toBeCloseTo(12.5, 1);
    expect(a3.dxIn).toBeCloseTo(15.5, 1);
    expect(a3.dyIn).toBeCloseTo(14.0, 1);
    expect(a3.dzIn).toBeCloseTo(12.5, 1);

    for (const prevUnit of before.units) {
      const nextUnit = after.units.find((u) => u.id === prevUnit.id)!;
      for (const prevConn of prevUnit.connectors) {
        const nextConn = nextUnit.connectors.find(
          (c) => Math.sign(c.dirX) === Math.sign(prevConn.dirX),
        )!;
        expect(nextConn.connected).toBe(true);
        expect(nextConn.reachableDuctIds).toEqual(prevConn.reachableDuctIds);
      }
    }
    expect(afterSystems.map((s) => ({ id: s.id, name: s.name }))).toEqual(
      beforeSystems.map((s) => ({ id: s.id, name: s.name })),
    );

    const fresh = (
      await runStep<FreshTypeCheck[]>(
        VERIFY_FRESH_PROJECT,
        { folder: p.folder },
        "commit",
        true,
        "fresh.cs",
      )
    ).result!;
    expect(fresh).toHaveLength(2);
    const f8 = fresh.find((t) => t.typeName === "Size 8")!;
    const f10 = fresh.find((t) => t.typeName === "Size 10")!;
    expect(f8).toMatchObject({ dxIn: 15.5, dyIn: 12, dzIn: 12.5 });
    expect(f8.connectors.find((c) => c.dirX < 0)).toMatchObject({ shape: "Round", diaIn: 7.875 });
    const f8Out = f8.connectors.find((c) => c.dirX > 0)!;
    expect(f8Out).toMatchObject({ shape: "Rectangular" });
    expect([f8Out.widthIn, f8Out.heightIn].sort((a, b) => a! - b!)).toEqual([12, 12.5]);
    expect(f10).toMatchObject({ dxIn: 15.5, dyIn: 14, dzIn: 12.5 });
    expect(f10.connectors.find((c) => c.dirX < 0)).toMatchObject({ shape: "Round", diaIn: 9.875 });
    const f10Out = f10.connectors.find((c) => c.dirX > 0)!;
    expect(f10Out).toMatchObject({ shape: "Rectangular" });
    expect([f10Out.widthIn, f10Out.heightIn].sort((a, b) => a! - b!)).toEqual([12.5, 14]);

    const undoPosted = (
      await runStep<{ posted: boolean; command: string }>(
        POST_ONE_UNDO,
        {},
        "read",
        false,
        "undo.cs",
      )
    ).result!;
    expect(undoPosted.posted).toBe(true);

    let afterUndo: ModelSnapshot | undefined;
    await expect
      .poll(
        async () => {
          afterUndo = (await runStep<ModelSnapshot>(READ_STATE, {}, "read", false, "after-undo.cs"))
            .result!;
          return afterUndo.units.map((u) => [u.dxIn, u.dyIn, u.dzIn]);
        },
        { timeout: 30_000, interval: 500 },
      )
      .toEqual(before.units.map((u) => [u.dxIn, u.dyIn, u.dzIn]));

    const systemsAfterUndo = (
      await runStep<SystemSnapshot[]>(READ_SYSTEMS, {}, "read", false, "systems-after-undo.cs")
    ).result!;
    expect(afterUndo).toEqual(before);
    expect(systemsAfterUndo).toEqual(beforeSystems);

    await runStep<{ saved: boolean }>(SAVE_CLEAN, {}, "commit", true, "save-clean.cs");
    expect(createHash("sha256").update(readFileSync(fixtureFile)).digest("hex")).toBe(
      FIXTURE_SHA256,
    );

    const record = {
      fixtureSha256: FIXTURE_SHA256,
      before,
      beforeSystems,
      job: {
        runId: job.runId,
        verdict: job.verdict,
        envelope: job.envelope,
        changes: job.changes,
        result,
      },
      after,
      afterSystems,
      fresh,
      undoPosted,
      afterUndo,
      systemsAfterUndo,
    };
    writeFileSync(
      join(p.evidence, "w44-resize-evidence.json"),
      JSON.stringify(record, null, 2) + "\n",
    );
    console.log("W44_RESIZE_EVIDENCE " + JSON.stringify(record));
  }),
);

test(
  "a non-Length parameter in types is refused by name before anything changes and points to the families route",
  withRevit(want, async (p) => {
    const { fixtureFile, active, runStep } = await openWorkCopy(p, "w44-nonlength-copy");

    const before = (await runStep<ModelSnapshot>(READ_STATE, {}, "read", false, "before.cs"))
      .result!;
    const beforeSystems = (
      await runStep<SystemSnapshot[]>(READ_SYSTEMS, {}, "read", false, "systems-before.cs")
    ).result!;

    const refused = await peRun<RunResult>(
      p,
      active.fence,
      extractSkillScript(),
      {
        family: FAMILY_NAME,
        types: { "Size 8": { "Casing Length": 15.5, Cost: 450 } },
      },
      { mode: "commit", allowIrreversible: false, sourceName: "non-length-refusal.cs" },
    );
    expect(refused.response.verdict).toBe("failed");
    expect(refused.response.error?.message).toContain("Cost");
    expect(refused.response.error?.message).toContain("families");

    const after = (
      await runStep<ModelSnapshot>(READ_STATE, {}, "read", false, "after-nonlength.cs")
    ).result!;
    const afterSystems = (
      await runStep<SystemSnapshot[]>(READ_SYSTEMS, {}, "read", false, "systems-after-nonlength.cs")
    ).result!;
    expect(after).toEqual(before);
    expect(afterSystems).toEqual(beforeSystems);

    await runStep<{ saved: boolean }>(SAVE_CLEAN, {}, "commit", true, "save-clean.cs");
    expect(createHash("sha256").update(readFileSync(fixtureFile)).digest("hex")).toBe(
      FIXTURE_SHA256,
    );

    const record = {
      fixtureSha256: FIXTURE_SHA256,
      refused: {
        runId: refused.response.runId,
        verdict: refused.response.verdict,
        error: refused.response.error,
        envelope: refused.response.envelope,
      },
      unchanged: true,
    };
    writeFileSync(
      join(p.evidence, "w44-nonlength-evidence.json"),
      JSON.stringify(record, null, 2) + "\n",
    );
    console.log("W44_NONLENGTH_EVIDENCE " + JSON.stringify(record));
  }),
);

test(
  "a refused family reload rolls back, reports Revit's reason, and leaves the project unchanged",
  withRevit(want, async (p) => {
    const { fixtureFile, active, runStep } = await openWorkCopy(p, "w44-refusal-copy");

    const before = (await runStep<ModelSnapshot>(READ_STATE, {}, "read", false, "before.cs"))
      .result!;
    const beforeSystems = (
      await runStep<SystemSnapshot[]>(READ_SYSTEMS, {}, "read", false, "systems-before.cs")
    ).result!;

    const forcedRefusal = await peRun<RunResult>(
      p,
      active.fence,
      injectFamilyEdit(extractSkillScript(), FORCE_REFUSAL_EDIT),
      { family: FAMILY_NAME, types: NAILOR_TYPES },
      { mode: "commit", allowIrreversible: false, sourceName: "forced-refusal.cs" },
    );
    expect(forcedRefusal.response.verdict).toBe("failed");
    expect(forcedRefusal.response.error?.message.trim().length).toBeGreaterThan(0);
    expect(forcedRefusal.response.envelope?.outerTransactionGroupOpened).toBe(true);
    expect(forcedRefusal.response.envelope?.rolledBack).toBe(true);
    expect(forcedRefusal.response.envelope?.postRollbackRestored).toBe(true);
    expect(forcedRefusal.response.envelope?.postRollbackResidue).toEqual([]);

    const after = (await runStep<ModelSnapshot>(READ_STATE, {}, "read", false, "after-refusal.cs"))
      .result!;
    const afterSystems = (
      await runStep<SystemSnapshot[]>(READ_SYSTEMS, {}, "read", false, "systems-after-refusal.cs")
    ).result!;
    expect(after).toEqual(before);
    expect(afterSystems).toEqual(beforeSystems);

    await runStep<{ saved: boolean }>(SAVE_CLEAN, {}, "commit", true, "save-clean.cs");
    expect(createHash("sha256").update(readFileSync(fixtureFile)).digest("hex")).toBe(
      FIXTURE_SHA256,
    );

    const record = {
      fixtureSha256: FIXTURE_SHA256,
      before,
      beforeSystems,
      forcedRefusal: {
        runId: forcedRefusal.response.runId,
        verdict: forcedRefusal.response.verdict,
        error: forcedRefusal.response.error,
        envelope: forcedRefusal.response.envelope,
      },
      after,
      afterSystems,
      unchanged: true,
    };
    writeFileSync(
      join(p.evidence, "w44-refusal-evidence.json"),
      JSON.stringify(record, null, 2) + "\n",
    );
    console.log("W44_REFUSAL_EVIDENCE " + JSON.stringify(record));
  }),
);

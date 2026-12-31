import { readPeError } from "@pe/host-contracts/pe-api";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, test } from "vite-plus/test";
import { withRevit } from "./src/with-revit.ts";

const want = { year: 2026, model: "snowdon-26" } as const;
const SKILL_PATH = resolve(
  import.meta.dirname,
  "../../packages/product-catalog/skills/build-revit-family/SKILL.md",
);

const extractTsSnippets = (markdown: string) =>
  [...markdown.matchAll(/```ts\r?\n([\s\S]*?)```/g)].map((m) => m[1]!.trim());

const TITUS_DESV_SPEC = {
  $schema: "/schemas/settings/FamilyFoundry/models.json",
  family: {
    name: "Titus DESV S16 Proof",
    category: "MechanicalEquipment",
    template: "Mechanical Equipment",
    placement: "OneLevelBased",
  },
  parameters: {
    "Casing Length": { dataType: "Length", value: "394mm" },
    "Inlet Collar Length": { dataType: "Length", value: "86mm" },
    "Casing Width": { dataType: "Length", value: "305mm" },
    "Casing Height": { dataType: "Length", value: "203mm" },
    "Inlet Diameter": { dataType: "Length", value: "149mm" },
  },
  types: {
    "Size 6": {},
    "Size 12": {
      "Casing Width": "406mm",
      "Casing Height": "381mm",
      "Inlet Diameter": "302mm",
    },
  },
  datums: {
    "Ref. Level": { normal: "Z", isLevel: true },
    "Center (Left/Right)": { normal: "X" },
    "Center (Front/Back)": { normal: "Y" },
  },
  refPlanes: {
    "inlet-face": { normal: "MinusX", at: "283mm", isReference: "NotAReference" },
  },
  dimensions: {
    "inlet-collar": { between: ["inlet-face", "body.left"], label: "Inlet Collar Length" },
  },
  forms: {
    body: {
      kind: "Prism",
      center: ["Center (Left/Right)", "Center (Front/Back)"],
      bottom: "Ref. Level",
      width: "param:Casing Length",
      depth: "param:Casing Width",
      height: "param:Casing Height",
    },
  },
  connectors: {
    "supply-inlet": {
      domain: "Duct",
      systemType: "SupplyAir",
      on: "inlet-face",
      at: ["Center (Front/Back)", "midway:Ref. Level|body.top"],
      shape: "Round",
      diameter: "param:Inlet Diameter",
      stub: "param:Inlet Collar Length",
      flowDirection: "In",
      flowConfiguration: "Preset",
      lossMethod: "SpecificLoss",
    },
    "supply-discharge": {
      domain: "Duct",
      systemType: "SupplyAir",
      on: "body.right",
      at: ["Center (Front/Back)", "midway:Ref. Level|body.top"],
      shape: "Rectangular",
      width: "param:Casing Width",
      height: "param:Casing Height",
      stub: "25.4mm",
      flowDirection: "Out",
      flowConfiguration: "Preset",
      lossMethod: "SpecificLoss",
    },
  },
};

const FRESH_PROJECT_READBACK = `
var rfaPath = Arg<string>("rfaPath");
var fresh = app.Application.NewProjectDocument(UnitSystem.Metric);
try {
  Family loaded = null;
  using (var t = new Transaction(fresh, "Load and place")) {
    t.Start();
    if (!fresh.LoadFamily(rfaPath, out loaded) || loaded == null)
      throw new InvalidOperationException("LoadFamily returned false.");
    var level = new FilteredElementCollector(fresh).OfClass(typeof(Level)).Cast<Level>().First();
    var symbols = loaded.GetFamilySymbolIds().Select(id => (FamilySymbol)fresh.GetElement(id)).OrderBy(s => s.Name).ToList();
    double x = 0;
    var placed = new List<(string Name, ElementId Id, List<string> Params)>();
    foreach (var sym in symbols) {
      if (!sym.IsActive) sym.Activate();
      var inst = fresh.Create.NewFamilyInstance(new XYZ(x, 0, level.Elevation), sym, level, Autodesk.Revit.DB.Structure.StructuralType.NonStructural);
      x += 10;
      var paramNames = sym.ReadableParameters().Select(p => p.Definition.Name).OrderBy(n => n).ToList();
      placed.Add((sym.Name, inst.Id, paramNames));
    }
    fresh.Regenerate();
    var rows = new List<object>();
    var opts = new Options { ComputeReferences = false, DetailLevel = ViewDetailLevel.Fine, IncludeNonVisibleObjects = false };
    foreach (var item in placed) {
      var inst = (FamilyInstance)fresh.GetElement(item.Id);
      var inv = inst.GetTransform().Inverse;
      var pts = new List<XYZ>();
      void Collect(GeometryElement g) {
        if (g == null) return;
        foreach (var o in g) {
          if (o is GeometryInstance gi) Collect(gi.GetInstanceGeometry());
          else if (o is Solid s && s.Volume > 1e-9)
            foreach (Face f in s.Faces)
              if (f.Triangulate() is Mesh m)
                foreach (var v in m.Vertices) pts.Add(inv.OfPoint(v));
        }
      }
      Collect(inst.get_Geometry(opts));
      double mm = 304.8;
      var extX = Math.Round((pts.Max(p => p.X) - pts.Min(p => p.X)) * mm, 2);
      var extY = Math.Round((pts.Max(p => p.Y) - pts.Min(p => p.Y)) * mm, 2);
      var extZ = Math.Round((pts.Max(p => p.Z) - pts.Min(p => p.Z)) * mm, 2);
      var conns = inst.MEPModel.ConnectorManager.Connectors.Cast<Connector>().Select(c => {
        var o = inv.OfPoint(c.Origin);
        var n = inv.OfVector(c.CoordinateSystem.BasisZ).Normalize();
        return new {
          shape = c.Shape.ToString(),
          direction = c.Direction.ToString(),
          diameterMm = c.Shape == ConnectorProfileType.Round ? (double?)Math.Round(c.Radius * 2 * mm, 2) : null,
          widthMm = c.Shape == ConnectorProfileType.Rectangular ? (double?)Math.Round(c.Width * mm, 2) : null,
          heightMm = c.Shape == ConnectorProfileType.Rectangular ? (double?)Math.Round(c.Height * mm, 2) : null,
          originXMm = Math.Round(o.X * mm, 2),
          normalX = Math.Round(n.X, 3)
        };
      }).ToList();
      rows.Add(new { type = item.Name, extX, extY, extZ, conns, paramNames = item.Params });
    }
    var familyName = loaded.Name;
    t.RollBack();
    Result(new { familyName, rows });
  }
} finally {
  fresh.Close(false);
}
`;

interface LoadTestRow {
  type: string;
  extents: { x: number; y: number; z: number } | null;
  bounds: {
    min: { x: number; y: number; z: number };
    max: { x: number; y: number; z: number };
  } | null;
  connectors: Array<{
    shape: string;
    direction: string | null;
    diameter: number | null;
    width: number | null;
    height: number | null;
    origin: { x: number; y: number; z: number };
    normal: { x: number; y: number; z: number };
  }>;
  error: string | null;
  measurementNote?: string | null;
}

test(
  "S16: skill snippets execute verbatim through /runs, admission errors preserve inputs, loadTest measures units/extents, and fresh-project script reads back",
  withRevit(want, async ({ host, doc, script, open, folder }) => {
    const snippets = extractTsSnippets(readFileSync(SKILL_PATH, "utf8"));
    const buildSnippet = snippets.find((s) => s.includes('"family.build"'))!;
    const lookSnippet = snippets.find((s) => s.includes('"family.look"'))!;
    const loadSnippet = snippets.find((s) => s.includes('"family.loadTest"'))!;
    const schemaSnippet = snippets.find((s) => s.includes('"settings.schema"'))!;
    expect([buildSnippet, lookSnippet, loadSnippet, schemaSnippet].every(Boolean)).toBe(true);

    const post = (path: string, body: unknown) =>
      host.fetch(new URL(path, host.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const runTs = async <T>(
      source: string,
      opts: { mode?: "read" | "commit"; documentKey?: string; timeoutMs?: number } = {},
    ) => {
      const res = await post("/runs", {
        language: "ts",
        mode: opts.mode ?? "read",
        ...(opts.documentKey ? { documentKey: opts.documentKey } : {}),
        ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
        source,
      });
      const text = await res.text();
      expect(res.status, text).toBe(200);
      const receipt = JSON.parse(text) as { status: string; result?: T; error?: string };
      expect(receipt.status, text).toBe("succeeded");
      return receipt.result as T;
    };

    const specPath = join(folder, "titus-desv.json");
    writeFileSync(specPath, JSON.stringify(TITUS_DESV_SPEC, null, 2));

    const missingTarget = await post("/actions", {
      id: crypto.randomUUID(),
      key: "family.build",
      input: { specPath },
    });
    expect(missingTarget.status).toBe(400);
    const missingErr = await readPeError(missingTarget);
    expect(missingErr.message).toContain('{ kind: "session", session');
    expect(missingErr.message).toContain(JSON.stringify(specPath));
    expect(missingErr.message.includes("\n")).toBe(false);

    const wrongTarget = await post("/actions", {
      id: crypto.randomUUID(),
      key: "family.build",
      target: { kind: "host" },
      input: { specPath },
    });
    expect(wrongTarget.status).toBeGreaterThanOrEqual(400);
    expect((await readPeError(wrongTarget)).message).toContain('{ kind: "session", session');

    const callNoDoc = await post("/call", {
      key: "family.loadTest",
      request: { outDir: join(folder, "no-doc") },
    });
    expect(callNoDoc.status).toBe(409);
    const callNoDocErr = await readPeError(callNoDoc);
    expect(callNoDocErr.message).toContain("open family document");
    expect(callNoDocErr.message).toContain("no-doc");

    const schemaResult = await runTs<{ schemaJson?: string }>(schemaSnippet, {
      mode: "read",
      documentKey: doc.key,
    });
    expect(schemaResult.schemaJson).toContain('"title": "FamilyModel"');

    const topology = await host.run("host.topology", {});
    const session = topology.sessions[0]!.sessionId;

    const buildReceipt = await runTs<{
      state: string;
      result?: { outputPath: string; converged: boolean; residueCount: number };
      error?: string;
    }>(
      buildSnippet
        .replace("<sessionId>", session)
        .replace("<abs spec .json>", specPath.replaceAll("\\", "/")),
      { mode: "commit", timeoutMs: 600_000 },
    );
    expect(buildReceipt.state, buildReceipt.error).toBe("succeeded");
    const built = buildReceipt.result!;
    expect(built.converged).toBe(true);
    expect(built.residueCount).toBe(0);
    expect(existsSync(built.outputPath)).toBe(true);

    const deliveredPath = join(folder, "Titus DESV S16 Proof.rfa");
    copyFileSync(built.outputPath, deliveredPath);
    expect(readFileSync(deliveredPath).equals(readFileSync(built.outputPath))).toBe(true);

    const fam = await open("Titus DESV S16 Proof.rfa");
    const lookDir = join(folder, "look");
    const loadMmDir = join(folder, "load-mm");
    const loadInDir = join(folder, "load-in");
    mkdirSync(lookDir, { recursive: true });
    mkdirSync(loadMmDir, { recursive: true });
    mkdirSync(loadInDir, { recursive: true });

    const lookRes = await runTs<{ rows: Array<{ type: string }> }>(
      lookSnippet.replace("<abs dir>", lookDir.replaceAll("\\", "/")),
      { mode: "read", documentKey: fam.doc.key },
    );
    expect(lookRes.rows.map((r) => r.type).sort()).toEqual(["Size 12", "Size 6"]);

    const loadMm = await runTs<{ units: string; rows: LoadTestRow[]; failures: unknown[] }>(
      loadSnippet.replace("<abs dir>", loadMmDir.replaceAll("\\", "/")).replace("<units>", "mm"),
      { mode: "read", documentKey: fam.doc.key },
    );
    expect(loadMm.units).toBe("mm");
    expect(loadMm.failures).toEqual([]);
    const size6 = loadMm.rows.find((r) => r.type === "Size 6")!;
    const size12 = loadMm.rows.find((r) => r.type === "Size 12")!;
    expect(size6.extents!.x).toBeCloseTo(480, 0);
    expect(size6.extents!.y).toBeCloseTo(305, 0);
    expect(size6.extents!.z).toBeCloseTo(203, 0);
    expect(size6.measurementNote).toContain("face triangulation");
    expect(size12.extents!.x).toBeCloseTo(480, 0);
    expect(size12.extents!.y).toBeCloseTo(406, 0);
    expect(size12.extents!.z).toBeCloseTo(381, 0);

    const inlet6 = size6.connectors.find((c) => c.shape === "Round")!;
    const inlet12 = size12.connectors.find((c) => c.shape === "Round")!;
    expect(inlet6.diameter).toBeCloseTo(149, 0);
    expect(inlet6.direction).toBe("In");
    expect(inlet6.normal.x).toBeCloseTo(-1, 2);
    expect(inlet12.diameter).toBeCloseTo(302, 0);
    expect(inlet12.origin.x).toBeCloseTo(inlet6.origin.x, 1);

    const discharge6 = size6.connectors.find((c) => c.shape === "Rectangular")!;
    expect([discharge6.width, discharge6.height].sort((a, b) => a! - b!)).toEqual([
      expect.closeTo(203, 0),
      expect.closeTo(305, 0),
    ]);
    expect(discharge6.direction).toBe("Out");
    expect(discharge6.normal.x).toBeCloseTo(1, 2);

    const loadIn = await runTs<{ units: string; rows: LoadTestRow[] }>(
      loadSnippet.replace("<abs dir>", loadInDir.replaceAll("\\", "/")).replace("<units>", "in"),
      { mode: "read", documentKey: fam.doc.key },
    );
    expect(loadIn.units).toBe("in");
    expect(loadIn.rows.find((r) => r.type === "Size 6")!.extents!.y).toBeCloseTo(305 / 25.4, 1);

    const readback = await script<{
      familyName: string;
      rows: Array<{
        type: string;
        extX: number;
        extY: number;
        extZ: number;
        conns: Array<{
          shape: string;
          direction: string;
          diameterMm: number | null;
          widthMm: number | null;
          heightMm: number | null;
          originXMm: number;
          normalX: number;
        }>;
        paramNames: string[];
      }>;
    }>(FRESH_PROJECT_READBACK, { input: { rfaPath: deliveredPath } });
    expect(readback.familyName).toBe("Titus DESV S16 Proof");
    const rb6 = readback.rows.find((r) => r.type === "Size 6")!;
    const rb12 = readback.rows.find((r) => r.type === "Size 12")!;
    expect(rb6.extX).toBeCloseTo(size6.extents!.x, 0);
    expect(rb6.extY).toBeCloseTo(size6.extents!.y, 0);
    expect(rb6.extZ).toBeCloseTo(size6.extents!.z, 0);
    expect(rb12.extY).toBeCloseTo(406, 0);
    expect(rb12.extZ).toBeCloseTo(381, 0);
    expect(rb6.conns.find((c) => c.shape === "Round")!.diameterMm).toBeCloseTo(149, 0);
    expect(rb12.conns.find((c) => c.shape === "Round")!.diameterMm).toBeCloseTo(302, 0);
    for (const forbidden of ["Voltage", "Weight", "FLA", "MCA"])
      expect(rb6.paramNames.some((n) => n.toLowerCase().includes(forbidden.toLowerCase()))).toBe(
        false,
      );
  }),
);

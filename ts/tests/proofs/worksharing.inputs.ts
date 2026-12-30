import {
  documentActTargetSchema,
  documentKeySchema,
  shellActivity,
  shellTimelineSchema,
  type DocumentKey,
} from "@pe/host-contracts/agent";
import { readPeError } from "@pe/host-contracts/pe-api";
import { createPeClient } from "@pe/product-catalog/catalog";
import { formatProcessStartUtc } from "@positive-energy/revit-client/process-identity";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, win32 } from "node:path";
import { expect } from "vite-plus/test";
import type { z } from "zod";
import type { Input, ProofHost } from "./src/host.ts";
import type { Proof } from "./src/with-revit.ts";

export const MOVED_BY = [3, -40, -0.25] as const;
export const RUN = { from: [3, 0, 10], to: [17, 0, 10], sizeFt: 1 };

const SEED = `using System.IO;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Mechanical;
var seed = app.Application.NewProjectDocument(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData),
    $"Autodesk\\\\RVT {app.Application.VersionNumber}\\\\Templates\\\\English-Imperial\\\\Mechanical-Default.rte"));
string lone = "", left = "", right = "";
string[] run = {};
using (var t = new Transaction(seed, "Proof: ducts")) {
    t.Start();
    var system = new FilteredElementCollector(seed).OfClass(typeof(MechanicalSystemType)).Cast<MechanicalSystemType>().First(s => s.SystemClassification == MEPSystemClassification.SupplyAir).Id;
    var type = new FilteredElementCollector(seed).OfClass(typeof(DuctType)).Cast<DuctType>()
        .First(d => d.Shape == ConnectorProfileType.Round && d.RoutingPreferenceManager.GetNumberOfRules(RoutingPreferenceRuleGroupType.Elbows) > 0).Id;
    var level = new FilteredElementCollector(seed).OfClass(typeof(Level)).Cast<Level>().OrderBy(l => l.Elevation).First().Id;
    Duct Make(XYZ p, XYZ q) {
        var d = Duct.Create(seed, system, type, level, p, q);
        d.get_Parameter(BuiltInParameter.RBS_CURVE_DIAMETER_PARAM).Set(1.0);
        return d;
    }
    XYZ At(double x, double y) => new XYZ(x, y, 10);
    var gap = 2.0 / 12;
    var ring = new[] { Make(At(0, 0), At(10, 0)), Make(At(10 + gap, 0), At(20, 0)), Make(At(20, 0), At(20, 10)), Make(At(20, 10), At(0, 10)), Make(At(0, 10), At(0, 0)) };
    var alone = Make(new XYZ(11, 34, 10.25), new XYZ(11, 46, 10.25));
    seed.Regenerate();
    Connector End(Element e, XYZ near) => ((MEPCurve)e).ConnectorManager.Connectors.Cast<Connector>().Where(c => c.ConnectorType == ConnectorType.End).OrderBy(c => c.Origin.DistanceTo(near)).First();
    foreach (var (x, y, corner) in new[] { (1, 2, At(20, 0)), (2, 3, At(20, 10)), (3, 4, At(0, 10)), (4, 0, At(0, 0)) })
        seed.Create.NewElbowFitting(End(ring[x], corner), End(ring[y], corner));
    var (a, b) = (End(ring[0], At(10, 0)), End(ring[1], At(10 + gap, 0)));
    (lone, left, right) = (alone.UniqueId, $"{a.Owner.Id.Value}:{a.Id}", $"{b.Owner.Id.Value}:{b.Id}");
    run = new[] { ring[0].UniqueId, ring[1].UniqueId };
    t.Commit();
}
seed.SaveAs(Arg<string>("plain"));
seed.EnableWorksharing("Shared Levels and Grids", "Workset1");
var save = new SaveAsOptions();
save.SetWorksharingOptions(new WorksharingSaveAsOptions { SaveAsCentral = true });
seed.SaveAs(Arg<string>("central"), save);
seed.Close(false);
foreach (var name in new[] { "a", "b" })
    WorksharingUtils.CreateNewLocal(ModelPathUtils.ConvertUserVisiblePathToModelPath(Arg<string>("central")), ModelPathUtils.ConvertUserVisiblePathToModelPath(Arg<string>(name)));
Result(new { lone, left, right, run });`;

const at = `using Autodesk.Revit.DB;
var at = app.Application.Documents.Cast<Document>().Single(d => !d.IsLinked && string.Equals(d.PathName, Arg<string>("path"), StringComparison.OrdinalIgnoreCase));
`;
const EDIT = `${at}using (var t = new Transaction(at, "Proof: new material")) {
    t.Start();
    Material.Create(at, "Proof " + Guid.NewGuid());
    t.Commit();
}
Result(at.IsModified);`;
const MODIFIED = `${at}Result(at.IsModified);`;
const OPEN = `using Autodesk.Revit.DB;
Result(app.Application.OpenDocumentFile(ModelPathUtils.ConvertUserVisiblePathToModelPath(Arg<string>("path")), new OpenOptions()).PathName);`;
const NEW_LOCAL = `using Autodesk.Revit.DB;
WorksharingUtils.CreateNewLocal(ModelPathUtils.ConvertUserVisiblePathToModelPath(Arg<string>("central")), ModelPathUtils.ConvertUserVisiblePathToModelPath(Arg<string>("path")));
Result(true);`;

export const NEW_CENTRAL = `using Autodesk.Revit.DB;
var options = new SaveAsOptions();
options.SetWorksharingOptions(new WorksharingSaveAsOptions { SaveAsCentral = true });
doc.SaveAs(Arg<string>("path"), options);
Result(doc.IsWorkshared && !doc.IsDetached);`;

export const TOOLBAR_CLOSE = `using System.Reflection;
${at}var commands = AppDomain.CurrentDomain.GetAssemblies().Select(a => a.GetType("Pe.App.Generation.Commands.GenerationCommands")).Last(t => t is not null)!;
MethodInfo Named(string name) => commands.GetMethod(name, BindingFlags.Static | BindingFlags.NonPublic)!;
var action = commands.GetNestedType("CloseAction", BindingFlags.NonPublic)!;
var holdings = Pe.Revit.Public.Db.DocumentHoldingsReader.Read(at, Arg<string>("key"));
var central = new Pe.Revit.Public.Db.FileIdentityGuard().IsCentralFile(at.PathName, holdings.CentralModelPath) == true;
var links = (System.Collections.IEnumerable)Named("BuildCloseLinks").Invoke(null, new object[] { at, holdings, false, central })!;
var offered = links.Cast<object>().Select(link => link.GetType().GetProperty("Outcome")!.GetValue(link)!.ToString()).ToArray();
var said = new[] { "Save", "SaveAndKeepAll", "SaveAndReleaseUnchanged" }.Select(name => {
    try { Named("ExecuteCloseOutcome").Invoke(null, new object[] { app, at, Enum.Parse(action, name) }); return "done"; }
    catch (TargetInvocationException failure) { return failure.InnerException!.Message; }
}).ToArray();
Result(new { offered, said });`;

export const MOVE = `using Autodesk.Revit.DB;
var by = Arg<double[]>("by");
Transact("Proof: move the lone duct", () => ElementTransformUtils.MoveElement(doc, doc.GetElement(Arg<string>("id")).Id, new XYZ(by[0], by[1], by[2])));
Result(true);`;

export const RELOAD_LATEST = `using Autodesk.Revit.DB;
doc.ReloadLatest(new ReloadLatestOptions());
Result(true);`;

export const DUCT = `using Autodesk.Revit.DB;
var e = doc.GetElement(Arg<string>("id"));
var start = ((LocationCurve)e.Location).Curve.GetEndPoint(0);
var box = e.get_BoundingBox(null);
double[] Xyz(XYZ p) => new[] { p.X, p.Y, p.Z };
Result(new { start = Xyz(start), min = Xyz(box.Min), max = Xyz(box.Max), central = doc.IsWorkshared ? ModelPathUtils.ConvertModelPathToUserVisiblePath(doc.GetWorksharingCentralModelPath()) : null });`;

export const HELD = `using Autodesk.Revit.DB;
var all = new FilteredElementCollector(doc).WhereElementIsNotElementType().ToElements();
Result(new { elements = all.OrderBy(e => e.Id.Value).Select(e => $"{e.Id.Value} {e.VersionGuid}").ToArray(), modified = doc.IsModified,
    borrowed = doc.IsWorkshared ? all.Count(e => WorksharingUtils.GetCheckoutStatus(doc, e.Id) == CheckoutStatus.OwnedByCurrentUser) : 0 });`;

export interface Seeded {
  readonly lone: string;
  readonly left: string;
  readonly right: string;
  readonly run: readonly string[];
}

export async function seedModels({ folder, script }: Pick<Proof, "folder" | "script">) {
  const file = Object.fromEntries(
    ["plain", "central", "a", "b"].map((name) => [name, join(folder, `proof-${name}.rvt`)]),
  ) as Record<"plain" | "central" | "a" | "b", string>;
  return { file, made: await script<Seeded>(SEED, { input: file }) };
}

export const sha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
export const samePath = (one: string | null | undefined, other: string) =>
  win32.normalize(one ?? "").toLowerCase() === win32.normalize(other).toLowerCase();

async function shell({ url, fetch }: ProofHost, read: string, args: object) {
  const body = { read, args };
  const response = await createPeClient(url, fetch).response("reads.value", { body });
  if (!response.ok) throw Error(`${read}: ${(await readPeError(response)).message}`);
  return ((await response.json()) as { value: unknown }).value;
}
export const activity = async (host: ProofHost, asked: z.input<typeof shellActivity.input>) =>
  shellActivity.data.parse(await shell(host, shellActivity.key, asked));
export const timeline = async (host: ProofHost, document: DocumentKey) =>
  shellTimelineSchema.parse(await shell(host, "shell.timeline", { document }));

export function revitDoors({ revit, signal }: Proof, host: ProofHost, script: Proof["script"]) {
  const { launchId, client, match } = revit;
  const { pid, startTimeUtcTicks, executablePath } = match.session.process;
  const began = Date.now() - 600_000;
  const session = {
    selection: { id: launchId },
    process: {
      pid,
      processStartUtc: formatProcessStartUtc(startTimeUtcTicks),
      executable: executablePath ?? "Revit.exe",
    },
  };
  const rows = async () => (await client.listDocs(signal)).documents;
  const find = async (at: string) =>
    (await rows()).find(
      ({ key }) => key.id === at || (!key.isDetached && samePath(key.modelPath, at)),
    );

  async function document(at: string) {
    const row = await find(at);
    expect(row, `${at} is open`).toBeDefined();
    const { key, fence } = row!;
    const act = documentActTargetSchema.parse({
      key: documentKeySchema.parse(key.id),
      fence: {
        incarnationId: fence.openIncarnationId,
        openId: String(fence.openSequence),
        keyEpoch: fence.keyEpoch ?? 0,
      },
    });
    const opening = [act.fence.incarnationId, act.fence.openId].join();
    await expect
      .poll(async () => {
        const seen = await activity(host, {
          fromMs: began,
          toMs: Date.now() + 1,
          sources: ["document"],
          newestFirst: true,
        });
        return seen.rows.flatMap((fact) =>
          fact.source === "document" && fact.lifetime.join() === opening
            ? [fact.next ?? fact.document]
            : [],
        );
      })
      .toContain(act.key);
    return act;
  }
  type To = Input<"instances.save">["to"];
  const saving = async (path: string, to: To = { kind: "self" }) => ({
    session,
    document: await document(path),
    to,
    ...(to.kind === "central" && { release: "all" as const }),
  });
  const closing = async (path: string, unsaved: "keep" | "discard" = "discard") => ({
    session,
    document: await document(path),
    unsaved,
  });
  return {
    session,
    rows,
    document,
    saving,
    closing,
    save: async (path: string, to?: To) => host.run("instances.save", await saving(path, to)),
    close: async (path: string, unsaved?: "keep") =>
      host.run("instances.close", await closing(path, unsaved)),
    edit: async (path: string) => expect(await script(EDIT, { input: { path } })).toBe(true),
    modified: async (path: string) =>
      Boolean(await find(path)) && (await script<boolean>(MODIFIED, { input: { path } })),
    async openRaw(path: string, use: () => Promise<void>) {
      await script(OPEN, { input: { path } });
      try {
        await use();
      } finally {
        const left = await find(path);
        if (left)
          await client.closeDocument({
            documentKeyId: left.key.id,
            expectedFence: left.fence,
            saveChanges: false,
          });
      }
    },
    newLocal: (central: string, path: string) => script(NEW_LOCAL, { input: { central, path } }),
  };
}

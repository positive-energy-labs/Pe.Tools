import { existsSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";
import { expect, test } from "vite-plus/test";
import { withRevit } from "./src/with-revit.ts";

const want = { year: 2026, model: "snowdon-26" } as const;
const setting = { owner: "ducts", tier: "firm", path: ["designFriction"] } as const;

interface Seen {
  readonly name: string;
  readonly open: number;
  readonly user: string;
  readonly firm: string;
  readonly settings: string | null;
}
const LOOK = `
var homes = Pe.Shared.Product.ProductPathing.Homes();
var settings = System.IO.Path.Combine(homes.Firm!, "Settings", "ducts.json");
Result(new {
  name = doc.ProjectInformation.Name,
  open = app.Application.Documents.Cast<Document>().Count(each => !each.IsLinked),
  user = homes.User,
  firm = homes.Firm,
  settings = System.IO.File.Exists(settings) ? System.IO.File.ReadAllText(settings) : null,
});`;
const real = (path: string) => realpathSync.native(path);
const homesOf = (seen: Seen, home: string, shared: string) => {
  const homes = { user: real(seen.user), firm: real(seen.firm) };
  expect(homes).toEqual({ user: real(home), firm: real(join(shared, "Software", "Pe.Tools")) });
  return homes;
};

let first: {
  launchId: string;
  copy: string;
  name: string;
  homes: ReturnType<typeof homesOf>;
};

let left: { folder: string; launchId: string };

test(
  "a proof changes its own copy and its own settings, and Revit sees both",
  withRevit(want, async ({ host, script, revit, doc, home, shared }) => {
    const before = await script<Seen>(LOOK);
    expect(before).toMatchObject({ open: 1, settings: null });
    const homes = homesOf(before, home, shared);
    expect(existsSync(doc.path), doc.path).toBe(true);
    await script(`
using var change = new Transaction(doc, "Rename");
change.Start();
doc.ProjectInformation.Name = "Left by the first proof";
change.Commit();`);
    await host.run("settings.tiers.write", { ...setting, value: 0.14, expectedSha256: null });
    const after = await script<Seen>(LOOK);
    expect(after.name).toBe("Left by the first proof");
    expect(JSON.parse(after.settings!)).toMatchObject({ designFriction: 0.14 });
    first = { launchId: revit.launchId, copy: doc.path, name: after.name, homes };
  }),
);

test(
  "the next proof gets the same Revit and nothing of the proof before it",
  withRevit(want, async ({ host, script, revit, doc, home, shared }) => {
    expect(first, "the proof before this one did not finish").toBeDefined();
    expect(revit.match.action).toBe("reuse");
    expect(revit.launchId).toBe(first.launchId);
    expect(doc.path).not.toBe(first.copy);
    expect(existsSync(first.copy), first.copy).toBe(false);
    const seen = await script<Seen>(LOOK);
    expect(seen).toMatchObject({ open: 1, settings: null });
    expect(seen.name).not.toBe(first.name);
    const homes = homesOf(seen, home, shared);
    console.log("Homes Revit used:", { first: first.homes, second: homes });
    expect(homes.user).not.toBe(first.homes.user);
    expect(homes.firm).not.toBe(first.homes.firm);
    const { tiers } = await host.run("settings.tiers.read", { owner: setting.owner });
    expect(tiers.find(({ tier }) => tier === "firm")).toMatchObject({ sha256: null });
  }),
);

const SEED = `
var folder = Arg<string>("folder");
string At(string name) => System.IO.Path.Combine(folder, name);
ModelPath Model(string name) => ModelPathUtils.ConvertUserVisiblePathToModelPath(At(name));
foreach (var name in new[] { "central.rvt", "alone.rvt" }) {
  var seed = app.Application.NewProjectDocument(UnitSystem.Imperial);
  seed.EnableWorksharing("Shared Levels and Grids", "Workset1");
  var save = new SaveAsOptions();
  save.SetWorksharingOptions(new WorksharingSaveAsOptions { SaveAsCentral = true });
  seed.SaveAs(At(name), save);
  seed.Close(false);
}
foreach (var name in new[] { "renamed.rvt", "closed.rvt", "edited.rvt" })
  WorksharingUtils.CreateNewLocal(Model("central.rvt"), Model(name));
Result(true);`;
const RENAME = `
using var change = new Transaction(doc, "Rename");
change.Start();
doc.ProjectInformation.Name = "Only in this document";
change.Commit();`;
const WHICH = `
Result(new {
  path = doc.PathName, name = doc.ProjectInformation.Name,
  detached = doc.IsDetached, shared = doc.IsWorkshared,
});`;

test(
  "a proof opens files of its own folder and leaves none of them open",
  withRevit(want, async ({ script, folder, open, doc, revit }) => {
    left = { folder, launchId: revit.launchId };
    await expect(open(doc.path)).rejects.toThrow("is outside");
    await script(SEED, { input: { folder } });
    const detached = await open("alone.rvt", { detach: true });
    const renamed = await open("renamed.rvt");
    const closed = await open("closed.rvt");
    const edited = await open("edited.rvt");
    await edited.script(RENAME);
    expect(await edited.script(WHICH)).toMatchObject({
      ...{ path: edited.doc.path, name: "Only in this document" },
      ...{ detached: false, shared: true },
    });
    expect(await detached.script(WHICH)).toMatchObject({ detached: true, shared: true });
    expect(await script<{ name: string }>(WHICH)).not.toMatchObject({
      name: "Only in this document",
    });
    await renamed.script(
      `doc.SaveAs(System.IO.Path.Combine(Arg<string>("folder"), "other.rvt"));`,
      { input: { folder } },
    );
    const { fence, key } = closed.doc;
    await revit.client.closeDocument({ documentKeyId: key, expectedFence: fence });
    const names = async () =>
      (await revit.client.listDocs()).documents.map(({ key }) => basename(key.modelPath ?? ""));
    await expect.poll(names).toEqual(expect.arrayContaining(["other.rvt", "edited.rvt"]));
    expect(await names()).not.toContain("closed.rvt");
  }),
);

test(
  "the proof after it finds one open document and no folder",
  withRevit(want, async ({ script, revit }) => {
    expect(revit.launchId).toBe(left.launchId);
    expect(await script<Seen>(LOOK)).toMatchObject({ open: 1 });
    expect(existsSync(left.folder), left.folder).toBe(false);
  }),
);

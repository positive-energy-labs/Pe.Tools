import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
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

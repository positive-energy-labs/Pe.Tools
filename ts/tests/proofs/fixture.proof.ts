import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { withRevit } from "./src/with-revit.ts";

const want = { year: 2026, model: "snowdon-26" } as const;
const setting = { owner: "ducts", tier: "firm", path: ["designFriction"] } as const;

interface Seen {
  readonly path: string;
  readonly name: string;
  readonly open: string[];
  readonly user: string;
  readonly firm: string | null;
  readonly settings: string | null;
}
const LOOK = `
var homes = Pe.Shared.Product.ProductPathing.Homes();
var settings = homes.Firm is null ? null : System.IO.Path.Combine(homes.Firm, "Settings", "ducts.json");
Result(new {
  path = doc.PathName,
  name = doc.ProjectInformation.Name,
  open = app.Application.Documents.Cast<Document>().Where(each => !each.IsLinked).Select(each => each.PathName).ToArray(),
  user = homes.User,
  firm = homes.Firm,
  settings = settings is not null && System.IO.File.Exists(settings) ? System.IO.File.ReadAllText(settings) : null,
});`;

let first: Seen & { launchId: string };

test(
  "a proof changes its own copy and its own settings, and Revit sees both",
  withRevit(want, async ({ host, script, revit, doc, home, shared }) => {
    const before = await script<Seen>(LOOK);
    expect(before).toMatchObject({ path: doc.path, open: [doc.path], firm: null, user: home });
    await script(`
using var change = new Transaction(doc, "Rename");
change.Start();
doc.ProjectInformation.Name = "Left by the first proof";
change.Commit();`);
    const firm = join(shared, "Software", "Pe.Tools");
    mkdirSync(firm, { recursive: true });
    await host.run("settings.tiers.write", { ...setting, value: 0.14, expectedSha256: null });
    const after = await script<Seen>(LOOK);
    expect(after).toMatchObject({ name: "Left by the first proof", firm });
    expect(JSON.parse(after.settings!)).toMatchObject({ designFriction: 0.14 });
    first = { ...after, launchId: revit.launchId };
  }),
);

test(
  "the next proof gets the same Revit and nothing of the proof before it",
  withRevit(want, async ({ host, script, revit, doc }) => {
    expect(revit.match.action).toBe("reuse");
    expect(revit.launchId).toBe(first.launchId);
    const seen = await script<Seen>(LOOK);
    expect(seen).toMatchObject({ path: doc.path, open: [doc.path], firm: null });
    expect(seen.path).not.toBe(first.path);
    expect(existsSync(first.path), first.path).toBe(false);
    expect(seen.name).not.toBe(first.name);
    expect(seen.user).not.toBe(first.user);
    const { tiers } = await host.run("settings.tiers.read", { owner: setting.owner });
    expect(tiers.find(({ tier }) => tier === "firm")).toMatchObject({ home: null, sha256: null });
  }),
);

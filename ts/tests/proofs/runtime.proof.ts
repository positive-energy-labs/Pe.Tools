import { interpretOpOutcome, RevitAgentRpcError } from "@positive-energy/revit-client/client";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { cloudRecent, recent, seedRecents } from "./recents.inputs.ts";
import { checkout } from "./src/prepare.ts";
import { withRevit } from "./src/with-revit.ts";

const want = { year: 2026, model: "snowdon-26" } as const;

const LOADED_SDK = `using System.Reflection;
Result(System.AppDomain.CurrentDomain.GetAssemblies()
    .Where(a => new[] { "PeSdk.PeTools_", "Pe.Revit.Public", "Pe.Revit.Contracts", "Pe.Revit.Runtime" }.Any(a.GetName().Name!.StartsWith))
    .Select(a => new { name = a.GetName().Name, version = a.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion.Split('+')[0] }));`;
const TERMINALS = `using Autodesk.Revit.DB;
Result(new FilteredElementCollector(doc).OfCategory(BuiltInCategory.OST_DuctTerminal).WhereElementIsNotElementType().Select(e => e.Id.Value));`;
const PLAIN = `Result(new { shared = doc.IsWorkshared, modified = doc.IsModified });`;

test(
  "SDK version only, no project folder: pe-revit and Revit run the pinned SDK, and one read names Revit's own air terminals",
  withRevit(want, async ({ script, host }) => {
    const { tools } = JSON.parse(readFileSync(join(checkout, ".config/dotnet-tools.json"), "utf8"));
    const pinned: string = tools["pe.revit.cli"].version;
    const asked = ["tool", "run", "pe-revit", "--", "version", "--json"];
    const said = execFileSync("dotnet", asked, { cwd: checkout, encoding: "utf8" });
    expect(JSON.parse(said)).toMatchObject({ cliVersion: pinned });
    const loaded = await script<{ name: string; version: string | null }[]>(LOADED_SDK);
    expect(loaded).not.toEqual([]);
    expect(loaded.filter(({ version }) => version !== pinned)).toEqual([]);

    const { nodes } = await host.run("ducts.snapshot.roster", {});
    const read = nodes.filter(({ kind }) => kind === "terminal").map(({ id }) => id);
    expect(read).not.toEqual([]);
    expect(read.toSorted()).toEqual((await script<number[]>(TERMINALS)).toSorted());
  }),
);

test(
  "a model nobody shares cannot be synchronized, whether ownership is given back or not",
  withRevit(want, async ({ script, doc, revit: { client }, signal }) => {
    const plain = { shared: false, modified: false };
    expect(await script(PLAIN)).toEqual(plain);
    const file = () => createHash("sha256").update(readFileSync(doc.path)).digest("hex");
    const open = async () =>
      (await client.listDocs(signal)).documents.find(({ key }) => key.id === doc.key)!.fence;
    const [bytes, expectedFence] = [file(), await open()];
    for (const relinquishAll of [false, true]) {
      const sync = {
        documentKeyId: doc.key,
        mode: "sync-to-central",
        relinquishAll,
        expectedFence,
      };
      const refused = await client.saveDocument(sync, { signal }).then(
        (result) => Error(`It synchronized: ${JSON.stringify(result)}`),
        (error: unknown) => error,
      );
      if (!(refused instanceof RevitAgentRpcError && refused.opEnvelope)) throw refused;
      expect(interpretOpOutcome(refused.opEnvelope)).toMatchObject({
        kind: "refused_pre_effect",
        error: { code: "INVALID_REQUEST", message: expect.stringContaining("workshared document") },
      });
    }
    expect([file(), await open(), await script(PLAIN)]).toEqual([bytes, expectedFence, plain]);
  }),
);

test(
  "Settings shows this Revit, and the Desk finds a recent model by year and says what opening it will do",
  withRevit({ ...want, host: { web: true } }, async ({ home, page, doc, revit, signal }) => {
    const tower = join(home, "Proof Tower.rvt");
    writeFileSync(tower, "never opened");
    const old = recent("Old Mill", "C:\\Models\\Old Mill.rvt", 2025);
    seedRecents(home, [recent("Proof Tower", tower), cloudRecent("Clinic"), old]);
    const { launchId, pid, client } = revit;
    expect((await client.getSessionStatus(launchId, undefined, signal)).shape).toBe("isolated");

    const settings = await page("/settings?section=revit");
    for (const words of [`Revit 2026 ${launchId}`, String(pid), "Managed by Pe.Tools · background"])
      await expect.poll(settings.text).toContain(words);
    await settings.click({ role: "button", name: "Show the desk" });
    const { title } = (await client.listDocs(signal)).documents[0]!.key;
    for (const words of [title!, "Proof Tower", "Clinic", "Old Mill"])
      await expect.poll(settings.text).toContain(words);
    const find = 'input[aria-label="Find a Revit model"]';
    for (const year of ["25", "2025"]) {
      await settings.type(find, year);
      await expect.poll(settings.text).not.toContain("Clinic");
      expect(await settings.text()).toContain("Old Mill");
      await settings.type(find, "Clinic");
      await expect.poll(settings.text).toContain("Clinic");
    }

    await settings.type(find, "Proof Tower");
    await settings.click({ role: "button", name: `Open Proof Tower in Revit 2026 · ${launchId}` });
    const where = `${tower} in the background Revit 2026 (${launchId})`;
    await expect.poll(settings.text).toContain(`Opens ${where}; if it is workshared it stays`);
    await settings.click({ role: "radio", name: "Detached" });
    await expect.poll(settings.text).toContain(`Opens a detached copy of ${where}`);
    await settings.shot("open-plan.png");
    await settings.click({ role: "button", name: "cancel" });
    await expect.poll(settings.text).not.toContain("Opens a detached copy");
    const open = (await client.listDocs(signal)).documents.map(({ key }) => key.id);
    expect(open).toEqual([doc.key]);
  }),
);

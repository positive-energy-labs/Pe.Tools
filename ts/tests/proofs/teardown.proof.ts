import type { DocsListResult } from "@positive-energy/sdk-client/protocol";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { checkout } from "./src/prepare.ts";
import { proofDocuments, withRevit } from "./src/with-revit.ts";

const want = { year: 2026, model: "snowdon-26" };
let launch = "";
const created = new Set<string>();
const fail = `
var path = Arg<string>("path");
var seed = app.Application.NewProjectDocument(UnitSystem.Imperial);
seed.SaveAs(path);
seed.Close(false);
var opened = app.Application.OpenDocumentFile(path);
var created = app.Application.NewProjectDocument(UnitSystem.Imperial);
using (var edit = new Transaction(created, "Proof")) {
    edit.Start();
    created.ProjectInformation.Name = "Unsaved proof";
    edit.Commit();
}
throw new InvalidOperationException("intentional proof failure");`;

test("a failed script leaves a file and an unsaved project to the proof", async (context) => {
  context.onTestFinished(() => {
    if (!launch) return;
    const cli = (...args: string[]) =>
      execFileSync(
        "dotnet",
        [
          "tool",
          "run",
          "pe-sdk",
          "--",
          "docs",
          ...args,
          "--launch",
          launch,
          "--product-id",
          "Pe.Tools",
          "--json",
        ],
        { cwd: checkout, encoding: "utf8", timeout: 60000 },
      );
    const read = () => JSON.parse(cli("list")) as DocsListResult;
    const after = read();
    console.log("AFTER TEARDOWN", launch, JSON.stringify(after));
    expect(after.documents).toEqual([]);
  });
  await withRevit(want, async ({ revit, host, folder }) => {
    launch = revit.launchId;
    const before = (await revit.client.listDocs()).documents;
    console.log("BEFORE SCRIPT", launch, JSON.stringify(before.map((d) => d.fence)));
    try {
      await host.run("scripting.execute", {
        workspaceKey: "default",
        sourceName: "proof.cs",
        scriptContent: fail,
        rollback: false,
        allowIrreversible: true,
        input: { path: join(folder, "opened.rvt") },
      });
    } finally {
      const now = await revit.client.listDocs();
      for (const d of now.documents)
        if (!before.some((b) => b.fence.openIncarnationId === d.fence.openIncarnationId))
          created.add(d.fence.openIncarnationId);
      console.log("BEFORE TEARDOWN", JSON.stringify(now));
      expect(created.size).toBe(2);
    }
  })(context);
});

test(
  "the next proof reuses the seat after the failed script",
  withRevit(want, async ({ revit }) => {
    console.log("REUSE", revit.launchId, revit.match.action);
    expect(revit.launchId).toBe(launch);
    expect(revit.match.action).toBe("reuse");
    expect((await revit.client.listDocs()).documents).toHaveLength(1);
  }),
);

test(
  "a nested proof preserves the renamed original and refuses a different hold",
  withRevit(want, async ({ revit, host, folder, signal, doc }) => {
    const { client, launchId, match } = revit;
    const cleanup = await proofDocuments(client, launchId, match.hold.id, signal);
    const stale = await proofDocuments(client, launchId, "different-hold", signal);
    await host.run("scripting.execute", {
      workspaceKey: "default",
      sourceName: "proof.cs",
      scriptContent: `doc.SaveAs(Arg<string>("path"));
app.Application.NewProjectDocument(UnitSystem.Imperial);
Result(true);`,
      rollback: false,
      allowIrreversible: true,
      input: { path: join(folder, "moved.rvt") },
    });
    await expect(stale()).rejects.toThrow("no longer owns");
    expect((await client.listDocs()).documents).toHaveLength(2);
    await cleanup();
    const after = await client.listDocs();
    console.log("PRESERVED", doc.fence, JSON.stringify(after));
    expect(after.documents).toHaveLength(1);
    expect(after.documents[0]?.fence.openIncarnationId).toBe(doc.fence.openIncarnationId);
    expect(after.documents[0]?.key.id).not.toBe(doc.key);
  }),
);

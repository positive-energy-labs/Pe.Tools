import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveStateRoot } from "@positive-energy/sdk-client/session-discovery";
import { expect, test } from "vite-plus/test";
import { ADDIN, configurationFor } from "./src/prepare.ts";
import { runRuntime, sampleFor } from "./src/run-runtime.ts";
import { withRevit } from "./src/with-revit.ts";

function stop(year: number, isolation = false) {
  return withRevit(
    {
      year,
      model: sampleFor(year),
      host: {
        seed: (_, env) => {
          delete env.PE_TOOLS_REVIT_LAUNCH_ID;
        },
      },
    },
    async ({ host, script, revit, doc, evidence, folder, signal }) => {
      const record = (event: string, value: unknown) => {
        const row = JSON.stringify({ at: Date.now(), event, value });
        appendFileSync(join(evidence, "stop.jsonl"), row + "\n");
        console.log(row);
      };
      const request = async (path: string, body?: object) => {
        const response = await host.fetch(path, {
          headers: { accept: "application/json", "content-type": "application/json" },
          ...(body && { method: "POST", body: JSON.stringify(body) }),
        });
        const value = await response.json();
        record(path, value);
        expect(response.status, JSON.stringify(value)).toBe(200);
        return value;
      };
      await runRuntime(script, year, record);
      const read = "Result(doc.ProjectInformation.Name);";
      const original = await script<string>(read);
      const target = { language: "cs", sessionId: revit.launchId, documentKey: doc.key };
      record("before", { original, pid: revit.pid, opening: doc.fence.openIncarnationId });
      const edit = `using (var tx = new Transaction(doc, "Edit before Stop")) {
  tx.Start();
  doc.ProjectInformation.Name = Arg<string>("runId");
  tx.Commit();
}`;
      const mark = `System.IO.File.WriteAllText(Arg<string>("marker"), doc.ProjectInformation.Name);`;
      const spin = `${edit}
${mark}
var end = System.DateTime.UtcNow.AddSeconds(45);
while (System.DateTime.UtcNow < end) {
  System.Threading.Thread.Sleep(20);
}
throw new System.Exception("Stop did not arrive");`;
      const each = `var first = true;
var end = System.DateTime.UtcNow.AddSeconds(45);
foreach (Element el in new FilteredElementCollector(doc).WhereElementIsNotElementType().ToElements()) {
  using (var tx = new Transaction(doc, "Update from element")) {
    tx.Start();
    doc.ProjectInformation.Name = first ? Arg<string>("runId") : el.UniqueId;
    tx.Commit();
  }
  if (first) { ${mark} first = false; }
  if (System.DateTime.UtcNow >= end) break;
}
throw new System.Exception("Stop did not arrive");`;
      const blocked = `void Changed(object sender, Autodesk.Revit.DB.Events.DocumentChangedEventArgs args) {
  ${mark}
  System.Threading.Thread.Sleep(6000);
  System.IO.File.WriteAllText(Arg<string>("marker") + ".returned", "returned");
}
app.Application.DocumentChanged += Changed;
try { ${edit} } finally { app.Application.DocumentChanged -= Changed; }`;
      const loop = async (source: string, during?: () => Promise<void>) => {
        const runId = randomUUID();
        const marker = join(folder, runId);
        record("script", { runId, source });
        const pending = request("/runs", {
          ...target,
          runId,
          mode: "commit",
          input: { marker, runId },
          source: "using Autodesk.Revit.DB;\n" + source,
        });
        try {
          await Promise.race([
            expect.poll(() => existsSync(marker), { timeout: 35000 }).toBe(true),
            pending.then((r) => {
              throw Error(JSON.stringify(r));
            }),
          ]);
          const changed = readFileSync(marker, "utf8");
          record("inside", changed);
          expect(changed).toBe(runId);
          await during?.();
          expect(await request("/runs/" + runId)).toMatchObject({
            status: "running",
            phase: "executing",
            invokedCalls: ["runCsharp"],
          });
        } finally {
          if ((await request("/runs/" + runId)).status === "running")
            await request("/runs/" + runId + "/cancel", {});
        }
        if (source === blocked) {
          const queued = randomUUID();
          const waiting = request("/runs", {
            ...target,
            runId: queued,
            source: read,
            timeoutMs: 1200,
          });
          await expect.poll(async () => (await host.fetch("/runs/" + queued)).ok).toBe(true);
          expect(await request("/runs/" + queued)).toMatchObject({
            status: "running",
            phase: "queued",
            waitingFor: runId,
            steps: [],
          });
          expect(await waiting).toMatchObject({
            status: "timed_out",
            effect: "unchanged",
            invokedCalls: [],
            error: expect.stringContaining("Nothing ran"),
          });
          const claim = await revit.client.getOp(runId + ":1");
          record("Revit while stopping", claim);
          expect(claim.verdict).toBe("running");
          expect(await request("/runs/" + runId)).toMatchObject({
            status: "running",
            phase: "stopping",
          });
          expect(existsSync(marker + ".returned")).toBe(false);
        }
        expect(await pending).toMatchObject({
          status: "cancelled",
          effect: "unchanged",
          result: {
            result: {
              envelope: {
                outerTransactionGroupOpened: true,
                rolledBack: true,
                postRollbackRestored: true,
                recoveryUncertain: false,
              },
            },
          },
        });
        if (source === blocked) expect(existsSync(marker + ".returned")).toBe(true);
        const after = await script<string>(read);
        record("independent read", after);
        expect(after).toBe(original);
        const current = (await revit.client.listDocs()).documents.find((d) => d.key.id === doc.key);
        expect(current?.fence.openIncarnationId).toBe(doc.fence.openIncarnationId);
        expect(await request("/runs", { ...target, source: read })).toMatchObject({
          status: "succeeded",
          result: { result: original },
        });
      };
      if (!isolation) {
        await loop(spin);
        await loop(each);
        await loop(blocked);
        const session = await revit.client.getSessionStatus(
          revit.launchId,
          resolveStateRoot(),
          signal,
        );
        const pipeName = session.products.find((p) => p.productId === "Pe.Tools")?.pipeName;
        if (!pipeName) throw Error("No pipe for the matched Pe.Tools session");
        const samples = [];
        for (let i = 0; i < 20; i++) {
          const start = performance.now();
          const docs = await revit.client.forPipe(pipeName, "Pe.Tools").listDocs(signal);
          samples.push(performance.now() - start);
          expect(docs.documents.find((d) => d.key.id === doc.key)?.fence.openIncarnationId).toBe(
            doc.fence.openIncarnationId,
          );
        }
        record("listDocs ms per unreviewed action", samples);
        return;
      }
      const { receipt, refusal } = await revit.client.matchSession(
        {
          projectPath: ADDIN,
          revitMajorYear: year,
          configuration: configurationFor(year),
          background: true,
        },
        signal,
      );
      if (!receipt) throw Error(refusal?.message ?? "No second session");
      const { launchId, process: peer } = receipt.session;
      try {
        record("second", { launchId, pid: peer.pid });
        expect(peer.pid).not.toBe(revit.pid);
        await loop(spin, async () => {
          expect(
            await request("/runs", {
              sessionId: launchId,
              language: "cs",
              timeoutMs: 20000,
              source: "Result(System.Diagnostics.Process.GetCurrentProcess().Id);",
            }),
          ).toMatchObject({ status: "succeeded", result: { result: peer.pid } });
        });
      } finally {
        const release = await revit.client.releaseSession(
          launchId,
          receipt.hold.id,
          resolveStateRoot(),
        );
        expect(release.released, release.message).toBe(true);
      }
    },
  );
}

for (const year of [2024, 2025, 2026])
  test(`${year}-single Stop rolls back a live edit and the same opening runs again`, stop(year));
for (const year of [2024, 2026])
  test(`${year}-isolation Stop rolls back while a second Revit stays responsive`, stop(year, true));

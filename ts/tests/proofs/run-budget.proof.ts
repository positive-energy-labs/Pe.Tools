import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createPeClient } from "@pe/product-catalog/catalog";
import { expect, test } from "vite-plus/test";
import { runRuntime, sampleFor } from "./src/run-runtime.ts";
import { withRevit } from "./src/with-revit.ts";

test(
  "2026 script and run honor their own budgets beyond a minute",
  withRevit(
    { year: 2026, model: sampleFor(2026) },
    async ({ host, script, revit, doc, folder, evidence }) => {
      const record = (event: string, value: unknown) => {
        const row = JSON.stringify({ at: Date.now(), event, value });
        appendFileSync(join(evidence, "budget.jsonl"), row + "\n");
        console.log(row);
      };
      await runRuntime(script, 2026, record);
      const client = createPeClient(host.url, host.fetch);
      const read = "Result(doc.ProjectInformation.Name);";
      record("before", {
        original: await script<string>(read),
        pid: revit.pid,
        opening: doc.fence.openIncarnationId,
      });
      for (const route of ["action", "run"]) {
        const id = randomUUID();
        const marker = join(folder, id);
        const source = `using Autodesk.Revit.DB;
using(var tx=new Transaction(doc,"Long script edit")){
 tx.Start();
 doc.ProjectInformation.Name="${id}";
 tx.Commit();
}
var marker=@"${marker}";
var clock=System.Diagnostics.Stopwatch.StartNew();
try {
 while(clock.Elapsed.TotalSeconds<75){
  System.IO.File.AppendAllText(marker,clock.ElapsedMilliseconds.ToString()+"\\n");
  System.Threading.Thread.Sleep(1000);
 }
} finally { System.IO.File.AppendAllText(marker,"finished\\n"); }
Result(doc.ProjectInformation.Name);`;
        const start = Date.now();
        record("start", { route, id, source });
        let receipt;
        if (route === "action") {
          const { openIncarnationId: incarnationId, openSequence, keyEpoch } = doc.fence;
          const body = {
            id,
            key: "scripting.execute",
            input: {
              workspaceKey: "default",
              sourceName: "proof.cs",
              scriptContent: source,
              rollback: false,
              timeoutSeconds: 300,
            },
            target: {
              kind: "document" as const,
              key: doc.key,
              fence: { incarnationId, openId: String(openSequence), keyEpoch: keyEpoch ?? 0 },
            },
          };
          const admitted = await client.response("actions.admit", { body });
          receipt = await admitted.json();
          record("admit", receipt);
          while (receipt.state === "running") {
            const rows = await client.response("actions.read", { query: { id, wait: "10000" } });
            receipt = (await rows.json())[0];
          }
        } else {
          const response = await host.fetch("/runs", {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json" },
            body: JSON.stringify({
              language: "cs",
              sessionId: revit.launchId,
              documentKey: doc.key,
              runId: id,
              mode: "commit",
              source,
              timeoutMs: 120000,
            }),
          });
          receipt = await response.json();
        }
        const elapsedMs = Date.now() - start;
        const beats = () => (existsSync(marker) ? readFileSync(marker, "utf8") : "");
        const atSettlement = beats();
        record("settled", { route, elapsedMs, atSettlement, receipt });
        const after = await script<string>(read);
        record("readback", {
          route,
          id,
          after,
          beats: beats(),
          continuedAfterReceipt: beats() !== atSettlement,
        });
        expect.soft(route === "action" ? receipt.state : receipt.status).toBe("succeeded");
        expect.soft(atSettlement).toContain("finished");
        expect.soft(elapsedMs).toBeGreaterThanOrEqual(75000);
        expect.soft(after).toBe(id);
      }
    },
  ),
);

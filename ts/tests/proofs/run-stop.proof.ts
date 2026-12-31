import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveStateRoot } from "@positive-energy/sdk-client/session-discovery";
import { expect, test } from "vite-plus/test";
import { ADDIN, configurationFor } from "./src/prepare.ts";
import { withRevit } from "./src/with-revit.ts";

test(
  "Stop rolls back a live edit, the same opening runs again and a second Revit stays responsive",
  withRevit(
    {
      year: 2026,
      model: "snowdon-26",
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
      const read = "Result(doc.ProjectInformation.Name);";
      const original = await script<string>(read);
      const target = { language: "cs", sessionId: revit.launchId, documentKey: doc.key };
      record("before", { original, pid: revit.pid, opening: doc.fence.openIncarnationId });
      const loop = async (during?: () => Promise<void>) => {
        const runId = randomUUID();
        const marker = join(folder, runId);
        const pending = request("/runs", {
          ...target,
          runId,
          mode: "commit",
          input: { marker, runId },
          source: `using Autodesk.Revit.DB;
using (var tx = new Transaction(doc, "Edit before Stop")) {
  tx.Start();
  doc.ProjectInformation.Name = Arg<string>("runId");
  tx.Commit();
}
System.IO.File.WriteAllText(Arg<string>("marker"), doc.ProjectInformation.Name);
var end = System.DateTime.UtcNow.AddSeconds(45);
while (System.DateTime.UtcNow < end) {
  ThrowIfCancelled();
  System.Threading.Thread.Sleep(20);
}
throw new System.Exception("Stop did not arrive");`,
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
        expect(await pending).toMatchObject({ status: "cancelled" });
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
      await loop();
      const { receipt, refusal } = await revit.client.matchSession(
        {
          projectPath: ADDIN,
          revitMajorYear: 2026,
          configuration: configurationFor(2026),
          background: true,
          fresh: true,
          holderPid: process.pid,
        },
        signal,
      );
      if (!receipt) throw Error(refusal?.message ?? "No second session");
      const { launchId, process: peer } = receipt.session;
      try {
        record("second", { launchId, pid: peer.pid });
        expect(peer.pid).not.toBe(revit.pid);
        await loop(async () => {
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
  ),
);

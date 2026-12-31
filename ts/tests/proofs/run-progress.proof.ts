import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, test } from "vite-plus/test";
import { runRuntime, sampleFor } from "./src/run-runtime.ts";
import { withRevit } from "./src/with-revit.ts";

function progress(year: number) {
  return withRevit(
    { year, model: sampleFor(year) },
    async ({ host, script, revit, doc, evidence, folder, signal }) => {
      const record = (event: string, value: unknown) => {
        const row = JSON.stringify({ at: Date.now(), event, value });
        appendFileSync(join(evidence, "progress.jsonl"), row + "\n");
        console.log(row);
      };
      const request = async (path: string, body?: object) => {
        const response = await host.fetch(path, {
          headers: { accept: "application/json", "content-type": "application/json" },
          ...(body && { method: "POST", body: JSON.stringify(body) }),
        });
        const value = await response.json();
        expect(response.status, JSON.stringify(value)).toBe(200);
        return value;
      };
      await runRuntime(script, year, record);
      const read = "Result(doc.ProjectInformation.Name);";
      const original = await script<string>(read);
      const target = { language: "cs", sessionId: revit.launchId, documentKey: doc.key };
      record("before", { original, pid: revit.pid, opening: doc.fence.openIncarnationId });
      const timing = `double Time(bool report) {
  var timer = System.Diagnostics.Stopwatch.StartNew();
  for (int i = 1; i <= 1000; i++) {
    var count = i.ToString();
    if (report) Notify(count);
    System.GC.KeepAlive(count);
  }
  return timer.Elapsed.TotalMilliseconds;
}
Time(false);
Time(true);
Result(new [] { Time(false), Time(true), Time(false), Time(true), Time(false), Time(true) });`;
      const timed = await request("/runs", { ...target, source: timing });
      record("1000 alternating without and with Notify, ms", timed.result?.result ?? timed);
      expect(timed.status).toBe("succeeded");
      expect(timed.result.result).toHaveLength(6);

      const runId = randomUUID();
      const marker = join(folder, runId);
      const source = `using Autodesk.Revit.DB;
using (var tx = new Transaction(doc, "Edit before Stop")) {
  tx.Start();
  doc.ProjectInformation.Name = Arg<string>("runId");
  tx.Commit();
}
System.IO.File.WriteAllText(Arg<string>("marker"), doc.ProjectInformation.Name);
for (int i = 1; i <= 1000; i++) Notify(i.ToString());
System.Threading.Thread.Sleep(3000);
for (int i = 1001; i <= 1450; i++) {
  Notify(i.ToString());
  System.Threading.Thread.Sleep(100);
}
throw new System.Exception("Stop did not arrive");`;
      const path = "/runs/" + runId;
      const pending = request("/runs", {
        ...target,
        runId,
        mode: "commit",
        input: { marker, runId },
        source,
      });
      try {
        await Promise.race([
          expect.poll(() => existsSync(marker), { timeout: 35000 }).toBe(true),
          pending.then((r) => {
            throw Error(JSON.stringify(r));
          }),
        ]);
        const inside = readFileSync(marker, "utf8");
        record("inside", inside);
        expect(inside).toBe(runId);
        let last = 0;
        const start = Date.now();
        for (const seconds of [1, 6, 12, 17, 21]) {
          await delay(Math.max(0, start + seconds * 1000 - Date.now()), undefined, { signal });
          const runs = await request("/runs");
          const row = runs.find((r: { runId: string }) => r.runId === runId);
          const detail = await request(path);
          record("outside", { row, detail });
          expect(row.status).toBe("running");
          expect(detail.phase).toBe("executing");
          expect(detail.elapsedMs).toBeGreaterThanOrEqual(seconds * 1000 - 20);
          expect(row.progress.at).toBeGreaterThanOrEqual(row.startedAt);
          expect(detail.progress.at).toBeGreaterThanOrEqual(row.progress.at);
          expect(Number(row.progress.text)).toBeGreaterThan(last);
          last = Number(detail.progress.text);
          expect(last).toBeGreaterThanOrEqual(Number(row.progress.text));
          if (seconds === 1) expect(last).toBe(1000);
        }
      } finally {
        if ((await request(path)).status === "running") await request(path + "/cancel", {});
      }
      const stopped = await pending;
      record("stop", stopped);
      expect(stopped).toMatchObject({
        status: "cancelled",
        effect: "unchanged",
        result: { result: { envelope: { rolledBack: true, postRollbackRestored: true } } },
      });
      const after = await script<string>(read);
      record("independent read", after);
      expect(after).toBe(original);
      expect((await request(path)).progress).toBeUndefined();
      const current = (await revit.client.listDocs()).documents.find((d) => d.key.id === doc.key);
      expect(current?.fence.openIncarnationId).toBe(doc.fence.openIncarnationId);
    },
  );
}

for (const year of [2024, 2025, 2026])
  test(
    `${year}-single Notify reports live counts through a busy Revit write that Stop rolls back`,
    progress(year),
  );

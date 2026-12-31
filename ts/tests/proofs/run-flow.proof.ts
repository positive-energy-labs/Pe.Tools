import { RevitAgentRpcError } from "@positive-energy/sdk-client/client";
import { randomUUID } from "node:crypto";
import { appendFileSync, copyFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { withRevit } from "./src/with-revit.ts";

const sample = "C:/Program Files/Autodesk/Revit 2026/Samples/サンプル設備.rvt";
const inert = "Connector port = null; Result(port?.Flow == null);";
const inspect = `
var sample = doc.Application.OpenDocumentFile(Arg<string>("path"));
var duct = new FilteredElementCollector(sample).OfClass(typeof(Duct)).Cast<Duct>()
    .First(d => d.get_Parameter(BuiltInParameter.RBS_DUCT_FLOW_PARAM) is { HasValue: true } p && p.AsDouble() > 0);
var ports = Pe.Revit.Ducts.DuctPorts.Read(sample, new long[] { duct.Id.Value });
var cfm = UnitUtils.ConvertFromInternalUnits(duct.get_Parameter(BuiltInParameter.RBS_DUCT_FLOW_PARAM).AsDouble(), UnitTypeId.CubicFeetPerMinute);
Result(new { title = sample.Title, network = ports.NetworkBasedCalculations, id = duct.Id.Value, cfm,
    states = ports.Elements.Single().Ports.Select(p => p.RevitFlow.State.ToString()).ToArray() });`;

test(
  "2026 direct and captured scripts check every open model before reading connector flow",
  withRevit(
    { year: 2026, model: "snowdon-26" },
    async ({ host, revit, doc, script, folder, evidence, signal }) => {
      const record = (event: string, value: unknown) => {
        const row = JSON.stringify({ event, value });
        appendFileSync(join(evidence, "flow.jsonl"), row + "\n");
        console.log(row);
      };
      expect(existsSync(sample), sample).toBe(true);
      const path = join(folder, "Equipment.rvt");
      copyFileSync(sample, path);
      const run = async (source: string) => {
        const response = await host.fetch("/runs", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            language: "cs",
            sessionId: revit.launchId,
            documentKey: doc.key,
            source,
          }),
        });
        const result = (await response.json()) as {
          verdict: string;
          error?: string;
          rawRevit?: string[];
        };
        record("run", result);
        expect(response.status).toBe(200);
        expect(result.rawRevit).toContain("revit-api:Connector.Flow");
        return result;
      };
      await script(`var settings = DuctSettings.GetDuctSettings(doc);
if (settings.NetworkBasedCalculations) Transact("Use conventional calculations on the copy", () => { settings.NetworkBasedCalculations = false; });`);
      expect(
        await script("Result(DuctSettings.GetDuctSettings(doc).NetworkBasedCalculations);"),
      ).toBe(false);
      expect((await run(inert)).verdict).toBe("ok");
      const opens = await run(`void Inspect(string path) {
      var model = doc.Application.OpenDocumentFile(path);
      WriteLine(DuctSettings.GetDuctSettings(model).NetworkBasedCalculations.ToString());
    }
    ${inert}`);
      expect(opens.verdict).toBe("refused");
      expect(opens.error).toContain("separate step");
      const enables = await run(
        `void Enable(DuctSettings settings) { settings.NetworkBasedCalculations = true; } ${inert}`,
      );
      expect(enables.error).toContain("enables network-based");
      const facts = await script<{
        title: string;
        network: boolean;
        cfm: number;
        id: number;
        states: string[];
      }>(inspect, { input: { path } });
      record("safe", facts);
      expect(facts.network).toBe(true);
      expect(facts.states.length).toBeGreaterThan(0);
      expect(new Set(facts.states)).toEqual(new Set(["Absent"]));
      expect(facts.cfm).toBeGreaterThan(0);
      const marker = join(folder, "started");
      const guarded = `System.IO.File.WriteAllText(@"${marker}", "started"); ${inert}`;
      const refused = await run(guarded);
      expect(refused.verdict).toBe("refused");
      for (const word of [facts.title, "DuctPorts.Read", "RBS_DUCT_FLOW_PARAM", "CFM"])
        expect(refused.error).toContain(word);
      expect(existsSync(marker)).toBe(false);
      const files = Object.entries({
        "pod.json": JSON.stringify({
          schemaVersion: 2,
          id: "flow-check",
          name: "Flow",
          version: "1.0.0",
          entrypoints: [{ sourcePath: "Main.cs" }],
        }),
        "Main.cs": guarded,
      }).map(([path, source]) => ({ path, bytesBase64: Buffer.from(source).toString("base64") }));
      const current = (await revit.client.listDocs(signal)).documents.find(
        (d) => d.fence.openIncarnationId === doc.fence.openIncarnationId,
      )!;
      const pod = await revit.client
        .invokeOp(
          {
            requestId: randomUUID(),
            opName: "pe.run",
            expectedFence: current.fence,
            input: {
              mode: "read",
              workspace: {
                sourcePath: "Main.cs",
                podDirectory: folder,
                sourceBundle: { files },
                useWarmCache: false,
              },
            },
          },
          signal,
        )
        .catch((error: unknown) => {
          if (error instanceof RevitAgentRpcError && error.opEnvelope) return error.opEnvelope;
          throw error;
        });
      record("pod", pod);
      expect(pod.verdict).toBe("rejected");
      expect(pod.error?.message).toContain(facts.title);
      expect(existsSync(marker)).toBe(false);
      const alive = await script<{ pid: number; cfs: number }>(
        `
var sample = doc.Application.Documents.Cast<Document>().Single(d => d.PathName == Arg<string>("path"));
var value = sample.GetElement(new ElementId(${facts.id}L)).get_Parameter(BuiltInParameter.RBS_DUCT_FLOW_PARAM).AsDouble();
Result(new { pid = System.Diagnostics.Process.GetCurrentProcess().Id, cfs = value });`,
        { input: { path } },
      );
      record("alive", alive);
      expect(alive.pid).toBe(revit.pid);
      expect(alive.cfs * 60).toBeCloseTo(facts.cfm, 6);
    },
  ),
);

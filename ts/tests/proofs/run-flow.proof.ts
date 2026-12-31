import { RevitAgentRpcError } from "@positive-energy/sdk-client/client";
import { randomUUID } from "node:crypto";
import { appendFileSync, copyFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { withRevit } from "./src/with-revit.ts";

const samples = "C:/Program Files/Autodesk/Revit 2026/Samples/";
const sample = samples + "サンプル設備.rvt";
const inert = "Connector port = null; Result(port?.Flow == null);";
const inspect = `
var sample = doc.Application.OpenDocumentFile(Arg<string>("path"));
using var log = new System.IO.StreamWriter(Arg<string>("log")) { AutoFlush = true };
double? Read(Element element, BuiltInParameter param) {
    log.WriteLine($"{element.Id.Value} {param}");
    return element.get_Parameter(param) is { HasValue: true } p ? p.AsDouble() : null;
}
var duct = new FilteredElementCollector(sample).OfClass(typeof(Duct)).Cast<Duct>()
    .First(d => Read(d, BuiltInParameter.RBS_DUCT_FLOW_PARAM) > 0);
var pipes = new FilteredElementCollector(sample).OfClass(typeof(Autodesk.Revit.DB.Plumbing.Pipe))
    .Select(p => new { id = p.Id.Value, flow = Read(p, BuiltInParameter.RBS_PIPE_FLOW_PARAM) }).ToArray();
var pipe = pipes.OrderByDescending(p => p.flow).First();
double Gpm(double flow) => UnitUtils.ConvertFromInternalUnits(flow, UnitTypeId.UsGallonsPerMinute);
double? gpm = pipe.flow.HasValue ? Gpm(pipe.flow.Value) : null;
var ports = Pe.Revit.Ducts.DuctPorts.Read(sample, new long[] { duct.Id.Value });
var cfm = UnitUtils.ConvertFromInternalUnits(duct.get_Parameter(BuiltInParameter.RBS_DUCT_FLOW_PARAM).AsDouble(), UnitTypeId.CubicFeetPerMinute);
Result(new { title = sample.Title, network = ports.NetworkBasedCalculations, id = duct.Id.Value, cfm,
    hydronic = PipeSettings.IsAnalysisForClosedLoopHydronicPipingNetworksEnabled(sample), pipeId = pipe.id, gpm, oneCfsGpm = Gpm(1),
    pipeCount = pipes.Length, withFlow = pipes.Count(p => p.flow.HasValue),
    states = ports.Elements.Single().Ports.Select(p => p.RevitFlow.State.ToString()).ToArray() });`;

test(
  "2026 direct and captured scripts check every open model before reading connector flow",
  withRevit(
    { year: 2026, model: samples + "Snowdon Towers Sample Architectural.rvt" },
    async (proof) => {
      const { host, revit, doc, folder, evidence, signal } = proof;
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
      const settings = `Result(new [] { DuctSettings.IsNetworkBasedCalculationsEnabled(doc),
        PipeSettings.IsAnalysisForClosedLoopHydronicPipingNetworksEnabled(doc) });`;
      record("architecture", await proof.script(settings));
      await proof.script(`Transact("Disable network calculations on the copy", () => {
        var duct = DuctSettings.GetDuctSettings(doc);
        var pipe = PipeSettings.GetPipeSettings(doc);
        if (duct.NetworkBasedCalculations) duct.NetworkBasedCalculations = false;
        if (pipe.AnalysisForClosedLoopHydronicPipingNetworks) pipe.AnalysisForClosedLoopHydronicPipingNetworks = false;
      });`);
      expect(await proof.script(settings)).toEqual([false, false]);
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
      const facts = await proof.script<{
        title: string;
        network: boolean;
        cfm: number;
        id: number;
        hydronic: boolean;
        gpm?: number | null;
        pipeCount: number;
        withFlow: number;
        oneCfsGpm: number;
        pipeId: number;
        states: string[];
      }>(inspect, { input: { path, log: join(evidence, "parameters.log") } });
      record("safe", facts);
      expect(facts.network).toBe(true);
      expect(facts.hydronic).toBe(true);
      expect(facts.pipeCount).toBeGreaterThan(0);
      expect(facts.gpm != null).toBe(facts.withFlow > 0);

      expect(facts.states.length).toBeGreaterThan(0);
      expect(new Set(facts.states)).toEqual(new Set(["Absent"]));
      expect(facts.cfm).toBeGreaterThan(0);
      const marker = join(folder, "started");
      const guarded = `System.IO.File.WriteAllText(@"${marker}", "started"); ${inert}`;
      const refused = await run(guarded);
      expect(refused.verdict).toBe("refused");
      for (const word of [
        facts.title,
        "DuctPorts.Read",
        "RBS_DUCT_FLOW_PARAM",
        "CFM",
        "closed-loop hydronic",
        "RBS_PIPE_FLOW_PARAM",
        "US GPM",
        "not calculated",
      ])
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
      const alive = await proof.script<{ pid: number; cfs: number; pipeCfs?: number | null }>(
        `
var sample = doc.Application.Documents.Cast<Document>().Single(d => d.Title == Arg<string>("title"));
var value = sample.GetElement(new ElementId(${facts.id}L)).get_Parameter(BuiltInParameter.RBS_DUCT_FLOW_PARAM).AsDouble();
var pipe = sample.GetElement(new ElementId(${facts.pipeId}L)).get_Parameter(BuiltInParameter.RBS_PIPE_FLOW_PARAM);
Result(new { pid = System.Diagnostics.Process.GetCurrentProcess().Id, cfs = value, pipeCfs = pipe?.HasValue == true ? (double?)pipe.AsDouble() : null });`,
        { input: { title: facts.title } },
      );
      record("alive", alive);
      expect(alive.pid).toBe(revit.pid);
      const plumbingPath = join(folder, "Plumbing.rvt");
      copyFileSync(samples + "Snowdon Towers Sample Plumbing.rvt", plumbingPath);
      const plumbing = await proof.script<{
        network: boolean;
        hydronic: boolean;
        count: number;
        populated: number;
        positive: number;
        gpm?: number;
        cfs?: number;
        pid: number;
      }>(
        `
var plumbing = doc.Application.OpenDocumentFile(Arg<string>("path"));
using var log = new System.IO.StreamWriter(Arg<string>("log")) { AutoFlush = true };
var flows = new FilteredElementCollector(plumbing).OfClass(typeof(Autodesk.Revit.DB.Plumbing.Pipe))
    .Select(p => {
        log.WriteLine(p.Id.Value);
        var value = p.get_Parameter(BuiltInParameter.RBS_PIPE_FLOW_PARAM);
        return new { id = p.Id.Value, cfs = value?.HasValue == true ? (double?)value.AsDouble() : null };
    }).ToArray();
var max = flows.OrderByDescending(f => f.cfs).FirstOrDefault();
Result(new { network = DuctSettings.IsNetworkBasedCalculationsEnabled(plumbing),
    hydronic = PipeSettings.IsAnalysisForClosedLoopHydronicPipingNetworksEnabled(plumbing),
    count = flows.Length, populated = flows.Count(f => f.cfs.HasValue), positive = flows.Count(f => f.cfs > 0),
    id = max?.id, cfs = max?.cfs, gpm = max?.cfs is double flow ? (double?)UnitUtils.ConvertFromInternalUnits(flow, UnitTypeId.UsGallonsPerMinute) : null,
    pid = System.Diagnostics.Process.GetCurrentProcess().Id });`,
        { input: { path: plumbingPath, log: join(evidence, "plumbing.log") } },
      );
      record("plumbing", plumbing);
      expect(plumbing.pid).toBe(revit.pid);
      expect(plumbing.count).toBeGreaterThan(0);
      const checkGpm = (cfs: number, gpm: number) => {
        const expected = (cfs * 1728 * 60) / 231;
        if (expected === 0) expect(gpm).toBe(0);
        else expect(Math.abs(gpm / expected - 1)).toBeLessThan(1e-6);
      };
      checkGpm(1, facts.oneCfsGpm);
      if (plumbing.cfs != null) checkGpm(plumbing.cfs, plumbing.gpm!);
      expect(alive.cfs * 60).toBeCloseTo(facts.cfm, 6);
      if (facts.gpm == null) expect(alive.pipeCfs == null).toBe(true);
      else checkGpm(alive.pipeCfs!, facts.gpm);
    },
  ),
);

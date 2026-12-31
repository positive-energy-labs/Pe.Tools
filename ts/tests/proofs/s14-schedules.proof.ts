import { bindWork, workQuery, type scheduleGridSnapshotSchema } from "@pe/host-contracts/agent";
import { productPathNames } from "@pe/host-contracts/contracts";
import { REVIT_LAUNCH_VARIABLE } from "@pe/host/src/desktop-config.ts";
import {
  resolveStateRoot,
  STATE_ROOT_ENV_VAR,
} from "@positive-energy/sdk-client/session-discovery";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, test } from "vite-plus/test";
import { webClient } from "../../scripts/web-paths.ts";
import {
  buildS14PasteTsv,
  driveColumnUnits,
  driveS14Schedules,
} from "./src/s14-schedules-drive.ts";
import { withRevit } from "./src/with-revit.ts";

type Snapshot = ReturnType<typeof scheduleGridSnapshotSchema.parse>;

const want = { year: 2026, model: "snowdon-26", host: { web: true } } as const;

const SEED_S14 = `
var instances = new FilteredElementCollector(doc)
  .OfCategory(BuiltInCategory.OST_MechanicalEquipment)
  .WhereElementIsNotElementType()
  .OfType<FamilyInstance>()
  .OrderBy(fi => fi.Id.Value)
  .Take(8)
  .ToList();
if (instances.Count < 8)
  throw new InvalidOperationException($"Need >= 8 mechanical equipment instances, found {instances.Count}.");

var defs = new (string Name, ForgeTypeId Spec, Guid Guid)[] {
  ("S14_Flow_A", SpecTypeId.AirFlow, new Guid("6a4f0a11-7e5c-4c30-a111-000000000001")),
  ("S14_Flow_B", SpecTypeId.AirFlow, new Guid("6a4f0a11-7e5c-4c30-a111-000000000002")),
  ("S14_Len_A", SpecTypeId.Length, new Guid("6a4f0a11-7e5c-4c30-a111-000000000003")),
  ("S14_Len_B", SpecTypeId.Length, new Guid("6a4f0a11-7e5c-4c30-a111-000000000004")),
  ("S14_Press_A", SpecTypeId.HvacPressure, new Guid("6a4f0a11-7e5c-4c30-a111-000000000005")),
  ("S14_Press_B", SpecTypeId.HvacPressure, new Guid("6a4f0a11-7e5c-4c30-a111-000000000006")),
};

var overrides = Arg<bool>("overrides", false);
if (overrides) defs = defs.Append(("S14_Qty", SpecTypeId.Int.Integer, Guid.NewGuid())).ToArray();
var bound = new List<(string Name, Guid Guid, ElementId Id)>();
using (var tx1 = new Transaction(doc, "S14 bind shared parameters")) {
  tx1.Start();
  foreach (var d in defs) {
    var spe = SharedParameterBinder.EnsureProjectBinding(
      doc,
      new SharedDefinitionSpec(d.Name, d.Spec, "S14Proof", "", d.Guid),
      new[] { BuiltInCategory.OST_MechanicalEquipment },
      true
    );
    bound.Add((d.Name, d.Guid, spe.Id));
  }
  tx1.Commit();
}

ViewSchedule schedule;
using (var tx2 = new Transaction(doc, "S14 seed schedule and values")) {
  tx2.Start();
  for (int i = 0; i < 7; i++) {
    var fi = instances[i];
    fi.get_Parameter(BuiltInParameter.ALL_MODEL_MARK)?.Set($"S14-{i + 1:D2}");
    fi.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS)?.Set($"orig-c-{i + 1}");
    foreach (var b in bound) {
      var p = fi.get_Parameter(b.Guid);
      if (p is null || p.IsReadOnly)
        throw new InvalidOperationException($"Parameter {b.Name} missing or read-only on {fi.UniqueId}.");
      if (b.Name == "S14_Qty") p.Set(7);
      else if (overrides && b.Name == "S14_Flow_A")
        p.Set(UnitUtils.ConvertToInternalUnits(i == 2 ? 300 : i == 5 ? 99.6 : 60, UnitTypeId.CubicFeetPerMinute));
      else p.Set(overrides ? i == 0 ? 1.0 : 2.0 : 0.05);
    }
  }
  instances[7].get_Parameter(BuiltInParameter.ALL_MODEL_MARK)?.Set("S14-HIDDEN-8");
  instances[7].get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS)?.Set("orig-hidden-8");

  schedule = ViewSchedule.CreateSchedule(doc, new ElementId(BuiltInCategory.OST_MechanicalEquipment));
  schedule.Name = "S14 Fast Schedule";
  var def = schedule.Definition;
  def.IsItemized = true;
  var avail = def.GetSchedulableFields();
  ScheduleField AddByPid(ElementId pid) {
    var sf = avail.FirstOrDefault(f => f.ParameterId == pid)
      ?? throw new InvalidOperationException($"Schedulable field missing for {pid.Value}.");
    return def.AddField(sf);
  }
  var markField = AddByPid(new ElementId(BuiltInParameter.ALL_MODEL_MARK));
  AddByPid(new ElementId(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS));
  if (overrides) {
    var units = doc.GetUnits();
    units.SetFormatOptions(SpecTypeId.AirFlow, new FormatOptions(UnitTypeId.LitersPerSecond));
    units.SetFormatOptions(SpecTypeId.Length, new FormatOptions(UnitTypeId.FeetFractionalInches));
    doc.SetUnits(units);
  }
  foreach (var b in bound) {
    var field = AddByPid(b.Id);
    if (!overrides) continue;
    if (b.Name == "S14_Flow_A") field.SetFormatOptions(new FormatOptions(UnitTypeId.CubicFeetPerMinute) { Accuracy = 1 });
    if (b.Name == "S14_Flow_B") {
      var format = new FormatOptions(UnitTypeId.CubicFeetPerMinute);
      format.SetSymbolTypeId(FormatOptions.GetValidSymbols(UnitTypeId.CubicFeetPerMinute).First(id => !id.Empty()));
      field.SetFormatOptions(format);
    }
    if (b.Name == "S14_Len_A") field.SetFormatOptions(new FormatOptions(UnitTypeId.Inches));
  }
  var countSf = avail.FirstOrDefault(f => f.FieldType == ScheduleFieldType.Count)
    ?? throw new InvalidOperationException("Count field unavailable.");
  def.AddField(countSf);

  def.AddFilter(new ScheduleFilter(markField.FieldId, ScheduleFilterType.BeginsWith, "S14-0"));
  def.AddSortGroupField(new ScheduleSortGroupField(markField.FieldId, ScheduleSortOrder.Ascending));
  tx2.Commit();
}

Result(new {
  scheduleId = schedule.Id.Value,
  externalUid = instances[7].UniqueId,
  paramsList = bound.Select(b => new { name = b.Name, guid = b.Guid.ToString(), parameterId = b.Id.Value }).ToArray(),
  rows = instances.Take(7).Select((fi, i) => new {
    index = i,
    elementId = fi.Id.Value,
    uniqueId = fi.UniqueId,
    mark = fi.get_Parameter(BuiltInParameter.ALL_MODEL_MARK)?.AsString(),
    comments = fi.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS)?.AsString(),
    initialDoubles = bound.Where(b => b.Name != "S14_Qty").Select(b => fi.get_Parameter(b.Guid)?.AsDouble() ?? double.NaN).ToArray(),
  }).ToArray(),
});`;

const READBACK_S14 = `
var rowUids = Arg<string[]>("rowUids");
var paramGuids = Arg<string[]>("paramGuids").Select(g => new Guid(g)).ToArray();
var expectedChecks = Arg<JArray>("checks");
var checkResults = new List<object>();
foreach (JObject chk in expectedChecks) {
  var uid = (string)chk["uniqueId"]!;
  var guid = new Guid((string)chk["guid"]!);
  var expectedText = (string)chk["text"]!;
  var unit = (string)chk["unit"]!;
  var spec = (string)chk["spec"]!;
  var el = doc.GetElement(uid);
  var p = el.get_Parameter(guid);
  var actual = p.AsDouble();
  var plain = double.Parse(expectedText, System.Globalization.CultureInfo.InvariantCulture);
  var expectedInternal = UnitUtils.ConvertToInternalUnits(plain, new ForgeTypeId(unit));
  var diff = Math.Abs(actual - expectedInternal);
  var tol = Math.Max(1e-6, Math.Abs(expectedInternal) * 1e-6);
  checkResults.Add(new {
    uniqueId = uid,
    guid = guid.ToString(),
    expectedText,
    actualDouble = actual,
    expectedDouble = expectedInternal,
    display = p.AsValueString(),
    ok = diff <= tol,
    diff,
    tol,
  });
}
var rows = rowUids.Select(uid => {
  var el = doc.GetElement(uid);
  return new {
    uniqueId = uid,
    mark = el.get_Parameter(BuiltInParameter.ALL_MODEL_MARK)?.AsString(),
    comments = el.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS)?.AsString(),
    doubles = paramGuids.Select(g => el.get_Parameter(g)?.AsDouble() ?? double.NaN).ToArray(),
    displays = paramGuids.Select(g => el.get_Parameter(g)?.AsValueString() ?? "").ToArray(),
  };
}).ToArray();
Result(new { rows, checkResults });`;

const TOUCH_EXTERNAL = `
var uid = Arg<string>("uid");
var el = doc.GetElement(uid);
using var tx = new Transaction(doc, "S14 external change for stale mark");
tx.Start();
el.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS)?.Set("s14-external-touch");
tx.Commit();
Result(true);`;

async function openLoopbackMcp(baseUrl: string, signal: AbortSignal, bearer: string) {
  const endpoint = new URL("/pe/mcp", baseUrl).href;
  const auth = { authorization: `Bearer ${bearer}` };
  const initRes = await fetch(endpoint, {
    method: "POST",
    signal,
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...auth,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "s14-live-proof", version: "1.0.0" },
      },
    }),
  });
  const sessionId = initRes.headers.get("mcp-session-id");
  expect(initRes.status).toBe(200);
  expect(sessionId).toBeTruthy();
  let nextId = 2;
  const callTool = async (name: string, args: Record<string, unknown>) => {
    const res = await fetch(endpoint, {
      method: "POST",
      signal,
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-session-id": sessionId!,
        ...auth,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: nextId++,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    const raw = await res.text();
    expect(res.status, raw).toBe(200);
    const rpc = JSON.parse(raw) as {
      result?: { isError?: boolean; content?: Array<{ type: string; text?: string }> };
      error?: unknown;
    };
    expect(rpc.error, raw).toBeUndefined();
    const text = rpc.result?.content?.find((c) => c.type === "text")?.text ?? "";
    const parsed = JSON.parse(text) as Record<string, unknown>;
    return { isError: Boolean(rpc.result?.isError || parsed.isError), text, parsed };
  };
  return { callTool };
}

const PEA_SESSION_HOST_SOURCE = `import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";
import { Socket } from "node:net";
import { Writable } from "node:stream";
import { pathToFileURL } from "node:url";

const entry = process.env.PE_PROOF_PLUGIN_ENTRY;
const bearer = process.env.PE_PROOF_PEA_BEARER;
const wireLog = process.env.PE_PROOF_WIRE_LOG;
if (!entry || !bearer) throw Error("PE_PROOF_PLUGIN_ENTRY and PE_PROOF_PEA_BEARER are required.");

if (wireLog) {
  const seen = new Set();
  const inspectChunk = (chunk) => {
    try {
      const s =
        typeof chunk === "string" ? chunk : Buffer.isBuffer(chunk) ? chunk.toString("utf8") : "";
      if (!s.includes("ResolveUnitValueCore") && !s.includes("revit.resolve.unit-value")) return;
      for (const line of s.split("\\n")) {
        if (!line.includes("ResolveUnitValueCore") && !line.includes("revit.resolve.unit-value"))
          continue;
        const obj = JSON.parse(line);
        const p = obj?.params ?? obj;
        const rid = p?.requestId ?? obj?.id;
        if (rid && !seen.has(rid)) {
          seen.add(rid);
          const inp = typeof p?.input === "string" ? JSON.parse(p.input) : p?.input;
          const inner = inp?.input ?? inp;
          const items = Array.isArray(inner?.items) ? inner.items : null;
          appendFileSync(
            wireLog,
            JSON.stringify({
              ts: Date.now(),
              requestId: rid,
              opName: inp?.member ?? p?.opName ?? null,
              itemCount: items ? items.length : 1,
              sampleTexts: items ? items.slice(0, 6).map((x) => x?.text) : [inner?.text],
            }) + "\\n",
          );
        }
      }
    } catch {}
  };
  for (const proto of [Writable.prototype, Socket.prototype]) {
    const orig = proto.write;
    proto.write = function (chunk, ...rest) {
      inspectChunk(chunk);
      return orig.call(this, chunk, ...rest);
    };
  }
}

const turn = randomUUID();
const server = createServer();
const listening = [];
const shutdown = [];
let stopping;
const stop = () =>
  (stopping ??= (async () => {
    const closed = new Promise((done) => server.close(() => done()));
    try {
      for (const close of shutdown) await close();
    } finally {
      server.closeAllConnections();
      await closed;
      if (process.connected) process.disconnect?.();
    }
  })());
const unavailable = async () => {
  throw Error("Unavailable in proof host.");
};
const register = (await import(pathToFileURL(entry).href)).default;
await register({
  registerHttpHandler: (handle) =>
    server.on("request", (req, res) => {
      if (!handle(req, res)) res.writeHead(404).end();
    }),
  registerWsUpgrade: (handle) =>
    server.on("upgrade", (req, socket, head) => {
      if (!handle(req, socket, head)) socket.destroy();
    }),
  authenticateRequest: async ({ headers }) => ({
    kind:
      headers.authorization !== undefined ||
      /(?:^|;\\s*)t3_session(?:_[^=;]*)?=/.test(headers.cookie ?? "")
        ? "rejected"
        : "absent",
  }),
  resolveMcpSession: async (token) =>
    token === bearer
      ? {
          thread: "proof-pea",
          turn,
          stopRequested: false,
          ancestors: [],
          initiatingRole: "owner",
        }
      : undefined,
  issueDesktopSession: async () => undefined,
  onRunLifecycle() {},
  hasLiveRun: () => false,
  registerAgent() {},
  registerMcpServer() {},
  providerInstances: { read: unavailable, apply: unavailable },
  threads: { read: async () => [], run: unavailable },
  onListening: (cb) => listening.push(cb),
  onShutdown: (cb) => shutdown.push(cb),
  requestShutdown: () => {
    void stop();
  },
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address();
if (!address || typeof address === "string") throw Error("No TCP port available.");
for (const notify of listening) notify({ host: "127.0.0.1", port: address.port });
for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => void stop());
process.once("disconnect", () => void stop());
`;

async function startPeaPeerHost(
  launchId: string,
  sharedRoot: string,
  wireLog: string,
  signal: AbortSignal,
) {
  const root = mkdtempSync(join(tmpdir(), "pe-s14-pea-host-"));
  const home = join(root, "home");
  const firm = join(sharedRoot, "Software", "Pe.Tools");
  mkdirSync(join(home, productPathNames.homeSettingsDirectoryName), { recursive: true });
  writeFileSync(
    join(home, productPathNames.homeSettingsDirectoryName, "aperture.json"),
    '{ "gateway": false }',
  );
  const hostScript = join(root, "pea-session-host.mjs");
  writeFileSync(hostScript, PEA_SESSION_HOST_SOURCE);
  const bearer = `s14-pea-${randomUUID()}`;
  const hostDir = resolve(import.meta.dirname, "../../apps/host");
  const child = spawn(process.execPath, [hostScript], {
    cwd: hostDir,
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter(
          ([name]) => !/^(PE_(?!REVIT_)|T3CODE_(?!PE_DIR$))/i.test(name),
        ),
      ),
      PE_LANE: "dev",
      PE_DEV_SUPERVISED: "1",
      [productPathNames.productHomeVariable]: home,
      [productPathNames.sharedRootVariable]: firm,
      [STATE_ROOT_ENV_VAR]: resolveStateRoot(),
      [REVIT_LAUNCH_VARIABLE]: launchId,
      PE_TOOLS_WEB_DIST: webClient,
      PE_PROOF_PLUGIN_ENTRY: join(hostDir, "dist", "pe-plugin.mjs"),
      PE_PROOF_PEA_BEARER: bearer,
      PE_PROOF_WIRE_LOG: wireLog,
    },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    windowsHide: true,
  });
  let stderr = "";
  child.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });
  const stop = async () => {
    if (child.connected) child.disconnect();
    if (child.exitCode === null && child.signalCode === null) {
      await Promise.race([
        new Promise<void>((done) => child.once("exit", () => done())),
        new Promise<void>((done) =>
          setTimeout(() => {
            child.kill("SIGKILL");
            done();
          }, 10_000),
        ),
      ]);
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 10 });
  };
  try {
    const claim = await new Promise<{ port: number }>((res, rej) => {
      const onAbort = () => rej(Error("Aborted waiting for peer host"));
      signal.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(
        () => rej(Error(`Peer host timeout: ${stderr.slice(-4000)}`)),
        60_000,
      );
      child.on("message", (msg: unknown) => {
        if (msg && typeof msg === "object" && "port" in msg && typeof msg.port === "number") {
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          res({ port: msg.port });
        }
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        rej(Error(`Peer host exited ${code}: ${stderr.slice(-4000)}`));
      });
    });
    const url = `http://127.0.0.1:${claim.port}`;
    return { url, pid: child.pid!, bearer, stderr: () => stderr, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

const readWireLog = (wireLog: string) =>
  existsSync(wireLog)
    ? readFileSync(wireLog, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map(
          (line) =>
            JSON.parse(line) as {
              ts: number;
              requestId: string;
              opName: string | null;
              itemCount: number;
              sampleTexts: string[];
            },
        )
    : [];

test(
  "S14 live proof on disposable snowdon-26: 40-cell paste (blank/locked/bad) in 1 unit batch, fill down, W23 proposal+save, W25/W22 apply+current, independent readback, external stale",
  withRevit(want, async (proof) => {
    const { host, doc, evidence, signal } = proof;
    const seeded = await proof.script<{
      scheduleId: number;
      externalUid: string;
      paramsList: Array<{ name: string; guid: string; parameterId: number }>;
      rows: Array<{
        index: number;
        elementId: number;
        uniqueId: string;
        mark: string;
        comments: string;
        initialDoubles: number[];
      }>;
    }>(SEED_S14);
    expect(seeded.rows).toHaveLength(7);
    expect(seeded.paramsList).toHaveLength(6);

    const readSched = async (key: string, input: object = {}) => {
      const res = await host.fetch("/schedules/readings", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-pe-document-key": encodeURIComponent(doc.key),
        },
        body: JSON.stringify({ key, input }),
      });
      const body = await res.text();
      expect(res.status, `${key}: ${body.slice(0, 1000)}`).toBe(200);
      return JSON.parse(body);
    };

    const snap = (await readSched("schedule.grid.snapshot", { scheduleId: seeded.scheduleId }))
      .snapshot as Snapshot;
    const dataRows = snap.rows.filter((r) => r.kind === "Data");
    expect(dataRows).toHaveLength(7);
    expect(snap.columns.length).toBeGreaterThanOrEqual(9);

    const colUnits = [2, 3, 4, 5, 6, 7].map((colIdx) => {
      const colNum = snap.columns[colIdx]!.columnNumber;
      const binding = dataRows[0]!.bindings.find((b) => b.columnNumber === colNum)!;
      expect(binding.isEditable, `col ${colIdx} editable`).toBe(true);
      const du = binding.displayUnit ?? binding.targets[0]?.displayUnit;
      expect(du?.typeId, `col ${colIdx} displayUnit`).toBeTruthy();
      return {
        colIdx,
        specTypeId: du!.specTypeId,
        typeId: du!.typeId!,
        symbol: du!.symbol ?? "",
      };
    });
    const countColNum = snap.columns[8]!.columnNumber;
    const countBinding = dataRows[0]!.bindings.find((b) => b.columnNumber === countColNum)!;
    expect(countBinding.isEditable).toBe(false);

    const commentsColNum = snap.columns[1]!.columnNumber;
    const row2CommentsTarget = dataRows[1]!.bindings.find((b) => b.columnNumber === commentsColNum)!
      .targets[0]!;

    const wireLog = join(evidence, "unit-resolve-wire.jsonl");
    const peer = await startPeaPeerHost(proof.revit.launchId, proof.shared, wireLog, signal);

    const { tsv, expectedPasted } = buildS14PasteTsv(seeded.rows, seeded.paramsList, colUnits);

    let observations: Record<string, unknown> = {};
    try {
      const mcp = await openLoopbackMcp(peer.url, signal, peer.bearer);
      for (const deadline = Date.now() + 60_000; ; ) {
        const topo = await mcp.callTool("run", {
          source: `import {host} from "@pe/sdk"; export default () => host("operation.call", { body: { key: "host.topology", request: {} } });`,
        });
        const sessions =
          (
            topo.parsed.result as
              | { sessions?: Array<{ openDocuments?: Array<{ key?: string }> }> }
              | undefined
          )?.sessions ?? [];
        if (sessions.flatMap((s) => s.openDocuments ?? []).some((d) => d.key === doc.key)) break;
        if (Date.now() > deadline)
          throw Error(`Peer host did not list ${doc.key}: ${topo.text.slice(0, 1000)}`);
        await delay(150, undefined, { signal });
      }

      const workKey = bindWork("parameter-values", doc.key);
      const readParamWork = async () => {
        const workRes = await mcp.callTool("run", {
          source: `import {host} from "@pe/sdk"; export default async input => { const {schema, history, ...w} = await host("work.get", input); return w; }`,
          input: { params: { route: "parameter-values" }, query: workQuery(workKey) },
        });
        expect(workRes.isError, workRes.text).toBe(false);
        const raw = workRes.parsed.spilled
          ? JSON.parse(readFileSync(String(workRes.parsed.path), "utf8"))
          : workRes.parsed;
        return raw.result as {
          handle: { revision: number };
          doc: {
            targets: Record<
              string,
              {
                edit?: { by: string; value?: unknown };
                suggestion?: { by: string; value?: unknown };
              }
            >;
          };
        };
      };

      const view = await proof.page(
        `${peer.url}/schedules?target=${encodeURIComponent(doc.key)}&schedule=${seeded.scheduleId}`,
      );
      observations = await driveS14Schedules(view, {
        tsv,
        expectedPasted,
        countStagedEdits: async () =>
          Object.values((await readParamWork()).doc.targets).filter((t) => t.edit).length,
        readWireEntries: () => readWireLog(wireLog),
        stagePeaProposalOnRow2: async () => {
          const revBeforeW23 = (await readParamWork()).handle.revision;
          const peaStage = await mcp.callTool("run", {
            mode: "commit",
            source: `import {host} from "@pe/sdk"; export default input => host("cells.edit", input);`,
            input: {
              body: {
                seen: [{ key: workKey, revision: revBeforeW23 }],
                edits: [
                  {
                    target: {
                      at: "parameter",
                      canonical: {
                        ownerKind: "element",
                        stableTargetId: row2CommentsTarget.uniqueId,
                        parameterId: row2CommentsTarget.parameterId,
                        scope: "instance",
                      },
                    },
                    text: "PEA-PROP-ROW2",
                  },
                ],
                meta: {
                  surface: { kind: "route", id: "schedules" },
                  gestureId: crypto.randomUUID(),
                },
              },
            },
          });
          expect(peaStage.isError, peaStage.text).toBe(false);
          return revBeforeW23;
        },
        triggerExternalChange: async () => {
          await proof.script(TOUCH_EXTERNAL, { input: { uid: seeded.externalUid } });
        },
        evidenceDir: evidence,
        signal,
      });
    } finally {
      writeFileSync(join(evidence, "peer-host.stderr.log"), peer.stderr());
      await peer.stop();
    }

    const readback = await proof.script<{
      rows: Array<{
        uniqueId: string;
        mark: string;
        comments: string;
        doubles: number[];
        displays: string[];
      }>;
      checkResults: Array<{
        uniqueId: string;
        guid: string;
        expectedText: string;
        actualDouble: number;
        expectedDouble: number;
        display: string;
        ok: boolean;
        diff: number;
      }>;
    }>(READBACK_S14, {
      input: {
        rowUids: seeded.rows.map((r) => r.uniqueId),
        paramGuids: seeded.paramsList.map((p) => p.guid),
        checks: [...expectedPasted.values()],
      },
    });

    expect(readback.rows[0]!.comments).toBe("HUMAN-LIVE-W23");
    expect(readback.rows[1]!.comments).toBe("orig-c-2");
    expect(Math.abs(readback.rows[0]!.doubles[1]! - 0.05)).toBeLessThan(1e-6);
    expect(Math.abs(readback.rows[0]!.doubles[2]! - 0.05)).toBeLessThan(1e-6);
    const badChecks = readback.checkResults.filter((c) => !c.ok);
    expect(badChecks, JSON.stringify(badChecks)).toHaveLength(0);
    expect(readback.checkResults).toHaveLength(37);

    const report = {
      evidence,
      observations,
      readbackSummary: {
        verifiedMeasuredCells: readback.checkResults.length,
        allMatched: badChecks.length === 0,
        row0Comments: readback.rows[0]!.comments,
        row1Comments: readback.rows[1]!.comments,
        blankCellDouble: readback.rows[0]!.doubles[1],
        badCellDouble: readback.rows[0]!.doubles[2],
      },
      readback,
    };
    writeFileSync(join(evidence, "s14-live-proof.json"), JSON.stringify(report, null, 2));
    console.log("S14 LIVE PROOF:", JSON.stringify(report.readbackSummary));
    console.log("S14 LIVE OBSERVATIONS:", JSON.stringify(observations));
  }),
);

const READ_UNITS = `
var rows = Arg<string[]>("uids").Select(uid => doc.GetElement(uid)).ToArray();
double Flow(Element row) => UnitUtils.ConvertFromInternalUnits(row.LookupParameter("S14_Flow_A").AsDouble(), UnitTypeId.CubicFeetPerMinute);
Result(new {
  internalFlows = rows.Select(row => row.LookupParameter("S14_Flow_A").AsDouble()).ToArray(),
  cfm = rows.Select(Flow).ToArray(),
  feet = rows[0].LookupParameter("S14_Len_A").AsDouble(),
  bareCfm = Flow(rows[0]),
  explicitCfm = Flow(rows[1]),
  converted = UnitUtils.Convert(300, UnitTypeId.LitersPerSecond, UnitTypeId.CubicFeetPerMinute)
});`;

test(
  "W34 W40 schedule column overrides determine bare units and untouched fill and copy",
  withRevit(want, async (proof) => {
    const seed = await proof.script<{ scheduleId: number; rows: { uniqueId: string }[] }>(
      SEED_S14,
      { input: { overrides: true } },
    );
    const view = await proof.page(
      `/schedules?target=${encodeURIComponent(proof.doc.key)}&schedule=${seed.scheduleId}`,
    );
    const response = await proof.host.fetch("/schedules/readings", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-pe-document-key": encodeURIComponent(proof.doc.key),
      },
      body: JSON.stringify({
        key: "schedule.grid.snapshot",
        input: { scheduleId: seed.scheduleId },
      }),
    });
    const snapshot = ((await response.json()) as { snapshot: Snapshot }).snapshot;
    const row = snapshot.rows.filter((r) => r.kind === "Data")[2]!;
    const page = await driveColumnUnits(view);
    const values = await proof.script<{
      internalFlows: number[];
      cfm: number[];
      feet: number;
      bareCfm: number;
      explicitCfm: number;
      converted: number;
    }>(READ_UNITS, { input: { uids: seed.rows.map((r) => r.uniqueId) } });
    writeFileSync(
      join(proof.evidence, "column-units.json"),
      JSON.stringify({ page, values, row }, null, 2),
    );
    console.log("Column readback", values);
    expect(values.internalFlows[3]).toBeCloseTo(values.internalFlows[2]!, 10);
    expect(values.internalFlows[4]).toBeCloseTo(values.internalFlows[2]!, 10);
    expect(values.cfm[2]).toBeCloseTo(300, 8);
    expect(values.cfm[5]).toBeCloseTo(99.6, 8);
    expect(values.cfm[6]).toBeCloseTo(100, 8);
    expect(page.copied).toBe("300");
    expect(page.preview).toContain("S14_Flow_A: 60 → 300");
    for (const index of [1, 2, 3, 4, 5, 8]) {
      const cell = row.bindings.find(
        (b) => b.columnNumber === snapshot.columns[index]!.columnNumber,
      )!;
      expect(cell.displayValue?.trim()).toBe(row.values[index]!.trim());
      expect(cell.targets[0]?.displayValue).toBe(cell.displayValue);
    }
    expect(values.feet).toBeCloseTo(2, 8);
    expect(values.bareCfm).toBeCloseTo(300, 8);
    expect(values.explicitCfm).toBeCloseTo(values.converted, 8);
  }),
  240_000,
);

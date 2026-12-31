import { bindWork, workQuery, type scheduleGridSnapshotSchema } from "@pe/host-contracts/agent";
import { productPathNames } from "@pe/host-contracts/contracts";
import { REVIT_LAUNCH_VARIABLE } from "@pe/host/src/desktop-config.ts";
import {
  resolveStateRoot,
  STATE_ROOT_ENV_VAR,
} from "@positive-energy/sdk-client/session-discovery";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, test } from "vite-plus/test";
import { webClient } from "../../scripts/web-paths.ts";
import { driveScheduleS13 } from "./src/schedule-s13-drive.ts";
import { withRevit } from "./src/with-revit.ts";

type Snapshot = ReturnType<typeof scheduleGridSnapshotSchema.parse>;

const want = { year: 2026, model: "snowdon-26", host: { web: true } } as const;

const SEED_AFTER = `
var instances = new FilteredElementCollector(doc)
  .OfCategory(BuiltInCategory.OST_MechanicalEquipment)
  .WhereElementIsNotElementType()
  .OfType<FamilyInstance>()
  .ToList();
var primaryGroup = instances
  .GroupBy(fi => fi.Symbol.Id.Value)
  .OrderByDescending(g => g.Count())
  .First(g => g.Count() >= 3)
  .OrderBy(fi => fi.Id.Value)
  .ToList();
var symbol = primaryGroup[0].Symbol;

using var tx = new Transaction(doc, "S13 after proof schedule");
tx.Start();
for (int i = 0; i < primaryGroup.Count; i++) {
  var mark = i < 2 ? $"EQ-{i + 1:D2}" : $"HIDDEN-{i - 1:D2}";
  primaryGroup[i].get_Parameter(BuiltInParameter.ALL_MODEL_MARK)?.Set(mark);
  primaryGroup[i].get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS)?.Set($"inst-{i + 1}");
}
symbol.get_Parameter(BuiltInParameter.ALL_MODEL_TYPE_COMMENTS)?.Set("orig-type-note");

var schedule = ViewSchedule.CreateSchedule(doc, new ElementId(BuiltInCategory.OST_MechanicalEquipment));
schedule.Name = "S13 Equipment Schedule";
var def = schedule.Definition;
def.IsItemized = true;
var avail = def.GetSchedulableFields();
ScheduleField? AddBip(BuiltInParameter bip) {
  var pid = new ElementId(bip);
  var sf = avail.FirstOrDefault(f => f.ParameterId == pid);
  return sf is not null ? def.AddField(sf) : null;
}
var markField = AddBip(BuiltInParameter.ALL_MODEL_MARK);
AddBip(BuiltInParameter.ALL_MODEL_TYPE_COMMENTS);
AddBip(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS);
var elevField = AddBip(BuiltInParameter.INSTANCE_ELEVATION_PARAM);
var countSf = avail.FirstOrDefault(f => f.FieldType == ScheduleFieldType.Count);
var countField = countSf is not null ? def.AddField(countSf) : null;
bool hasCalculated = false;
if (elevField is not null) {
  try {
    var pf = def.AddField(ScheduleFieldType.Percentage, elevField.ParameterId);
    pf.PercentageOf = elevField.FieldId;
    pf.ColumnHeading = "Elev Share";
    hasCalculated = pf.IsCalculatedField;
  } catch {}
}
if (!hasCalculated && countField is not null) {
  try {
    var pf = def.AddField(ScheduleFieldType.Percentage, countField.ParameterId);
    pf.PercentageOf = countField.FieldId;
    pf.ColumnHeading = "Count Share";
    hasCalculated = pf.IsCalculatedField;
  } catch {}
}
var c1 = TableCellCombinedParameterData.Create();
c1.ParamId = new ElementId(BuiltInParameter.ALL_MODEL_MARK);
c1.Separator = " / ";
var c2 = TableCellCombinedParameterData.Create();
c2.ParamId = new ElementId(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS);
var combinedParts = new List<TableCellCombinedParameterData> { c1, c2 };
bool hasCombined = false;
if (def.IsValidCombinedParameters(combinedParts)) {
  var cf = def.InsertCombinedParameterField(combinedParts, "Mark + Comments", def.GetFieldCount());
  hasCombined = cf.IsCombinedParameterField;
}
foreach (var part in combinedParts) part.Dispose();

if (markField is not null) {
  def.AddFilter(new ScheduleFilter(markField.FieldId, ScheduleFilterType.BeginsWith, "EQ-"));
  def.AddSortGroupField(new ScheduleSortGroupField(markField.FieldId, ScheduleSortOrder.Ascending));
}

var dupTerminals = new FilteredElementCollector(doc)
  .OfCategory(BuiltInCategory.OST_DuctTerminal)
  .WhereElementIsNotElementType()
  .OfType<FamilyInstance>()
  .GroupBy(fi => fi.Symbol.Id.Value)
  .FirstOrDefault(g => g.Count() >= 2)
  ?.Take(2)
  .ToList();
long? dupScheduleId = null;
if (dupTerminals is not null && dupTerminals.Count == 2) {
  foreach (var dt in dupTerminals) {
    dt.get_Parameter(BuiltInParameter.ALL_MODEL_MARK)?.Set("DUP-TERM");
    dt.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS)?.Set("dup-same");
  }
  var dupSched = ViewSchedule.CreateSchedule(doc, new ElementId(BuiltInCategory.OST_DuctTerminal));
  dupSched.Name = "S13 Repeated Marks Schedule";
  var ddef = dupSched.Definition;
  ddef.IsItemized = true;
  var davail = ddef.GetSchedulableFields();
  var dmark = davail.FirstOrDefault(f => f.ParameterId == new ElementId(BuiltInParameter.ALL_MODEL_MARK));
  var dcomm = davail.FirstOrDefault(f => f.ParameterId == new ElementId(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS));
  if (dmark is not null && dcomm is not null) {
    var mf = ddef.AddField(dmark);
    ddef.AddField(dcomm);
    ddef.AddFilter(new ScheduleFilter(mf.FieldId, ScheduleFilterType.Equal, "DUP-TERM"));
    dupScheduleId = dupSched.Id.Value;
  }
}
tx.Commit();

var visibleIds = new FilteredElementCollector(doc, schedule.Id)
  .WhereElementIsNotElementType()
  .ToElementIds()
  .Select(id => id.Value)
  .ToHashSet();
var allPlaced = new FilteredElementCollector(doc)
  .OfCategory(BuiltInCategory.OST_MechanicalEquipment)
  .WherePasses(new FamilyInstanceFilter(doc, symbol.Id))
  .OfType<FamilyInstance>()
  .OrderBy(fi => fi.Id.Value)
  .ToList();
Result(new {
  scheduleId = schedule.Id.Value,
  dupScheduleId,
  typeUniqueId = symbol.UniqueId,
  typeName = $"{symbol.FamilyName}: {symbol.Name}",
  totalPlaced = allPlaced.Count,
  visibleCount = allPlaced.Count(fi => visibleIds.Contains(fi.Id.Value)),
  hiddenCount = allPlaced.Count(fi => !visibleIds.Contains(fi.Id.Value)),
  eq1UniqueId = allPlaced[0].UniqueId,
  eq2UniqueId = allPlaced[1].UniqueId,
  hidden1UniqueId = allPlaced[2].UniqueId,
  hasCalculated,
  hasCombined,
  hasElevation = elevField is not null,
});`;

const READBACK_AFTER = `
var scheduleId = new ElementId(Arg<long>("scheduleId"));
var typeUniqueId = Arg<string>("typeUniqueId");
var symbol = (FamilySymbol)doc.GetElement(typeUniqueId);
var visibleIds = new FilteredElementCollector(doc, scheduleId)
  .WhereElementIsNotElementType()
  .ToElementIds()
  .Select(id => id.Value)
  .ToHashSet();
var allPlaced = new FilteredElementCollector(doc)
  .OfCategory(BuiltInCategory.OST_MechanicalEquipment)
  .WherePasses(new FamilyInstanceFilter(doc, symbol.Id))
  .OfType<FamilyInstance>()
  .OrderBy(fi => fi.Id.Value)
  .ToList();
Result(new {
  typeUniqueId = symbol.UniqueId,
  typeName = $"{symbol.FamilyName}: {symbol.Name}",
  typeComments = symbol.get_Parameter(BuiltInParameter.ALL_MODEL_TYPE_COMMENTS)?.AsString(),
  totalPlaced = allPlaced.Count,
  visibleCount = allPlaced.Count(fi => visibleIds.Contains(fi.Id.Value)),
  hiddenCount = allPlaced.Count(fi => !visibleIds.Contains(fi.Id.Value)),
  instances = allPlaced.Select(fi => new {
    elementId = fi.Id.Value,
    uniqueId = fi.UniqueId,
    mark = fi.get_Parameter(BuiltInParameter.ALL_MODEL_MARK)?.AsString(),
    comments = fi.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS)?.AsString(),
    symbolTypeComments = fi.Symbol.get_Parameter(BuiltInParameter.ALL_MODEL_TYPE_COMMENTS)?.AsString(),
    inSchedule = visibleIds.Contains(fi.Id.Value),
  }).ToArray(),
});`;

const TOUCH_HIDDEN = `
var hiddenUid = Arg<string>("hiddenUid");
var el = doc.GetElement(hiddenUid);
using var tx = new Transaction(doc, "S13 external change for stale mark");
tx.Start();
el.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS)?.Set("inst-3-external");
tx.Commit();
Result(true);`;

const INDEPENDENT_REACH_COUNT = `
var scheduleId = Arg<long>("scheduleId");
var typeUniqueId = Arg<string>("typeUniqueId");
var symbol = (FamilySymbol)doc.GetElement(typeUniqueId);
var allPlaced = new FilteredElementCollector(doc)
  .OfCategory(BuiltInCategory.OST_MechanicalEquipment)
  .WherePasses(new FamilyInstanceFilter(doc, symbol.Id))
  .OfType<FamilyInstance>()
  .ToList();
var visibleIds = new FilteredElementCollector(doc, new ElementId(scheduleId))
  .WhereElementIsNotElementType()
  .ToElementIds()
  .Select(i => i.Value)
  .ToHashSet();
Result(new {
  typeUniqueId = symbol.UniqueId,
  typeName = $"{symbol.FamilyName}: {symbol.Name}",
  placedCount = allPlaced.Count,
  visibleCount = allPlaced.Count(fi => visibleIds.Contains(fi.Id.Value)),
  hiddenCount = allPlaced.Count(fi => !visibleIds.Contains(fi.Id.Value)),
});`;

async function openLoopbackMcp(baseUrl: string, signal: AbortSignal, bearer?: string) {
  const endpoint = new URL("/pe/mcp", baseUrl).href;
  const auth: Record<string, string> = bearer ? { authorization: `Bearer ${bearer}` } : {};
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
        clientInfo: { name: "s13-after-proof", version: "1.0.0" },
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
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

const entry = process.env.PE_PROOF_PLUGIN_ENTRY;
const bearer = process.env.PE_PROOF_PEA_BEARER;
if (!entry || !bearer) throw Error("PE_PROOF_PLUGIN_ENTRY and PE_PROOF_PEA_BEARER are required.");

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

async function startPeaPeerHost(launchId: string, sharedRoot: string, signal: AbortSignal) {
  const root = mkdtempSync(join(tmpdir(), "pe-s13-pea-host-"));
  const home = join(root, "home");
  const firm = join(sharedRoot, "Software", "Pe.Tools");
  mkdirSync(join(home, productPathNames.homeSettingsDirectoryName), { recursive: true });
  writeFileSync(
    join(home, productPathNames.homeSettingsDirectoryName, "aperture.json"),
    '{ "gateway": false }',
  );
  const hostScript = join(root, "pea-session-host.mjs");
  writeFileSync(hostScript, PEA_SESSION_HOST_SOURCE);
  const bearer = `s13-pea-${randomUUID()}`;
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
    return { url, pid: child.pid!, bearer, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

test(
  "S13 AFTER live proof: all five outcomes on disposable snowdon-26 with independent Revit readback of all 37 placements",
  withRevit(want, async (proof) => {
    const { host, doc, evidence, signal } = proof;
    const seeded = await proof.script<{
      scheduleId: number;
      dupScheduleId: number | null;
      typeUniqueId: string;
      typeName: string;
      totalPlaced: number;
      visibleCount: number;
      hiddenCount: number;
      eq1UniqueId: string;
      eq2UniqueId: string;
      hidden1UniqueId: string;
      hasCalculated: boolean;
      hasCombined: boolean;
      hasElevation: boolean;
    }>(SEED_AFTER);
    expect(seeded.totalPlaced).toBe(37);
    expect(seeded.visibleCount).toBe(2);
    expect(seeded.hiddenCount).toBe(35);
    expect(seeded.hasCombined).toBe(true);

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
    const independentReach = await proof.script<{
      typeUniqueId: string;
      typeName: string;
      placedCount: number;
      visibleCount: number;
      hiddenCount: number;
    }>(INDEPENDENT_REACH_COUNT, {
      input: { scheduleId: seeded.scheduleId, typeUniqueId: seeded.typeUniqueId },
    });
    const snapshotTypes = (snap.types ?? []).map((t) => ({
      uniqueId: t.uniqueId,
      name: t.name,
      affectedCount: t.affectedCount ?? null,
      uncounted: t.uncounted ?? null,
    }));
    const matchedReach =
      snapshotTypes.find((t) => t.uniqueId === independentReach.typeUniqueId) ?? null;
    const reachComparison = {
      independent: independentReach,
      snapshotTypes,
      matchedByTypeUniqueId: matchedReach,
      exactMatch:
        matchedReach?.uniqueId === independentReach.typeUniqueId &&
        matchedReach?.affectedCount === independentReach.placedCount &&
        independentReach.placedCount === 37,
    };
    writeFileSync(
      join(evidence, "reach-comparison.json"),
      JSON.stringify(reachComparison, null, 2),
    );
    console.log("S13 REACH COMPARISON:", JSON.stringify(reachComparison, null, 2));
    expect(independentReach.placedCount).toBe(37);
    expect(matchedReach, JSON.stringify(reachComparison)).toBeTruthy();
    expect(matchedReach!.uniqueId).toBe(independentReach.typeUniqueId);
    expect(matchedReach!.affectedCount, JSON.stringify(reachComparison)).toBe(
      independentReach.placedCount,
    );

    const dataRows = snap.rows.filter((r) => r.kind === "Data");
    expect(dataRows).toHaveLength(2);

    const typeColIdx = snap.columns.findIndex((c) =>
      /type comments/i.test(c.headerText || c.fieldName),
    );
    const instColIdx = snap.columns.findIndex((c) =>
      /^comments$/i.test((c.headerText || c.fieldName).trim()),
    );
    const unitColIdx = snap.columns.findIndex((c) =>
      /elevation/i.test(c.headerText || c.fieldName),
    );
    const calcColIdx = snap.columns.findIndex((c) => c.isCalculated);
    const combColIdx = snap.columns.findIndex((c) => c.isCombinedParameter);
    expect(typeColIdx).toBeGreaterThanOrEqual(0);
    expect(instColIdx).toBeGreaterThanOrEqual(0);
    expect(combColIdx).toBeGreaterThanOrEqual(0);

    const instColNum = snap.columns[instColIdx]!.columnNumber;
    const eq2InstTarget = dataRows[1]!.bindings.find((b) => b.columnNumber === instColNum)!
      .targets[0]!;

    const dupCheck: Record<string, unknown> = { tested: false };
    if (seeded.dupScheduleId != null) {
      const dupSnap = (
        await readSched("schedule.grid.snapshot", { scheduleId: seeded.dupScheduleId })
      ).snapshot as Snapshot;
      const dupRows = dupSnap.rows.filter((r) => r.kind === "Data");
      const blockers = dupRows.flatMap((r) => r.bindings.map((b) => b.blocker));
      expect(dupRows.length).toBeGreaterThanOrEqual(2);
      expect(blockers.every((b) => b === "AmbiguousMembership")).toBe(true);
      dupCheck.tested = true;
      dupCheck.rows = dupRows.length;
      dupCheck.blockers = [...new Set(blockers)];
    }

    const peer = await startPeaPeerHost(proof.revit.launchId, proof.shared, signal);
    let driven: Awaited<ReturnType<typeof driveScheduleS13>>;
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
      const view = await proof.page(
        `${peer.url}/schedules?target=${encodeURIComponent(doc.key)}&schedule=${seeded.scheduleId}`,
      );

      driven = await driveScheduleS13(view, {
        typeColIdx,
        instColIdx,
        unitColIdx: unitColIdx >= 0 ? unitColIdx : undefined,
        calcColIdx: calcColIdx >= 0 ? calcColIdx : undefined,
        combColIdx,
        row2Mark: "EQ-02",
        originalTypeValue: "orig-type-note",
        originalInst1: "inst-1",
        originalInst2: "inst-2",
        typeValueA: "S13-TYPE-A",
        typeValueB: "S13-TYPE-B",
        humanInstValue: "S13-INST-HUMAN",
        peaInstValue: "S13-PEA-PROP",
        totalPlaced: seeded.totalPlaced,
        hiddenCount: seeded.hiddenCount,
        stagePeaProposal: async () => {
          const workKey = bindWork("parameter-values", doc.key);
          const workRes = await mcp.callTool("run", {
            source: `import {host} from "@pe/sdk"; export default async input => { const {schema, history, ...w} = await host("work.get", input); return w; }`,
            input: { params: { route: "parameter-values" }, query: workQuery(workKey) },
          });
          expect(workRes.isError, workRes.text).toBe(false);
          const rev = (workRes.parsed.result as { handle: { revision: number } }).handle.revision;
          const staged = await mcp.callTool("run", {
            mode: "commit",
            source: `import {host} from "@pe/sdk"; export default input => host("cells.edit", input);`,
            input: {
              body: {
                seen: [{ key: workKey, revision: rev }],
                edits: [
                  {
                    target: {
                      at: "parameter",
                      canonical: {
                        ownerKind: "element",
                        stableTargetId: eq2InstTarget.uniqueId,
                        parameterId: eq2InstTarget.parameterId,
                        scope: "instance",
                      },
                    },
                    text: "S13-PEA-PROP",
                  },
                ],
                meta: {
                  surface: { kind: "route", id: "schedules" },
                  gestureId: crypto.randomUUID(),
                },
              },
            },
          });
          expect(staged.isError, staged.text).toBe(false);
        },
        triggerExternalChange: async () => {
          await proof.script(TOUCH_HIDDEN, { input: { hiddenUid: seeded.hidden1UniqueId } });
        },
      });
    } finally {
      await peer.stop();
    }

    const readback = await proof.script<{
      typeUniqueId: string;
      typeName: string;
      typeComments: string | null;
      totalPlaced: number;
      visibleCount: number;
      hiddenCount: number;
      instances: Array<{
        elementId: number;
        uniqueId: string;
        mark: string | null;
        comments: string | null;
        symbolTypeComments: string | null;
        inSchedule: boolean;
      }>;
    }>(READBACK_AFTER, {
      input: { scheduleId: seeded.scheduleId, typeUniqueId: seeded.typeUniqueId },
    });

    expect(readback.typeComments).toBe("S13-TYPE-B");
    expect(readback.totalPlaced).toBe(37);
    expect(readback.visibleCount).toBe(2);
    expect(readback.hiddenCount).toBe(35);
    expect(readback.instances.every((i) => i.symbolTypeComments === "S13-TYPE-B")).toBe(true);
    const eq1 = readback.instances.find((i) => i.uniqueId === seeded.eq1UniqueId)!;
    const eq2 = readback.instances.find((i) => i.uniqueId === seeded.eq2UniqueId)!;
    expect(eq1.comments).toBe("S13-INST-HUMAN");
    expect(eq2.comments).toBe("S13-PEA-PROP");
    const untouchedHidden = readback.instances.filter(
      (i) => !i.inSchedule && i.uniqueId !== seeded.hidden1UniqueId,
    );
    expect(untouchedHidden.every((i) => /^inst-\d+$/.test(i.comments ?? ""))).toBe(true);

    const report = {
      evidence,
      seeded,
      reachComparison,
      driven,
      dupCheck,
      readback: {
        typeUniqueId: readback.typeUniqueId,
        typeName: readback.typeName,
        typeComments: readback.typeComments,
        totalPlaced: readback.totalPlaced,
        visibleCount: readback.visibleCount,
        hiddenCount: readback.hiddenCount,
        all37HaveTypeB: readback.instances.every((i) => i.symbolTypeComments === "S13-TYPE-B"),
        eq1,
        eq2,
        hiddenCountVerified: untouchedHidden.length + 1,
        sampleHidden: readback.instances.filter((i) => !i.inSchedule).slice(0, 5),
      },
    };
    writeFileSync(join(evidence, "after-live-proof.json"), JSON.stringify(report, null, 2));
    console.log("S13 AFTER LIVE PROOF:", JSON.stringify(report, null, 2));
  }),
);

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
      p.Set(0.05);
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
  foreach (var b in bound) AddByPid(b.Id);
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
    initialDoubles = bound.Select(b => fi.get_Parameter(b.Guid)?.AsDouble() ?? double.NaN).ToArray(),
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
import { Writable } from "node:stream";
import { pathToFileURL } from "node:url";

const entry = process.env.PE_PROOF_PLUGIN_ENTRY;
const bearer = process.env.PE_PROOF_PEA_BEARER;
const wireLog = process.env.PE_PROOF_WIRE_LOG;
if (!entry || !bearer) throw Error("PE_PROOF_PLUGIN_ENTRY and PE_PROOF_PEA_BEARER are required.");

if (wireLog) {
  const seen = new Set();
  const origWrite = Writable.prototype.write;
  Writable.prototype.write = function (chunk, ...rest) {
    try {
      const s = typeof chunk === "string" ? chunk : Buffer.isBuffer(chunk) ? chunk.toString("utf8") : "";
      if (s.includes("ResolveUnitValueCore")) {
        for (const line of s.split("\\n")) {
          if (!line.includes("ResolveUnitValueCore")) continue;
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
      }
    } catch {}
    return origWrite.call(this, chunk, ...rest);
  };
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
    const POLL = { timeout: 30_000, interval: 150 };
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

    const expectedPasted = new Map<
      string,
      { uniqueId: string; paramIdx: number; guid: string; text: string; unit: string; spec: string }
    >();
    const tsvLines: string[] = [];
    const valFor = (r: number, cIdx: number) => {
      if (cIdx === 0) return String(510 + r * 10);
      if (cIdx === 1) return String(610 + r * 10);
      if (cIdx === 2) return String(11 + r);
      if (cIdx === 3) return String(21 + r);
      if (cIdx === 4) return (1.1 + r * 0.2).toFixed(1);
      return (2.1 + r * 0.2).toFixed(1);
    };

    for (let r = 0; r < 7; r++) {
      const cols = r === 0 ? 7 : r < 6 ? 6 : 3;
      const line: string[] = [];
      for (let dc = 0; dc < cols; dc++) {
        if (r === 0 && dc === 1) {
          line.push("");
          continue;
        }
        if (r === 0 && dc === 2) {
          line.push("not-a-length");
          continue;
        }
        if (r === 0 && dc === 6) {
          line.push("99");
          continue;
        }
        const text = valFor(r, dc);
        line.push(text);
        const u = colUnits[dc]!;
        const p = seeded.paramsList[dc]!;
        expectedPasted.set(`${r}:${dc}`, {
          uniqueId: seeded.rows[r]!.uniqueId,
          paramIdx: dc,
          guid: p.guid,
          text,
          unit: u.typeId,
          spec: u.specTypeId,
        });
      }
      tsvLines.push(line.join("\t"));
    }
    expect(tsvLines.reduce((acc, l) => acc + l.split("\t").length, 0)).toBe(40);
    expect(expectedPasted.size).toBe(37);

    const observations: Record<string, unknown> = {};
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
      try {
        await expect
          .poll(
            () =>
              view.page.evaluate(() => {
                const c01 = document.querySelector<HTMLElement>('[data-grid-cell="0:1"]');
                const c02 = document.querySelector<HTMLElement>('[data-grid-cell="0:2"]');
                const hint = c02?.dataset.hint ?? "";
                const hasRev = /\br\d+\b/.test(document.body.innerText);
                return (
                  c01?.querySelector(".pe-grid-cell-value")?.textContent === "orig-c-1" &&
                  Boolean(c02) &&
                  c02?.getAttribute("aria-readonly") !== "true" &&
                  !hint.includes("Reading Parameter Values Work") &&
                  hasRev
                );
              }),
            POLL,
          )
          .toBe(true);

        const beforePaste02 = await view.page.evaluate(
          () =>
            document.querySelector('[data-grid-cell="0:2"] .pe-grid-cell-value')?.textContent ?? "",
        );
        const beforePaste03 = await view.page.evaluate(
          () =>
            document.querySelector('[data-grid-cell="0:3"] .pe-grid-cell-value')?.textContent ?? "",
        );

        const wireBeforePaste = readWireLog(wireLog).length;
        await view.click('[data-grid-cell="0:2"]');
        await expect
          .poll(
            () =>
              view.page.evaluate(
                () => document.activeElement?.getAttribute("data-grid-cell") ?? null,
              ),
            POLL,
          )
          .toBe("0:2");
        const t0 = performance.now();
        await view.page.evaluate((text) => {
          const grid = document.querySelector('[role="grid"]')!;
          const dt = new DataTransfer();
          dt.setData("text/plain", text);
          grid.dispatchEvent(
            new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }),
          );
          return true;
        }, tsvLines.join("\n"));

        await expect
          .poll(
            async () =>
              Object.values((await readParamWork()).doc.targets).filter((t) => t.edit).length,
            POLL,
          )
          .toBe(37);
        const pasteElapsedMs = Math.round(performance.now() - t0);

        const wireAfterPaste = readWireLog(wireLog).slice(wireBeforePaste);
        expect(wireAfterPaste, JSON.stringify(wireAfterPaste)).toHaveLength(1);
        expect(wireAfterPaste[0]!.itemCount).toBe(38);

        const pasteUi = await view.page.evaluate(() => ({
          notice: document.querySelector("[data-grid-notice]")?.textContent ?? "",
          refused04: Boolean(
            document.querySelector('[data-grid-cell="0:4"]')?.hasAttribute("data-grid-refused"),
          ),
          alertText: document.querySelector(".pe-grid-refusal-note")?.textContent ?? "",
          blank03Val:
            document.querySelector('[data-grid-cell="0:3"] .pe-grid-cell-value')?.textContent ?? "",
          blank03Staged:
            document.querySelector('[data-grid-cell="0:3"]')?.getAttribute("data-staged") ?? null,
        }));
        expect(pasteUi.notice).toContain("Skipped 1 locked cell");
        expect(pasteUi.refused04).toBe(true);
        expect(pasteUi.alertText.trim().length).toBeGreaterThan(0);
        expect(pasteUi.blank03Val).toBe(beforePaste03);
        expect(pasteUi.blank03Staged).toBeNull();
        await view.shot("s14-live-01-40cell-paste.png");
        observations.paste40 = {
          elapsedMs: pasteElapsedMs,
          wireCalls: wireAfterPaste,
          stagedCount: 37,
          pasteUi,
        };

        await view.press("Escape");
        await view.press("Escape");

        await view.click('[data-grid-cell="0:2"]');
        const fillSourceVal = await view.page.evaluate(
          () =>
            document.querySelector('[data-grid-cell="0:2"] .pe-grid-cell-value')?.textContent ?? "",
        );
        await view.press("Shift+ArrowDown");
        await view.press("Shift+ArrowDown");
        await view.press("Control+d");
        await expect
          .poll(
            () =>
              view.page.evaluate(() => [
                document.querySelector('[data-grid-cell="1:2"] .pe-grid-cell-value')?.textContent ??
                  "",
                document.querySelector('[data-grid-cell="2:2"] .pe-grid-cell-value')?.textContent ??
                  "",
              ]),
            POLL,
          )
          .toEqual([fillSourceVal, fillSourceVal]);
        await view.shot("s14-live-02-fill-down.png");
        expectedPasted.get("1:0")!.text = expectedPasted.get("0:0")!.text;
        expectedPasted.get("2:0")!.text = expectedPasted.get("0:0")!.text;
        observations.fillDown = { source: fillSourceVal, rowsFilled: [1, 2] };

        const revBeforeW23 = (await readParamWork()).handle.revision;
        await view.click('[data-grid-cell="0:1"]');
        await view.press("Enter");
        await view.type(".pe-grid-cell input", "HUMAN-LIVE-W23", { submit: false });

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

        await view.press("Enter");
        await expect
          .poll(
            () =>
              view.page.evaluate(() => ({
                c01Val:
                  document.querySelector('[data-grid-cell="0:1"] .pe-grid-cell-value')
                    ?.textContent ?? "",
                c01Staged:
                  document.querySelector('[data-grid-cell="0:1"]')?.getAttribute("data-staged") ??
                  null,
                c11Val:
                  document.querySelector('[data-grid-cell="1:1"] .pe-grid-cell-value')
                    ?.textContent ?? "",
                c11Proposal: Boolean(
                  document.querySelector('[data-grid-cell="1:1"]')?.hasAttribute("data-proposal"),
                ),
                refused: Boolean(document.querySelector("[data-grid-refused]")),
              })),
            POLL,
          )
          .toEqual({
            c01Val: "HUMAN-LIVE-W23",
            c01Staged: "human",
            c11Val: "PEA-PROP-ROW2",
            c11Proposal: true,
            refused: false,
          });
        await view.shot("s14-live-03-w23-proposal-and-human.png");
        observations.w23 = { revBeforeW23, humanSavedFirstEnter: true, peaProposalKept: true };

        await view.page.evaluate(() => {
          const w = window as unknown as {
            __s14Frames?: Array<{ cell: string; text: string; pending: boolean }>;
          };
          w.__s14Frames = [];
          const record = (cell: string) => {
            const el = document.querySelector(`[data-grid-cell="${cell}"]`);
            const text = el?.querySelector(".pe-grid-cell-value")?.textContent ?? "";
            w.__s14Frames!.push({
              cell,
              text,
              pending: Boolean(el?.hasAttribute("data-grid-pending")),
            });
          };
          const obs = new MutationObserver(() => {
            record("0:1");
            record("0:2");
          });
          const grid = document.querySelector('[role="grid"]')!;
          obs.observe(grid, {
            childList: true,
            subtree: true,
            characterData: true,
            attributes: true,
          });
          return true;
        });

        await view.click({ role: "button", name: "Write to Revit" });
        await expect
          .poll(
            () => view.page.evaluate(() => Boolean(document.querySelector('[aria-label="apply"]'))),
            POLL,
          )
          .toBe(true);
        await view.click({ role: "button", name: "apply" });

        await expect
          .poll(
            () =>
              view.page.evaluate(() => ({
                staged: document.querySelectorAll('[data-staged="human"]').length,
                pending: document.querySelectorAll("[data-grid-pending]").length,
                c01:
                  document.querySelector('[data-grid-cell="0:1"] .pe-grid-cell-value')
                    ?.textContent ?? "",
                c02:
                  document.querySelector('[data-grid-cell="0:2"] .pe-grid-cell-value')
                    ?.textContent ?? "",
              })),
            POLL,
          )
          .toEqual({
            staged: 0,
            pending: 0,
            c01: "HUMAN-LIVE-W23",
            c02: fillSourceVal,
          });

        await delay(1500, undefined, { signal });
        const postApplyState = await view.page.evaluate(
          ({ orig01, orig02 }) => {
            const w = window as unknown as {
              __s14Frames?: Array<{ cell: string; text: string; pending: boolean }>;
            };
            const frames = w.__s14Frames ?? [];
            return {
              staleAfterQuiet: Boolean(
                document.querySelector('button[aria-label="Refresh"][data-stale]'),
              ),
              flashedOrig01: frames.some((f) => f.cell === "0:1" && f.text === orig01),
              flashedOrig02: frames.some((f) => f.cell === "0:2" && f.text === orig02),
              sawPending: frames.some((f) => f.pending),
              frameCount: frames.length,
            };
          },
          { orig01: "orig-c-1", orig02: beforePaste02 },
        );
        expect(postApplyState.staleAfterQuiet).toBe(false);
        expect(postApplyState.flashedOrig01).toBe(false);
        expect(postApplyState.flashedOrig02).toBe(false);
        await view.shot("s14-live-04-after-apply-current.png");
        observations.postApply = postApplyState;

        await proof.script(TOUCH_EXTERNAL, { input: { uid: seeded.externalUid } });
        await expect
          .poll(
            () =>
              view.page.evaluate(() =>
                Boolean(document.querySelector('button[aria-label="Refresh"][data-stale]')),
              ),
            POLL,
          )
          .toBe(true);
        await view.shot("s14-live-05-external-stale.png");
        observations.externalStale = true;
      } catch (err) {
        await view.shot("s14-live-failure.png").catch(() => {});
        const diag = await view.page
          .evaluate(() => ({
            notice: document.querySelector("[data-grid-notice]")?.textContent ?? null,
            alert: document.querySelector(".pe-grid-refusal-note")?.textContent ?? null,
            c02ReadOnly:
              document
                .querySelector<HTMLElement>('[data-grid-cell="0:2"]')
                ?.getAttribute("aria-readonly") ?? null,
            c02Hint:
              document.querySelector<HTMLElement>('[data-grid-cell="0:2"]')?.dataset.hint ?? null,
            activeCell: document.activeElement?.getAttribute("data-grid-cell") ?? null,
            stagedCount: document.querySelectorAll('[data-staged="human"]').length,
            body: document.body.innerText.slice(0, 1500),
          }))
          .catch(() => null);
        writeFileSync(join(evidence, "failure-dom.json"), JSON.stringify(diag, null, 2));
        throw err;
      }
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

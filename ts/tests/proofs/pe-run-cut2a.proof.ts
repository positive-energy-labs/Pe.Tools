import { hostOpCatalog } from "@pe/host-contracts/catalog";
import { RevitAgentRpcError } from "@positive-energy/sdk-client/client";
import type { JsonObject, OpenFence, OpEnvelope } from "@positive-energy/sdk-client/protocol";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vite-plus/test";
import { withRevit, type Proof } from "./src/with-revit.ts";

const want2026 = { year: 2026, model: "snowdon-26" } as const;
const R24_SAMPLE =
  "C:\\Program Files\\Autodesk\\Revit 2024\\Samples\\Snowdon Towers Sample Site.rvt";
const want2024 = { year: 2024, model: R24_SAMPLE } as const;

interface RunError {
  readonly code: string;
  readonly message: string;
}

interface RunDiagnostic {
  readonly stage: string;
  readonly severity: string;
  readonly message: string;
  readonly code?: string | null;
}

interface RunIrreversibleGuardEvent {
  readonly eventName: string;
  readonly documentTitle?: string | null;
  readonly cancellable: boolean;
  readonly cancelled: boolean;
  readonly error?: string | null;
}

interface RunEnvelopeDiagnostics {
  readonly mode: string;
  readonly outerTransactionGroupOpened: boolean;
  readonly outerTransactionGroupSkipped: boolean;
  readonly assimilated?: boolean | null;
  readonly rolledBack?: boolean | null;
  readonly recoveryUncertain: boolean;
  readonly postRollbackRestored?: boolean | null;
  readonly blockedIrreversibleEvents: readonly RunIrreversibleGuardEvent[];
}

interface RunArtifactHandle {
  readonly artifactPath: string;
  readonly sha256: string;
  readonly bytes: number;
}

interface RunResponse<T = unknown> {
  readonly runId: string;
  readonly verdict: "ok" | "refused" | "failed" | "cancelled" | "timed_out";
  readonly mode: "read" | "preview" | "commit";
  readonly result?: T;
  readonly resultArtifact?: RunArtifactHandle | null;
  readonly envelope?: RunEnvelopeDiagnostics | null;
  readonly changes?: { readonly kept: boolean | null } | null;
  readonly diagnostics?: readonly RunDiagnostic[] | null;
  readonly error?: RunError | null;
  readonly referencedSymbols?: readonly string[] | null;
  readonly rawRevitCalls?: readonly string[] | null;
  readonly experimentalDiagnostics?: readonly string[] | null;
  readonly effectiveTier?: string | null;
}

interface HostRunStep {
  readonly requestId: string;
  readonly runId: string;
  readonly method: string;
  readonly state: string;
}

interface HostRunReceipt {
  readonly runId: string;
  readonly language: string;
  readonly mode: string;
  readonly status: string;
  readonly verdict?: string;
  readonly durationMs?: number;
  readonly imports: readonly string[];
  readonly invokedCalls: readonly string[];
  readonly steps?: readonly HostRunStep[];
  readonly result?: unknown;
  readonly error?: string;
  readonly referencedSymbols?: readonly string[];
  readonly rawRevit?: readonly string[];
  readonly effectiveTier?: string;
}

const sha256File = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

function findFileRecursive(dir: string, targetName: string): string | null {
  if (!existsSync(dir)) return null;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isFile() && entry.name.toLowerCase() === targetName.toLowerCase()) return full;
    if (entry.isDirectory()) {
      const found = findFileRecursive(full, targetName);
      if (found) return found;
    }
  }
  return null;
}

function isRunResponse(value: unknown): value is RunResponse {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return (
    "verdict" in value &&
    typeof value.verdict === "string" &&
    "runId" in value &&
    typeof value.runId === "string" &&
    "mode" in value &&
    typeof value.mode === "string"
  );
}

async function liveFenceOf(p: Proof, fence: OpenFence): Promise<OpenFence> {
  const listed = (await p.revit.client.listDocs(p.signal)).documents;
  const match = listed.find(
    (d) =>
      d.fence.openIncarnationId === fence.openIncarnationId &&
      d.fence.openSequence === fence.openSequence,
  );
  return match?.fence ?? fence;
}

async function peRun<T = unknown>(
  p: Proof,
  fence: OpenFence | null,
  body: {
    readonly source?: string;
    readonly member?: string;
    readonly mode: "read" | "preview" | "commit";
    readonly input?: JsonObject;
    readonly allowIrreversible?: boolean;
  },
): Promise<{ readonly envelope: OpEnvelope; readonly response: RunResponse<T> }> {
  const expectedFence = fence ? await liveFenceOf(p, fence) : undefined;
  const input: JsonObject = { mode: body.mode };
  if (body.source !== undefined) input.source = body.source;
  if (body.member !== undefined) input.member = body.member;
  if (body.input !== undefined) input.input = body.input;
  if (body.allowIrreversible !== undefined) input.allowIrreversible = body.allowIrreversible;
  let envelope: OpEnvelope;
  try {
    envelope = await p.revit.client.invokeOp(
      {
        requestId: randomUUID(),
        opName: "pe.run",
        ...(expectedFence ? { expectedFence } : {}),
        input,
      },
      p.signal,
    );
  } catch (err) {
    if (err instanceof RevitAgentRpcError && err.opEnvelope) envelope = err.opEnvelope;
    else throw err;
  }
  const payload: unknown = envelope.result;
  if (!isRunResponse(payload)) {
    throw Error(`Unexpected RunResponse in OpEnvelope: ${JSON.stringify(envelope)}`);
  }
  expect(payload.envelope?.recoveryUncertain, payload.runId).not.toBe(true);
  return { envelope, response: { ...payload, result: payload.result as T } };
}

async function runUnifiedSuite(p: Proof, label: string) {
  const mainFence = p.doc.fence;
  const baselineName = await p.script<string>(`Result(doc.ProjectInformation.Name);`);

  const spill = await peRun(p, mainFence, {
    source: `Result(new { payload = new string('X', 1_150_000) });`,
    mode: "read",
  });
  console.log(
    `[UNIFIED_B006_${label}]`,
    JSON.stringify({
      verdict: spill.response.verdict,
      error: spill.response.error ?? null,
      resultIsNull: spill.response.result == null,
      artifact: spill.response.resultArtifact ?? null,
    }),
  );
  expect(spill.response.verdict).toBe("ok");
  expect.soft(spill.response.result ?? null, "spill omitted inline data").toBeNull();
  const artifact = spill.response.resultArtifact;
  const available = artifact && existsSync(artifact.artifactPath);
  expect.soft(available, "spill artifact exists").toBe(true);
  if (available) {
    expect.soft(artifact.bytes, "spill size").toBeGreaterThan(1_048_576);
    expect.soft(sha256File(artifact.artifactPath), "spill digest").toBe(artifact.sha256);
    const parsedArtifact = JSON.parse(readFileSync(artifact.artifactPath, "utf8")) as {
      payload: string;
    };
    expect.soft(parsedArtifact.payload?.length, "spill payload").toBe(1_150_000);
  }

  const uncaught = await peRun(p, mainFence, {
    source: `using Autodesk.Revit.DB;
using (var tx = new Transaction(doc, "Cut2A B007 throw")) {
    tx.Start();
    doc.ProjectInformation.Name = "__B007_MUST_ROLLBACK__";
    tx.Commit();
}
throw new System.InvalidOperationException("BOOM_B007");`,
    mode: "commit",
  });
  const nameAfterUncaught = await p.script<string>(`Result(doc.ProjectInformation.Name);`);
  console.log(
    `[UNIFIED_B007_${label}]`,
    JSON.stringify({
      verdict: uncaught.response.verdict,
      opEffectKnowledge: uncaught.envelope.effectKnowledge,
      envelope: uncaught.response.envelope ?? null,
      changesKept: uncaught.response.changes?.kept ?? null,
      nameRestored: nameAfterUncaught === baselineName,
    }),
  );
  expect(uncaught.response.verdict).toBe("failed");
  expect.soft(uncaught.response.error?.code, "script throw").toBe("SCRIPT_RUNTIME_FAILED");
  expect(uncaught.response.envelope).toBeTruthy();
  expect(uncaught.response.envelope?.outerTransactionGroupOpened).toBe(true);
  expect(uncaught.response.envelope?.rolledBack).toBe(true);
  expect(uncaught.response.envelope?.recoveryUncertain).toBe(false);
  expect(uncaught.response.envelope?.postRollbackRestored).toBe(true);
  expect(uncaught.envelope.effectKnowledge).toBe("unchanged");
  expect(uncaught.response.changes?.kept).toBe(false);
  expect(nameAfterUncaught).toBe(baselineName);

  const memberRow = hostOpCatalog.find((row) => row.key === "revit.apply.command.execute");
  const memberFail = memberRow?.member
    ? await peRun(p, mainFence, {
        member: memberRow.member,
        mode: "commit",
        input: { commandKey: "__nonexistent_driver_probe_command__" },
      })
    : null;
  console.log(
    `[UNIFIED_B007_MEMBER_${label}]`,
    JSON.stringify(
      memberFail
        ? {
            member: memberRow?.member,
            verdict: memberFail.response.verdict,
            errorCode: memberFail.response.error?.code ?? null,
            opEffectKnowledge: memberFail.envelope.effectKnowledge,
            envelope: memberFail.response.envelope ?? null,
            changesKept: memberFail.response.changes?.kept ?? null,
          }
        : null,
    ),
  );
  if (memberFail) {
    expect(memberFail.response.envelope).toBeTruthy();
    expect(memberFail.envelope.effectKnowledge).toBe("unchanged");
  }

  const editFamilyClose = await peRun<{ familyName: string; closed: boolean }>(p, mainFence, {
    source: `using System.Linq;
using Autodesk.Revit.DB;
var fam = new FilteredElementCollector(doc).OfClass(typeof(Family)).Cast<Family>().First(f => f.IsEditable);
var famDoc = doc.EditFamily(fam);
var closed = famDoc.Close(false);
Result(new { familyName = fam.Name, closed });`,
    mode: "commit",
    allowIrreversible: false,
  });
  console.log(
    `[UNIFIED_TRANSIENT_CLOSE_${label}]`,
    JSON.stringify({
      verdict: editFamilyClose.response.verdict,
      result: editFamilyClose.response.result ?? null,
      error: editFamilyClose.response.error ?? null,
      blocked: editFamilyClose.response.envelope?.blockedIrreversibleEvents ?? null,
    }),
  );
  expect(editFamilyClose.response.verdict).toBe("ok");
  expect(editFamilyClose.response.result?.closed).toBe(true);
  expect(editFamilyClose.response.envelope?.blockedIrreversibleEvents).toEqual([]);

  const txLeak = await peRun(p, mainFence, {
    source: `using Autodesk.Revit.DB;
var tx = new Transaction(doc, "Undisposed");
tx.Start();
tx.Commit();
Result(true);`,
    mode: "commit",
  });
  const txLeakCodes = (txLeak.response.diagnostics ?? []).map((d) => d.code).filter(Boolean);
  console.log(
    `[UNIFIED_ROSLYN_TX_DISPOSAL_${label}]`,
    JSON.stringify({
      verdict: txLeak.response.verdict,
      errorCode: txLeak.response.error?.code ?? null,
      codes: txLeakCodes,
    }),
  );
  expect(txLeak.response.verdict).toBe("failed");
  expect(txLeak.response.error?.code).toBe("SCRIPT_COMPILATION_FAILED");
  expect.soft(txLeakCodes, "transaction disposal").toContain("PE_TX_DISPOSAL");

  const txEscape = await peRun(p, mainFence, {
    source: `using Autodesk.Revit.DB;
using var tx = new Transaction(doc, "Escape");
System.Action commit = () => tx.Commit();
commit();
Result(true);`,
    mode: "commit",
  });
  const txEscapeCodes = (txEscape.response.diagnostics ?? []).map((d) => d.code).filter(Boolean);
  console.log(
    `[UNIFIED_ROSLYN_TX_ESCAPE_${label}]`,
    JSON.stringify({
      verdict: txEscape.response.verdict,
      errorCode: txEscape.response.error?.code ?? null,
      codes: txEscapeCodes,
    }),
  );
  expect(txEscape.response.verdict).toBe("failed");
  expect(txEscape.response.error?.code).toBe("SCRIPT_COMPILATION_FAILED");
  expect.soft(txEscapeCodes, "transaction escape").toContain("PE_TX_ESCAPE");

  const secretNeedle = "AcmeConfidentialHospital_888";
  const telemetryRun = await peRun<{ codes: string[]; levels: number; secretLen: number }>(
    p,
    mainFence,
    {
      source: `using Autodesk.Revit.DB;
using Pe.Revit.Operations;
var secret = "${secretNeedle}";
var codes = (ViewTemporary.Crop | ViewTemporary.Phase).Codes();
var levels = new FilteredElementCollector(doc).OfClass(typeof(Level)).GetElementCount();
Result(new { codes, levels, secretLen = secret.Length });`,
      mode: "read",
    },
  );
  const telemetryJson = JSON.stringify({
    effectiveTier: telemetryRun.response.effectiveTier ?? null,
    referencedSymbols: telemetryRun.response.referencedSymbols ?? null,
    rawRevitCalls: telemetryRun.response.rawRevitCalls ?? null,
    experimentalDiagnostics: telemetryRun.response.experimentalDiagnostics ?? null,
  });
  console.log(`[UNIFIED_TELEMETRY_${label}]`, telemetryJson);
  expect(telemetryRun.response.verdict).toBe("ok");
  expect.soft(telemetryRun.response.effectiveTier, "script tier").toBe("stable");
  expect(telemetryJson).not.toContain(secretNeedle);
  const collector = expect.arrayContaining([
    expect.stringMatching(/^revit-api:FilteredElementCollector/),
  ]);
  expect
    .soft(telemetryRun.response.referencedSymbols, "script symbols")
    .toEqual(expect.arrayContaining([expect.stringMatching(/^cs:Pe\.Revit\.Operations\./)]));
  expect.soft(telemetryRun.response.rawRevitCalls, "script API calls").toEqual(collector);

  const bound = await peRun<{ keys: string[] }>(p, null, {
    member: "cs:Pe.Shared.HostContracts.Run.CsMemberRegistry.Describe",
    mode: "read",
    input: {},
  });
  const expectedMembers = hostOpCatalog
    .flatMap((row) => (row.member ? [row.member] : []))
    .toSorted();
  const actualMembers = (bound.response.result?.keys ?? []).toSorted();
  expect.soft(actualMembers, "registered members").toEqual(expectedMembers);

  const memberSummary = await peRun<{ document: { documentKey: string } }>(p, mainFence, {
    member:
      "cs:Pe.Revit.Global.Services.Host.RevitDataRequestService.GetRevitAgentContextSummaryCore",
    mode: "read",
    input: {},
  });
  expect(memberSummary.response.verdict).toBe("ok");
  expect(memberSummary.response.result?.document.documentKey).toBe(mainFence.documentKeyId);
  const memberSchedules = await peRun(p, mainFence, {
    member: "cs:Pe.Revit.Global.Services.Host.RevitDataRequestService.GetScheduleCatalogCore",
    mode: "read",
    input: { projection: { view: "Summary" }, budget: { maxEntries: 25 } },
  });
  expect(memberSchedules.response.verdict, "schedule catalog").toBe("ok");
  const memberProjectIndex = await peRun(p, mainFence, {
    member: "cs:Pe.Revit.Global.Services.Host.RevitDataRequestService.GetProjectIndexCore",
    mode: "read",
    input: { projection: { view: "Summary" }, budget: { maxEntries: 10, maxSamplesPerEntry: 3 } },
  });
  expect(memberProjectIndex.response.verdict, "project index").toBe("ok");

  const memberCountProbe = await peRun<{
    readonly legacyOpAttributeCount: number;
    readonly peRevitGlobalLoaded: boolean;
  }>(p, mainFence, {
    source: `using System.Linq;
var opAttrTypes = System.AppDomain.CurrentDomain.GetAssemblies()
    .Where(a => !a.IsDynamic && (a.GetName().Name?.StartsWith("Pe.") ?? false))
    .SelectMany(a => { try { return a.GetTypes(); } catch { return System.Array.Empty<System.Type>(); } })
    .Count(t => t.Name == "OpAttribute");
var peRevitGlobalLoaded = System.AppDomain.CurrentDomain.GetAssemblies()
    .Any(a => !a.IsDynamic && string.Equals(a.GetName().Name, "Pe.Revit.Global", System.StringComparison.OrdinalIgnoreCase));
Result(new { legacyOpAttributeCount = opAttrTypes, peRevitGlobalLoaded });`,
    mode: "read",
  });

  console.log(
    `[UNIFIED_MEMBERS_${label}]`,
    JSON.stringify({
      registeredMemberCount: actualMembers.length,
      catalogMemberCount: expectedMembers.length,
      summaryVerdict: memberSummary.response.verdict,
      summaryDocKeyMatch:
        memberSummary.response.result?.document.documentKey === mainFence.documentKeyId,
      schedulesVerdict: memberSchedules.response.verdict,
      schedulesError: memberSchedules.response.error ?? null,
      projectIndexVerdict: memberProjectIndex.response.verdict,
      projectIndexError: memberProjectIndex.response.error ?? null,
      legacyOpAttributeCount: memberCountProbe.response.result?.legacyOpAttributeCount,
      peRevitGlobalLoaded: memberCountProbe.response.result?.peRevitGlobalLoaded,
    }),
  );

  expect.soft(memberSchedules.response.result, "schedule catalog result").toBeTruthy();
  expect.soft(memberProjectIndex.response.result, "project index result").toBeTruthy();
  expect(memberCountProbe.response.verdict).toBe("ok");
  expect.soft(memberCountProbe.response.result, "retired operations").toMatchObject({
    legacyOpAttributeCount: 0,
    peRevitGlobalLoaded: false,
  });

  const liveFence = await liveFenceOf(p, mainFence);
  const tsSecret = "AcmeSecretHospital_999";
  const tsSource = `import { revit } from "@pe/revit";
const secret = "${tsSecret}";
export default async () => {
  const cs = await revit().runCsharp({
    mode: "read",
    source: 'using Autodesk.Revit.DB; using Pe.Revit.Operations; Result(new { title = doc.Title, codes = (ViewTemporary.Crop | ViewTemporary.Phase).Codes(), levels = new FilteredElementCollector(doc).OfClass(typeof(Level)).GetElementCount() });'
  });
  return { cs, secretLen: secret.length };
};`;

  const tsStarted1 = Date.now();
  const tsRes1 = await p.host.fetch("/runs", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      language: "ts",
      mode: "read",
      sessionId: p.revit.launchId,
      documentKey: p.doc.key,
      expectedFence: liveFence,
      source: tsSource,
    }),
  });
  const tsWall1 = Date.now() - tsStarted1;
  expect(tsRes1.status, await tsRes1.clone().text()).toBe(200);
  const tsRun1 = (await tsRes1.json()) as HostRunReceipt;

  const tsStarted2 = Date.now();
  const tsRes2 = await p.host.fetch("/runs", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      language: "ts",
      mode: "read",
      sessionId: p.revit.launchId,
      documentKey: p.doc.key,
      expectedFence: liveFence,
      source: `import { revit } from "@pe/revit";
export default async () => revit().runCsharp({
  mode: "read",
  source: 'using Autodesk.Revit.DB; Result(new { levels = new FilteredElementCollector(doc).OfClass(typeof(Level)).GetElementCount() });'
});`,
    }),
  });
  const tsWall2 = Date.now() - tsStarted2;
  expect(tsRes2.status, await tsRes2.clone().text()).toBe(200);
  const tsRun2 = (await tsRes2.json()) as HostRunReceipt;

  const detailRes = await p.host.fetch(`/runs/${tsRun1.runId}`, {
    headers: { accept: "application/json" },
  });
  expect(detailRes.status).toBe(200);
  const detail = (await detailRes.json()) as HostRunReceipt;

  const oldOps = await p.host.fetch("/ops", { headers: { accept: "application/json" } });
  const oldOpsPost = await p.host.fetch("/ops", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: "{}",
  });
  expect
    .soft(oldOps.headers.get("content-type") ?? "", "retired GET /ops")
    .not.toContain("application/json");
  expect.soft(oldOpsPost.status, "retired POST /ops").toBe(404);

  const peDbPath = findFileRecursive(p.home, "pe.db");
  expect(peDbPath).toBeTruthy();

  let persistedRunCount = 0;
  let persistedStepCount = 0;
  let receiptFactRow: Record<string, unknown> | undefined;
  let receiptFactCount = 0;
  let receiptContainsSecret = false;
  let dbRunStatus: unknown;

  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const db = new DatabaseSync(peDbPath!, { readOnly: true });
    try {
      const runRows = db
        .prepare("SELECT id, status, receipt_json FROM run WHERE id = ?")
        .all(tsRun1.runId) as Record<string, unknown>[];
      const stepRows = db
        .prepare("SELECT request_id, run_id, method, state FROM run_step WHERE run_id = ?")
        .all(tsRun1.runId) as Record<string, unknown>[];
      const factRows = db
        .prepare("SELECT seq, kind, payload_json FROM host_fact WHERE kind = 'receipt'")
        .all() as Record<string, unknown>[];
      persistedRunCount = runRows.length;
      dbRunStatus = runRows[0]?.status;
      persistedStepCount = stepRows.length;
      receiptFactCount = factRows.length;
      receiptFactRow = factRows.find((row) => {
        try {
          const parsed = JSON.parse(String(row.payload_json)) as { id?: string };
          return parsed.id === tsRun1.runId;
        } catch {
          return false;
        }
      });
      receiptContainsSecret = JSON.stringify(factRows).includes(tsSecret);
    } finally {
      db.close();
    }
    if (receiptFactRow) break;
    await new Promise((r) => setTimeout(r, 100));
  }

  console.log(
    `[UNIFIED_TS_ROUNDTRIP_${label}]`,
    JSON.stringify({
      run1Id: tsRun1.runId,
      run1Status: tsRun1.status,
      run1Verdict: tsRun1.verdict,
      run1WallMs: tsWall1,
      run2WallMs: tsWall2,
      imports: tsRun1.imports,
      invokedCalls: tsRun1.invokedCalls,
      referencedSymbols: tsRun1.referencedSymbols ?? null,
      rawRevit: tsRun1.rawRevit ?? null,
      effectiveTier: tsRun1.effectiveTier ?? null,
      steps: detail.steps ?? null,
      peDbPath,
      persistedRunCount,
      dbRunStatus,
      persistedStepCount,
      receiptFactCount,
      hasRun1ReceiptFact: Boolean(receiptFactRow),
      run1ReceiptPayload: receiptFactRow ? JSON.parse(String(receiptFactRow.payload_json)) : null,
      receiptContainsSecret,
    }),
  );

  expect(tsRun1.status).toBe("succeeded");
  expect(tsRun1.verdict).toBe("ok");
  expect.soft(tsRun1.imports, "run imports").toContain("@pe/revit");
  expect.soft(tsRun1.invokedCalls, "run calls").toContain("runCsharp");
  expect.soft(tsRun1.rawRevit, "Host receipt preserves C# API calls").toEqual(collector);
  expect(tsRun2.status).toBe("succeeded");
  expect.soft(detail.steps, "run detail").toEqual([
    expect.objectContaining({
      requestId: `${tsRun1.runId}:1`,
      runId: tsRun1.runId,
      method: "runCsharp",
      state: "succeeded",
    }),
  ]);
  expect.soft(persistedRunCount, "persisted run").toBe(1);
  expect.soft(persistedStepCount, "persisted steps").toBe(1);
  expect.soft(receiptFactRow, "receipt fact").toBeTruthy();
  expect(receiptContainsSecret).toBe(false);

  const f2Fence = await liveFenceOf(p, mainFence);
  const f2Started = Date.now();
  const f2Res = await p.host.fetch("/runs", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      language: "ts",
      mode: "commit",
      sessionId: p.revit.launchId,
      documentKey: p.doc.key,
      expectedFence: f2Fence,
      input: { baselineName },
      source: `import { revit } from "@pe/revit";
export default async (input: { baselineName: string }) => {
  const s1 = await revit().runCsharp({
    mode: "commit",
    source: 'using Autodesk.Revit.DB; using (var tx = new Transaction(doc, "F2 step 1")) { tx.Start(); doc.ProjectInformation.Name = "__F2_STEP1__"; tx.Commit(); } Result(doc.ProjectInformation.Name);'
  });
  const s2 = await revit().runCsharp({
    mode: "commit",
    source: 'using Autodesk.Revit.DB; var before = doc.ProjectInformation.Name; using (var tx = new Transaction(doc, "F2 step 2")) { tx.Start(); doc.ProjectInformation.Name = "__F2_STEP2__"; tx.Commit(); } Result(new { before, after = doc.ProjectInformation.Name });'
  });
  const s3 = await revit().runCsharp({
    mode: "read",
    source: 'Result(doc.ProjectInformation.Name);'
  });
  const s4 = await revit().runCsharp({
    mode: "commit",
    input: { baseline: input.baselineName },
    source: 'using Autodesk.Revit.DB; using (var tx = new Transaction(doc, "F2 restore")) { tx.Start(); doc.ProjectInformation.Name = Arg<string>("baseline"); tx.Commit(); } Result(doc.ProjectInformation.Name);'
  });
  return { s1, s2, s3, s4 };
};`,
    }),
  });
  const f2WallMs = Date.now() - f2Started;
  expect(f2Res.status, await f2Res.clone().text()).toBe(200);
  const f2Run = (await f2Res.json()) as HostRunReceipt;
  const f2DetailRes = await p.host.fetch(`/runs/${f2Run.runId}`, {
    headers: { accept: "application/json" },
  });
  expect(f2DetailRes.status).toBe(200);
  const f2Detail = (await f2DetailRes.json()) as HostRunReceipt;
  const nameAfterF2 = await p.script<string>(`Result(doc.ProjectInformation.Name);`);
  console.log(
    `[UNIFIED_F2_MULTISTEP_${label}]`,
    JSON.stringify({
      runId: f2Run.runId,
      status: f2Run.status,
      verdict: f2Run.verdict,
      wallMs: f2WallMs,
      stepCount: f2Detail.steps?.length ?? 0,
      result: f2Run.result ?? null,
      error: f2Run.error ?? null,
      nameRestored: nameAfterF2 === baselineName,
    }),
  );
  expect(f2Run.status).toBe("succeeded");
  expect(f2Run.verdict).toBe("ok");
  expect.soft(f2Detail.steps?.length, "multi-step receipt").toBe(4);
  expect(nameAfterF2).toBe(baselineName);

  const otherPath = join(p.folder, `unified-preexisting-${label}.rvt`);
  const seeded = await peRun<boolean>(p, mainFence, {
    source: `using Autodesk.Revit.DB;
var d = app.Application.NewProjectDocument(UnitSystem.Imperial);
d.SaveAs(Arg<string>("path"));
d.Close(false);
Result(true);`,
    mode: "commit",
    allowIrreversible: true,
    input: { path: otherPath },
  });
  expect(seeded.response.verdict).toBe("ok");
  expect(seeded.response.result).toBe(true);
  const otherDoc = await p.open(otherPath);
  const otherShaBefore = sha256File(otherPath);

  const savePreexisting = await peRun<{ threw: boolean }>(p, mainFence, {
    source: `using System.Linq;
using Autodesk.Revit.DB;
var other = app.Application.Documents.Cast<Document>().Single(d => !d.IsLinked && string.Equals(d.PathName, Arg<string>("otherPath"), System.StringComparison.OrdinalIgnoreCase));
try {
    other.Save();
    Result(new { threw = false });
} catch (System.Exception) {
    Result(new { threw = true });
}`,
    mode: "commit",
    allowIrreversible: false,
    input: { otherPath },
  });
  console.log(
    `[UNIFIED_PREEXISTING_SAVE_${label}]`,
    JSON.stringify({
      verdict: savePreexisting.response.verdict,
      error: savePreexisting.response.error ?? null,
      blocked: savePreexisting.response.envelope?.blockedIrreversibleEvents ?? null,
      shaUnchanged: sha256File(otherPath) === otherShaBefore,
    }),
  );
  expect(sha256File(otherPath)).toBe(otherShaBefore);
  expect(savePreexisting.response.verdict).toBe("failed");
  expect
    .soft(savePreexisting.response.error?.code, "pre-existing document save")
    .toBe("IRREVERSIBLE_EVENT_BLOCKED");

  const closePreexisting = await peRun<{
    readonly threw: boolean;
    readonly closed?: boolean;
    readonly type?: string | null;
    readonly message?: string | null;
  }>(p, mainFence, {
    source: `using System.Linq;
using Autodesk.Revit.DB;
var other = app.Application.Documents.Cast<Document>().Single(d => !d.IsLinked && string.Equals(d.PathName, Arg<string>("otherPath"), System.StringComparison.OrdinalIgnoreCase));
try {
    var closed = other.Close(false);
    Result(new { threw = false, closed, type = (string?)null, message = (string?)null });
} catch (System.Exception ex) {
    Result(new { threw = true, closed = false, type = ex.GetType().FullName, message = ex.Message });
}`,
    mode: "commit",
    allowIrreversible: false,
    input: { otherPath },
  });
  const otherStillOpen = (await p.revit.client.listDocs(p.signal)).documents.some(
    (d) => d.fence.openIncarnationId === otherDoc.doc.fence.openIncarnationId,
  );
  console.log(
    `[UNIFIED_PREEXISTING_CLOSE_${label}]`,
    JSON.stringify({
      verdict: closePreexisting.response.verdict,
      error: closePreexisting.response.error ?? null,
      blocked: closePreexisting.response.envelope?.blockedIrreversibleEvents ?? null,
      scriptResult: closePreexisting.response.result ?? null,
      otherStillOpen,
    }),
  );

  expect(
    otherStillOpen,
    "Pre-existing open document was closed despite allowIrreversible:false",
  ).toBe(true);
  expect(closePreexisting.response.verdict).toBe("failed");
  expect
    .soft(closePreexisting.response.error?.code, "pre-existing document close")
    .toBe("IRREVERSIBLE_EVENT_BLOCKED");
  expect(closePreexisting.response.envelope?.blockedIrreversibleEvents.length).toBeGreaterThan(0);
}

test(
  "Unified Cut 1+2A+2B+2C+3A Revit 2026 (net8.0): B006, B007, EditFamily vs preexisting close, PE_TX_DISPOSAL, members, warm TS->C#->SQLite",
  withRevit(want2026, async (p) => {
    await runUnifiedSuite(p, "R26");
  }),
);

test(
  "Unified Cut 1+2A+2B+2C+3A Revit 2024 (net48): B006, B007, EditFamily vs preexisting close, PE_TX_DISPOSAL, members, warm TS->C#->SQLite",
  withRevit(want2024, async (p) => {
    await runUnifiedSuite(p, "R24");
  }),
);

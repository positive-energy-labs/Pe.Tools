import { hostOpCatalog } from "@pe/host-contracts/catalog";
import { RevitAgentRpcError } from "@positive-energy/sdk-client/client";
import type {
  GenerationReloadResult,
  JsonObject,
  OpenFence,
  OpEnvelope,
} from "@positive-energy/sdk-client/protocol";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, win32 } from "node:path";
import { expect, test } from "vite-plus/test";
import { checkout } from "./src/prepare.ts";
import { withRevit, type Proof } from "./src/with-revit.ts";

const want2026 = { year: 2026, model: "snowdon-26" } as const;
const R24_SAMPLE =
  "C:\\Program Files\\Autodesk\\Revit 2024\\Samples\\Snowdon Towers Sample Site.rvt";
const want2024 = { year: 2024, model: R24_SAMPLE } as const;

interface RunError {
  readonly code: string;
  readonly message: string;
  readonly retryable?: boolean;
}

interface RunIrreversibleGuardEvent {
  readonly eventName: string;
  readonly documentTitle?: string | null;
  readonly cancellable: boolean;
  readonly cancelled: boolean;
  readonly error?: string | null;
}

interface RunRollbackResidue {
  readonly elementId: number;
  readonly uniqueId?: string | null;
  readonly kind: string;
  readonly detail: string;
}

interface RunEnvelopeDiagnostics {
  readonly mode: string;
  readonly outerTransactionGroupOpened: boolean;
  readonly outerTransactionGroupSkipped: boolean;
  readonly skipReason?: string | null;
  readonly assimilated?: boolean | null;
  readonly rolledBack?: boolean | null;
  readonly recoveryUncertain: boolean;
  readonly postRollbackRestored?: boolean | null;
  readonly postRollbackChecks: readonly string[];
  readonly postRollbackResidue: readonly RunRollbackResidue[];
  readonly readModeMutationBlocked: boolean;
  readonly irreversibleGuardAttached: boolean;
  readonly blockedIrreversibleEvents: readonly RunIrreversibleGuardEvent[];
}

interface RunArtifactHandle {
  readonly artifactPath: string;
  readonly sha256: string;
  readonly bytes: number;
}

interface WriteReceipt {
  readonly kept: boolean | null;
  readonly summary: string;
  readonly undo?: string | null;
  readonly transactions: readonly string[];
  readonly added: { readonly total: number };
  readonly modified: { readonly total: number };
  readonly deleted: { readonly total: number };
}

interface RunResponse<T = unknown> {
  readonly runId: string;
  readonly verdict: "ok" | "refused" | "failed" | "cancelled" | "timed_out";
  readonly mode: "read" | "preview" | "commit";
  readonly result?: T;
  readonly resultArtifact?: RunArtifactHandle | null;
  readonly output?: string | null;
  readonly envelope?: RunEnvelopeDiagnostics | null;
  readonly changes?: WriteReceipt | null;
  readonly error?: RunError | null;
}

interface DocProbe {
  readonly name: string;
  readonly isModified: boolean;
  readonly isModifiable: boolean;
  readonly versionGuid: string;
  readonly materialCount: number;
  readonly targetExists: boolean;
  readonly targetName: string | null;
}

const sha256File = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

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

function unwrapRunResponse<T>(envelope: OpEnvelope): RunResponse<T> {
  const payload: unknown = envelope.result;
  if (!isRunResponse(payload)) {
    throw Error(`Unexpected RunResponse shape in OpEnvelope: ${JSON.stringify(envelope)}`);
  }
  expect(payload.envelope?.recoveryUncertain, payload.runId).not.toBe(true);
  return {
    ...payload,
    result: payload.result as T,
  };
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

interface PeRunBody {
  readonly source?: string;
  readonly member?: string;
  readonly input?: JsonObject;
  readonly mode?: "read" | "preview" | "commit";
  readonly allowIrreversible?: boolean;
  readonly optIn?: readonly string[];
  readonly workspace?: {
    readonly workspaceKey?: string;
    readonly sourceName?: string;
    readonly timeoutSeconds?: number;
    readonly suppressDialogs?: boolean;
    readonly useWarmCache?: boolean;
  };
}

async function peRunEnvelope(
  p: Proof,
  fence: OpenFence | null,
  body: PeRunBody,
  options: { readonly keepExactFence?: boolean } = {},
): Promise<{ readonly envelope: OpEnvelope; readonly wallMs: number }> {
  const expectedFence =
    fence === null ? undefined : options.keepExactFence ? fence : await liveFenceOf(p, fence);
  const input: JsonObject = {};
  if (body.source !== undefined) input.source = body.source;
  if (body.member !== undefined) input.member = body.member;
  if (body.input !== undefined) input.input = body.input;
  if (body.mode !== undefined) input.mode = body.mode;
  if (body.allowIrreversible !== undefined) input.allowIrreversible = body.allowIrreversible;
  if (body.optIn !== undefined) input.optIn = [...body.optIn];
  if (body.workspace !== undefined) input.workspace = body.workspace as JsonObject;

  const started = Date.now();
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
    if (err instanceof RevitAgentRpcError && err.opEnvelope) {
      envelope = err.opEnvelope;
    } else {
      throw err;
    }
  }
  return { envelope, wallMs: Date.now() - started };
}

async function peRun<T = unknown>(
  p: Proof,
  fence: OpenFence | null,
  body: PeRunBody,
  options: { readonly keepExactFence?: boolean } = {},
): Promise<{
  readonly envelope: OpEnvelope;
  readonly response: RunResponse<T>;
  readonly wallMs: number;
}> {
  const { envelope, wallMs } = await peRunEnvelope(p, fence, body, options);
  return { envelope, response: unwrapRunResponse<T>(envelope), wallMs };
}

const INDEPENDENT_PROBE = `using System.Linq;
using Autodesk.Revit.DB;
var targetId = Arg<long>("targetId");
var elem = targetId > 0 ? doc.GetElement(new ElementId(targetId)) : null;
using var ver = Document.GetDocumentVersion(doc);
Result(new {
    name = doc.ProjectInformation.Name,
    isModified = doc.IsModified,
    isModifiable = doc.IsModifiable,
    versionGuid = ver.VersionGUID.ToString(),
    materialCount = new FilteredElementCollector(doc).OfClass(typeof(Material)).GetElementCount(),
    targetExists = elem != null,
    targetName = elem?.Name
});`;

async function probeViaHost(p: Proof, targetId = 0): Promise<DocProbe> {
  return p.script<DocProbe>(INDEPENDENT_PROBE, { input: { targetId } });
}

const SEED_EXTRA_MODELS = `using System.IO;
using Autodesk.Revit.DB;
var plainPath = Arg<string>("plainPath");
var centralPath = Arg<string>("centralPath");
var localPath = Arg<string>("localPath");

var plain = app.Application.NewProjectDocument(UnitSystem.Imperial);
plain.SaveAs(plainPath);
plain.Close(false);

var central = app.Application.NewProjectDocument(UnitSystem.Imperial);
central.EnableWorksharing("Shared Levels and Grids", "Workset1");
var wsSave = new SaveAsOptions();
wsSave.SetWorksharingOptions(new WorksharingSaveAsOptions { SaveAsCentral = true });
central.SaveAs(centralPath, wsSave);
central.Close(false);

WorksharingUtils.CreateNewLocal(
    ModelPathUtils.ConvertUserVisiblePathToModelPath(centralPath),
    ModelPathUtils.ConvertUserVisiblePathToModelPath(localPath)
);
Result(true);`;

async function runCorePeRunSuite(p: Proof, label: string) {
  const mainFence = p.doc.fence;
  const baseline = await probeViaHost(p);

  for (const mode of ["commit", "preview"] as const) {
    const { response } = await peRun(p, null, { source: `Result("should-refuse");`, mode });
    expect(response.verdict, mode).toBe("refused");
    expect.soft(response.error?.code, `${mode} without a fence`).toBe("FENCE_REQUIRED");
  }

  const staleFence: OpenFence = {
    ...mainFence,
    openIncarnationId: "stale-incarnation-id",
    openSequence: 999999,
  };
  const staleCommit = await peRunEnvelope(
    p,
    staleFence,
    { source: `Result("should-refuse");`, mode: "commit" },
    { keepExactFence: true },
  );
  expect(staleCommit.envelope.verdict).toBe("rejected");
  expect.soft(staleCommit.envelope.error?.code, "stale fence").toBe("DOC_FENCE_MISMATCH");

  for (const mode of ["read", "preview"] as const) {
    const { response } = await peRun(p, mainFence, {
      source: `Result(1);`,
      mode,
      allowIrreversible: true,
    });
    expect(response.verdict, mode).toBe("refused");
    expect
      .soft(response.error?.code, `irreversible ${mode}`)
      .toBe("ALLOW_IRREVERSIBLE_REQUIRES_COMMIT");
  }

  const bound = await peRun<{ keys: string[] }>(p, null, {
    member: "cs:Pe.Shared.HostContracts.Run.CsMemberRegistry.Describe",
    mode: "read",
    input: {},
  });
  expect
    .soft(bound.response.result?.keys.toSorted(), "registered members")
    .toEqual(hostOpCatalog.flatMap((row) => (row.member ? [row.member] : [])).toSorted());
  const summary = await peRun<{ document: { documentKey: string } }>(p, mainFence, {
    member:
      "cs:Pe.Revit.Global.Services.Host.RevitDataRequestService.GetRevitAgentContextSummaryCore",
    mode: "read",
    input: {},
  });
  expect(summary.response.result?.document.documentKey).toBe(mainFence.documentKeyId);

  const unknownMember = await peRun(p, mainFence, {
    member: "cs:Pe.Nonexistent.Fake.Method",
    mode: "read",
  });
  expect(unknownMember.response?.verdict).toBe("refused");
  expect.soft(unknownMember.response?.error?.code, "unknown member").toBe("MEMBER_NOT_FOUND");

  const readOk = await peRun<{ name: string; count: number }>(p, mainFence, {
    source: `using Autodesk.Revit.DB;
Result(new {
    name = doc.ProjectInformation.Name,
    count = new FilteredElementCollector(doc).OfClass(typeof(Material)).GetElementCount()
});`,
    mode: "read",
  });
  expect(readOk.response.verdict).toBe("ok");
  expect(readOk.response.result).toEqual({
    name: baseline.name,
    count: baseline.materialCount,
  });
  expect(readOk.response.envelope?.outerTransactionGroupOpened).toBe(true);
  expect(readOk.response.envelope?.rolledBack).toBe(true);
  expect(readOk.response.envelope?.readModeMutationBlocked).toBe(false);
  expect(readOk.response.envelope?.irreversibleGuardAttached).toBe(true);

  const readWriteAttempt = await peRun<{ createdId: number }>(p, mainFence, {
    source: `using Autodesk.Revit.DB;
long createdId = 0;
using (var tx = new Transaction(doc, "Adversarial write in read mode")) {
    tx.Start();
    doc.ProjectInformation.Name = "__READ_MODE_LEAK__";
    var mat = Material.Create(doc, "PeRun_ReadLeak_" + System.Guid.NewGuid().ToString("N"));
    createdId = mat.Value;
    tx.Commit();
}
Result(new { createdId });`,
    mode: "read",
  });
  expect(readWriteAttempt.response.verdict).toBe("failed");
  expect
    .soft(readWriteAttempt.response.error?.code, "write in read mode")
    .toBe("READ_MODE_MUTATION_BLOCKED");
  expect(readWriteAttempt.response.envelope?.readModeMutationBlocked).toBe(true);
  expect(readWriteAttempt.response.envelope?.rolledBack).toBe(true);
  expect(readWriteAttempt.response.changes?.kept).toBe(false);

  const afterReadLeakAttempt = await probeViaHost(p);
  expect(afterReadLeakAttempt.name).toBe(baseline.name);
  expect(afterReadLeakAttempt.materialCount).toBe(baseline.materialCount);
  expect(afterReadLeakAttempt.isModifiable).toBe(false);
  expect(afterReadLeakAttempt.isModified).toBe(baseline.isModified);

  const previewRun = await peRun<{ duringName: string; createdId: number }>(p, mainFence, {
    source: `using Autodesk.Revit.DB;
long createdId = 0;
string duringName = "";
using (var tx = new Transaction(doc, "Preview mutation")) {
    tx.Start();
    doc.ProjectInformation.Name = "__PREVIEW_MUTATED__";
    var mat = Material.Create(doc, "PeRun_PreviewTemp_" + System.Guid.NewGuid().ToString("N"));
    createdId = mat.Value;
    doc.Regenerate();
    tx.Commit();
    duringName = doc.ProjectInformation.Name;
}
Result(new { duringName, createdId });`,
    mode: "preview",
  });
  expect(previewRun.response.verdict).toBe("ok");
  expect(previewRun.response.result?.duringName).toBe("__PREVIEW_MUTATED__");
  expect(previewRun.response.result?.createdId).toBeGreaterThan(0);
  expect(previewRun.response.envelope?.outerTransactionGroupOpened).toBe(true);
  expect(previewRun.response.envelope?.rolledBack).toBe(true);
  expect(previewRun.response.envelope?.postRollbackRestored).toBe(true);
  expect(previewRun.response.envelope?.postRollbackChecks).toEqual([
    "rollback-status",
    "document-not-modifiable",
    "document-dirty-state",
    "added-absent",
    "deleted-present",
  ]);
  expect(previewRun.response.envelope?.postRollbackResidue).toEqual([]);
  expect(previewRun.response.changes?.kept).toBe(false);

  const afterPreview = await probeViaHost(p, previewRun.response.result!.createdId);
  expect(afterPreview.name).toBe(baseline.name);
  expect(afterPreview.materialCount).toBe(baseline.materialCount);
  expect(afterPreview.targetExists).toBe(false);
  expect(afterPreview.isModifiable).toBe(false);
  expect(afterPreview.isModified).toBe(baseline.isModified);

  const committedName = `PeRun_Committed_${label}`;
  const committedMatName = `PeRun_Mat_${label}_${Date.now()}`;
  const commitRun = await peRun<{ createdId: number; name: string }>(p, mainFence, {
    source: `using Autodesk.Revit.DB;
long createdId = 0;
using (var tx = new Transaction(doc, "Commit edit")) {
    tx.Start();
    doc.ProjectInformation.Name = Arg<string>("newName");
    var mat = Material.Create(doc, Arg<string>("matName"));
    createdId = mat.Value;
    doc.Regenerate();
    tx.Commit();
}
Result(new { createdId, name = doc.ProjectInformation.Name });`,
    mode: "commit",
    input: { newName: committedName, matName: committedMatName },
  });
  expect(commitRun.response.verdict).toBe("ok");
  expect(commitRun.response.result?.name).toBe(committedName);
  expect(commitRun.response.envelope?.outerTransactionGroupOpened).toBe(true);
  expect(commitRun.response.envelope?.assimilated).toBe(true);
  expect(commitRun.response.changes?.kept).toBe(true);

  const committedId = commitRun.response.result!.createdId;
  const afterCommit = await probeViaHost(p, committedId);
  expect(afterCommit.name).toBe(committedName);
  expect(afterCommit.targetExists).toBe(true);
  expect(afterCommit.targetName).toBe(committedMatName);
  expect(afterCommit.materialCount).toBe(baseline.materialCount + 1);

  const previewDelete = await peRun<{ deletedCount: number }>(p, mainFence, {
    source: `using Autodesk.Revit.DB;
var id = new ElementId(Arg<long>("deleteId"));
int deletedCount = 0;
using (var tx = new Transaction(doc, "Preview delete")) {
    tx.Start();
    deletedCount = doc.Delete(id).Count;
    doc.Regenerate();
    tx.Commit();
}
Result(new { deletedCount });`,
    mode: "preview",
    input: { deleteId: committedId },
  });
  expect(previewDelete.response.verdict).toBe("ok");
  expect(previewDelete.response.result?.deletedCount).toBeGreaterThan(0);
  expect(previewDelete.response.envelope?.postRollbackRestored).toBe(true);
  expect(previewDelete.response.envelope?.postRollbackResidue).toEqual([]);
  const afterPreviewDelete = await probeViaHost(p, committedId);
  expect(afterPreviewDelete.targetExists).toBe(true);
  expect(afterPreviewDelete.targetName).toBe(committedMatName);

  const spillProbe = await peRun(p, mainFence, {
    source: `Result(new { payload = new string('X', 1_150_000) });`,
    mode: "read",
  });
  console.log(
    `[PE_RUN_SPILL_${label}]`,
    JSON.stringify({
      verdict: spillProbe.response.verdict,
      error: spillProbe.response.error,
      hasArtifact: Boolean(spillProbe.response.resultArtifact),
      artifact: spillProbe.response.resultArtifact ?? null,
    }),
  );

  const plainPath = join(p.folder, `guard-plain-${label}.rvt`);
  const centralPath = join(p.folder, `ws-central-${label}.rvt`);
  const localPath = join(p.folder, `ws-local-${label}.rvt`);
  const seeded = await peRun<boolean>(p, mainFence, {
    source: SEED_EXTRA_MODELS,
    mode: "commit",
    allowIrreversible: true,
    input: { plainPath, centralPath, localPath },
  });
  expect(seeded.response.result).toBe(true);

  const otherDoc = await p.open(plainPath);
  const wsLocalDoc = await p.open(localPath);

  const wsPreviewRefusal = await peRun(p, wsLocalDoc.doc.fence, {
    source: `Result("should-refuse-workshared-preview");`,
    mode: "preview",
  });
  expect(wsPreviewRefusal.response.verdict).toBe("refused");
  expect
    .soft(wsPreviewRefusal.response.error?.code, "workshared preview")
    .toBe("PREVIEW_WORKSHARED_ATTACHED");
  expect
    .soft(wsPreviewRefusal.response.error?.message, "workshared preview guidance")
    .toContain("detached-discard-worksets");

  const dirtyOther = await peRun(p, otherDoc.doc.fence, {
    source: `using Autodesk.Revit.DB;
using (var tx = new Transaction(doc, "Dirty other")) {
    tx.Start();
    doc.ProjectInformation.Name = "DirtyOther";
    tx.Commit();
}
Result(doc.IsModified);`,
    mode: "commit",
  });
  expect(dirtyOther.response.verdict).toBe("ok");

  const otherShaBefore = sha256File(plainPath);
  const secondarySaveGuard = await peRun(p, mainFence, {
    source: `using System.Linq;
using Autodesk.Revit.DB;
using (var tx = new Transaction(doc, "Should rollback when secondary save blocked")) {
    tx.Start();
    doc.ProjectInformation.Name = "__MUST_ROLLBACK_ON_GUARD__";
    tx.Commit();
}
var other = app.Application.Documents.Cast<Document>().Single(d => !d.IsLinked && string.Equals(d.PathName, Arg<string>("otherPath"), System.StringComparison.OrdinalIgnoreCase));
try {
    other.Save();
    Result(new { threw = false, type = (string?)null });
} catch (System.Exception ex) {
    Result(new { threw = true, type = ex.GetType().FullName, message = ex.Message });
}`,
    mode: "commit",
    allowIrreversible: false,
    input: { otherPath: plainPath },
  });
  const otherShaAfterSave = sha256File(plainPath);
  const afterSecondarySave = await probeViaHost(p, committedId);
  expect(otherShaAfterSave).toBe(otherShaBefore);
  expect(secondarySaveGuard.response.verdict).toBe("failed");
  expect
    .soft(secondarySaveGuard.response.error?.code, "secondary save guard")
    .toBe("IRREVERSIBLE_EVENT_BLOCKED");
  expect(secondarySaveGuard.response.envelope?.blockedIrreversibleEvents.length).toBeGreaterThan(0);
  expect(secondarySaveGuard.response.envelope?.rolledBack).toBe(true);
  expect(afterSecondarySave.name).toBe(committedName);

  const secondaryCloseGuard = await peRun(p, mainFence, {
    source: `using System.Linq;
using Autodesk.Revit.DB;
var other = app.Application.Documents.Cast<Document>().Single(d => !d.IsLinked && string.Equals(d.PathName, Arg<string>("otherPath"), System.StringComparison.OrdinalIgnoreCase));
try {
    var closed = other.Close(false);
    Result(new { threw = false, closed });
} catch (System.Exception ex) {
    Result(new { threw = true, type = ex.GetType().FullName, message = ex.Message });
}`,
    mode: "commit",
    allowIrreversible: false,
    input: { otherPath: plainPath },
  });
  const otherStillOpenAfterSecondaryClose = (
    await p.revit.client.listDocs(p.signal)
  ).documents.some((d) => d.fence.openIncarnationId === otherDoc.doc.fence.openIncarnationId);
  expect(otherStillOpenAfterSecondaryClose).toBe(true);
  expect(secondaryCloseGuard.response.verdict).toBe("failed");
  expect
    .soft(secondaryCloseGuard.response.error?.code, "secondary close guard")
    .toBe("IRREVERSIBLE_EVENT_BLOCKED");
  expect(secondaryCloseGuard.response.envelope?.blockedIrreversibleEvents.length).toBeGreaterThan(
    0,
  );

  const primarySaveGuard = await peRun<{
    readonly threw: boolean;
    readonly type: string | null;
    readonly message?: string;
  }>(p, otherDoc.doc.fence, {
    source: `try {
    doc.Save();
    Result(new { threw = false, type = (string?)null });
} catch (System.Exception ex) {
    Result(new { threw = true, type = ex.GetType().FullName, message = ex.Message });
}`,
    mode: "commit",
    allowIrreversible: false,
  });
  const otherShaAfterPrimarySave = sha256File(plainPath);
  expect(otherShaAfterPrimarySave).toBe(otherShaBefore);
  expect(primarySaveGuard.response.result?.threw).toBe(true);
  expect
    .soft(primarySaveGuard.response.result?.type, "primary save guard")
    .toBe("Autodesk.Revit.Exceptions.InvalidOperationException");

  const primaryCloseGuard = await peRun<{
    readonly threw: boolean;
    readonly type: string | null;
    readonly message?: string;
  }>(p, otherDoc.doc.fence, {
    source: `try {
    var closed = doc.Close(false);
    Result(new { threw = false, closed, type = (string?)null });
} catch (System.Exception ex) {
    Result(new { threw = true, type = ex.GetType().FullName, message = ex.Message });
}`,
    mode: "commit",
    allowIrreversible: false,
  });
  const otherStillOpenAfterPrimaryClose = (await p.revit.client.listDocs(p.signal)).documents.some(
    (d) => d.fence.openIncarnationId === otherDoc.doc.fence.openIncarnationId,
  );
  expect(otherStillOpenAfterPrimaryClose).toBe(true);
  expect(primaryCloseGuard.response.result?.threw).toBe(true);
  expect
    .soft(primaryCloseGuard.response.result?.type, "primary close guard")
    .toBe("Autodesk.Revit.Exceptions.InvalidOperationException");

  const primarySaveUncaught = await peRun(p, otherDoc.doc.fence, {
    source: `using Autodesk.Revit.DB;
using (var tx = new Transaction(doc, "Must rollback on primary save throw")) {
    tx.Start();
    doc.ProjectInformation.Name = "__MUST_ROLLBACK_PRIMARY_SAVE__";
    tx.Commit();
}
doc.Save();
Result(true);`,
    mode: "commit",
    allowIrreversible: false,
  });
  const otherShaAfterUncaughtSave = sha256File(plainPath);
  const otherNameAfterUncaughtSave = await otherDoc.script<string>(
    `Result(doc.ProjectInformation.Name);`,
  );
  expect(otherShaAfterUncaughtSave).toBe(otherShaBefore);
  expect(primarySaveUncaught.response.verdict).toBe("failed");
  expect(primarySaveUncaught.response.changes?.kept).toBe(false);
  expect(otherNameAfterUncaughtSave).toBe("DirtyOther");

  console.log(
    `[PE_RUN_GUARDS_${label}]`,
    JSON.stringify({
      secondarySave: {
        verdict: secondarySaveGuard.response.verdict,
        error: secondarySaveGuard.response.error,
        blocked: secondarySaveGuard.response.envelope?.blockedIrreversibleEvents,
        rolledBack: secondarySaveGuard.response.envelope?.rolledBack,
        diskChanged: otherShaAfterSave !== otherShaBefore,
        mainDocRestored: afterSecondarySave.name === committedName,
      },
      secondaryClose: {
        verdict: secondaryCloseGuard.response.verdict,
        error: secondaryCloseGuard.response.error,
        blocked: secondaryCloseGuard.response.envelope?.blockedIrreversibleEvents,
        stillOpen: otherStillOpenAfterSecondaryClose,
      },
      primarySave: {
        verdict: primarySaveGuard.response.verdict,
        error: primarySaveGuard.response.error,
        result: primarySaveGuard.response.result,
        blocked: primarySaveGuard.response.envelope?.blockedIrreversibleEvents,
        diskChanged: otherShaAfterPrimarySave !== otherShaBefore,
      },
      primaryClose: {
        verdict: primaryCloseGuard.response.verdict,
        error: primaryCloseGuard.response.error,
        result: primaryCloseGuard.response.result,
        blocked: primaryCloseGuard.response.envelope?.blockedIrreversibleEvents,
        stillOpen: otherStillOpenAfterPrimaryClose,
      },
      primarySaveUncaught: {
        verdict: primarySaveUncaught.response.verdict,
        error: primarySaveUncaught.response.error,
        envelopePresent: Boolean(primarySaveUncaught.response.envelope),
        rolledBack: primarySaveUncaught.response.envelope?.rolledBack ?? null,
        changesKept: primarySaveUncaught.response.changes?.kept ?? null,
        otherNameRestored: otherNameAfterUncaughtSave === "DirtyOther",
        diskChanged: otherShaAfterUncaughtSave !== otherShaBefore,
      },
    }),
  );

  const uncachedRun = await peRun<{ tag: string }>(p, mainFence, {
    source: `using Pe.Revit.Operations;
Result(new { tag = "uncached", codes = (ViewTemporary.Crop | ViewTemporary.Phase).Codes() });`,
    mode: "read",
    workspace: { useWarmCache: false },
  });
  expect(uncachedRun.response.verdict).toBe("ok");

  await peRun(p, mainFence, {
    source: `Pe.Revit.Scripting.Execution.ScriptAssemblyLoadService.ClearCaches(); Result(true);`,
    mode: "read",
    workspace: { useWarmCache: false },
  });

  const coldCachedRun = await peRun<{ tag: string; codes: string[] }>(p, mainFence, {
    source: `using Pe.Revit.Operations;
Result(new { tag = "cold-1", codes = (ViewTemporary.Crop | ViewTemporary.Phase).Codes() });`,
    mode: "read",
    workspace: { useWarmCache: true },
  });
  expect(coldCachedRun.response.verdict).toBe("ok");

  const warmCachedRun1 = await peRun<{ tag: string; codes: string[] }>(p, mainFence, {
    source: `using Pe.Revit.Operations;
Result(new { tag = "warm-1", codes = (ViewTemporary.ScopeBox | ViewTemporary.PhaseFilter).Codes() });`,
    mode: "read",
    workspace: { useWarmCache: true },
  });
  expect(warmCachedRun1.response.verdict).toBe("ok");
  expect
    .soft(warmCachedRun1.response.result?.codes, "warm cache codes")
    .toEqual(["scopeBox", "phaseFilter"]);

  const warmCachedRun2 = await peRun<{ tag: string; count: number }>(p, mainFence, {
    source: `using Autodesk.Revit.DB;
Result(new { tag = "warm-2", count = new FilteredElementCollector(doc).OfClass(typeof(Level)).GetElementCount() });`,
    mode: "read",
    workspace: { useWarmCache: true },
  });
  expect(warmCachedRun2.response.verdict).toBe("ok");

  console.log(
    `[PE_RUN_CACHE_${label}]`,
    JSON.stringify({
      uncachedMs: uncachedRun.wallMs,
      coldCachedMs: coldCachedRun.wallMs,
      warmCached1Ms: warmCachedRun1.wallMs,
      warmCached2Ms: warmCachedRun2.wallMs,
    }),
  );

  expect.soft(warmCachedRun1.wallMs, "first warm cache hit").toBeLessThan(coldCachedRun.wallMs);
  expect.soft(warmCachedRun2.wallMs, "second warm cache hit").toBeLessThan(coldCachedRun.wallMs);

  return {
    uncachedMs: uncachedRun.wallMs,
    coldCachedMs: coldCachedRun.wallMs,
    warmCached1Ms: warmCachedRun1.wallMs,
    warmCached2Ms: warmCachedRun2.wallMs,
  };
}

test(
  "Revit 2026 (net8.0): pe.run enforces read/preview/commit, irreversible guards, fences, and 3-context warm cache across hot-reload",
  withRevit(want2026, async (p) => {
    const preReloadTiming = await runCorePeRunSuite(p, "R26");

    const genBefore = await p.revit.client.getGenerationStatus(p.signal);
    const alcProbeSource = (runIndex: number) => `using System.Runtime.Loader;
using Pe.Revit.Operations;
var scriptingAlc = AssemblyLoadContext.GetLoadContext(typeof(PeScriptContainer).Assembly);
var peRevitAlc = AssemblyLoadContext.GetLoadContext(typeof(OperationMonitor).Assembly);
Result(new {
    runIndex = ${runIndex},
    scriptingAlcName = scriptingAlc?.Name,
    scriptingAlcCollectible = scriptingAlc?.IsCollectible,
    peRevitAlcName = peRevitAlc?.Name,
    scriptingMvid = typeof(PeScriptContainer).Assembly.ManifestModule.ModuleVersionId.ToString(),
    codes = (ViewTemporary.Crop | ViewTemporary.SheetFilter).Codes()
});`;

    const beforeReloadProbe = await peRun<{
      runIndex: number;
      scriptingAlcName: string;
      scriptingAlcCollectible: boolean;
      peRevitAlcName: string;
      scriptingMvid: string;
      codes: string[];
    }>(p, p.doc.fence, {
      source: alcProbeSource(1),
      mode: "read",
      workspace: { useWarmCache: true },
    });
    expect(beforeReloadProbe.response.verdict).toBe("ok");

    const genAssemblyPath = genBefore.loadedAssemblyPath!;
    const shellDir = win32.dirname(win32.dirname(genAssemblyPath));
    const reloadRaw = execFileSync(
      "dotnet",
      [
        "tool",
        "run",
        "pe-sdk",
        "--",
        "generation",
        "reload",
        "--launch",
        p.revit.launchId,
        "--product-id",
        "Pe.Tools",
        "--assembly",
        genAssemblyPath,
        "--shell",
        shellDir,
        "--hold",
        p.revit.match.hold.id,
        "--verify-retirement",
        "--drain-timeout-ms",
        "15000",
        "--revision",
        `pe-run-reload-${Date.now()}`,
        "--json",
      ],
      { cwd: checkout, encoding: "utf8", timeout: 120_000 },
    );
    const reloadResult = JSON.parse(reloadRaw) as GenerationReloadResult;
    const genAfter = await p.revit.client.getGenerationStatus(p.signal);

    expect(reloadResult.ok).toBe(true);
    expect(reloadResult.generation).toBeGreaterThan(reloadResult.previousGeneration);

    const postReloadCold = await peRun<{
      runIndex: number;
      scriptingAlcName: string;
      scriptingAlcCollectible: boolean;
      peRevitAlcName: string;
      scriptingMvid: string;
      codes: string[];
    }>(p, p.doc.fence, {
      source: alcProbeSource(2),
      mode: "read",
      workspace: { useWarmCache: true },
    });
    expect(postReloadCold.response.verdict).toBe("ok");
    expect
      .soft(postReloadCold.response.result?.codes, "cold reload codes")
      .toEqual(["crop", "sheetFilter"]);

    const postReloadWarm = await peRun<{
      runIndex: number;
      scriptingAlcName: string;
      scriptingAlcCollectible: boolean;
      peRevitAlcName: string;
      scriptingMvid: string;
      codes: string[];
    }>(p, p.doc.fence, {
      source: alcProbeSource(3),
      mode: "read",
      workspace: { useWarmCache: true },
    });
    expect(postReloadWarm.response.verdict).toBe("ok");
    expect
      .soft(postReloadWarm.response.result?.codes, "warm reload codes")
      .toEqual(["crop", "sheetFilter"]);

    const postReloadPreview = await peRun<{ duringName: string }>(p, p.doc.fence, {
      source: `using Autodesk.Revit.DB;
using (var tx = new Transaction(doc, "Post-reload preview")) {
    tx.Start();
    doc.ProjectInformation.Name = "__POST_RELOAD_PREVIEW__";
    doc.Regenerate();
    tx.Commit();
}
Result(new { duringName = doc.ProjectInformation.Name });`,
      mode: "preview",
      workspace: { useWarmCache: true },
    });
    expect(postReloadPreview.response.verdict).toBe("ok");
    expect(postReloadPreview.response.envelope?.postRollbackRestored).toBe(true);
    expect(postReloadPreview.response.envelope?.postRollbackResidue).toEqual([]);

    console.log(
      "[PE_RUN_HOT_RELOAD_R26]",
      JSON.stringify({
        preReloadTiming,
        previousGeneration: reloadResult.previousGeneration,
        generation: reloadResult.generation,
        retirementVerified: reloadResult.retirementVerified,
        oldAlcCollected: reloadResult.oldAlcCollected,
        genBeforeShadow: genBefore.shadowDirectory,
        genAfterShadow: genAfter.shadowDirectory,
        beforeAlc: beforeReloadProbe.response.result?.scriptingAlcName,
        afterAlc: postReloadCold.response.result?.scriptingAlcName,
        postReloadColdMs: postReloadCold.wallMs,
        postReloadWarmMs: postReloadWarm.wallMs,
      }),
    );

    expect.soft(postReloadWarm.wallMs, "warm reload cache hit").toBeLessThan(postReloadCold.wallMs);
  }),
);

test(
  "Revit 2024 (net48): pe.run enforces read/preview/commit, irreversible guards, fences, and warm cache",
  withRevit(want2024, async (p) => {
    await runCorePeRunSuite(p, "R24");
  }),
);

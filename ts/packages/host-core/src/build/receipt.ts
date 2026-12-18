/**
 * The one judge of a placement reply (Settled Decision #1, cutover Track 4). Revit performs the
 * checks and the rollback; the host decides only whether it can stand behind what Revit said about
 * the request it admitted. A reply it cannot is kept verbatim as an `incident`, never refused and
 * never dropped: the attempt happened, and what Revit claimed is evidence of that.
 */
import { sameGeneration, type BuildReceipt } from "@pe/host-contracts/agent";
import type { PlacementBuild } from "@pe/host-contracts/generated";

type Request = PlacementBuild.Req.Request;
type Native = PlacementBuild.Res.Response;
export type BuildBody = DistributiveOmit<BuildReceipt, "seq" | "recordedMs">;
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** One attempt as the dispatch admitted it: provenance, the request sent, Revit's decoded reply. */
export interface BuildAttempt {
  readonly receiptId: string;
  readonly actionReceiptId: string | null;
  readonly document: BuildReceipt["document"];
  readonly observationId: BuildReceipt["observationId"];
  readonly alternative: BuildReceipt["alternative"];
  readonly rehearsalRunId: string | null;
  readonly request: Request;
  readonly native: Native;
}

const ids = (values: ReadonlyArray<number>) =>
  [...new Set(values)].sort((a, b) => a - b).join(", ") || "none";

/** What the reply says about the admitted request, the document and itself. */
function bindingReasons({ document, request, native }: BuildAttempt): string[] {
  const reasons: string[] = [];
  const check = native.targetRecheck;
  if (native.documentKey !== document || check.documentKey !== document)
    reasons.push(
      `Revit answered for document ${native.documentKey}, not the admitted ${document}.`,
    );
  if (native.action !== request.action || native.mode !== request.mode)
    reasons.push(
      `Revit answered ${native.mode} ${native.action}, not the admitted ${request.mode} ${request.action}.`,
    );
  if (native.residueCount !== 0)
    reasons.push(`Revit reported ${native.residueCount} residue element(s) left by the attempt.`);
  if (native.placedElementIds.length !== native.placedUniqueIds.length)
    reasons.push(
      `Revit reported ${native.placedElementIds.length} placed element ids and ${native.placedUniqueIds.length} unique ids: unpaired identities.`,
    );
  if (native.state === "refused") return reasons;
  // A pinned generation is the draft Revit's checks read before any change, for every action; a
  // refusal may report the live one. Only a replacing action (a Solve, or an automatic conversion
  // that solves an intent) leaves a new draft; every other action leaves the pinned one.
  if (request.expectedGeneration != null) {
    const replacing =
      request.action === "solve" ||
      (request.action === "convert" && request.mode === "automatic" && request.intentJson != null);
    if (!sameGeneration(native.checkedGeneration, request.expectedGeneration))
      reasons.push(
        `Revit checked draft generation ${native.checkedGeneration ?? "none"}, not the admitted ${request.expectedGeneration}.`,
      );
    if (
      replacing
        ? native.generation == null
        : !sameGeneration(native.generation, request.expectedGeneration)
    )
      reasons.push(
        replacing
          ? "Revit replaced the pinned draft without naming the generation it made."
          : `Revit reported draft generation ${native.generation ?? "none"}, not the admitted ${request.expectedGeneration}.`,
      );
  }
  if (!check.passed || !check.documentMatched)
    reasons.push("Placement did not pass the live document recheck.");
  if (!check.levelResolved) reasons.push("The recheck passed without resolving the level.");
  if (request.action !== "keep") {
    if (!check.systemResolved) reasons.push("The recheck passed without resolving the system.");
    if (check.checkedTerminals.length === 0)
      reasons.push("The recheck passed without checking any terminal.");
  }
  for (const t of check.checkedTerminals)
    if (!t.exists || !t.hasHvacConnector || !t.systemCompatible)
      reasons.push(`The recheck passed though terminal ${t.elementId} failed it.`);
  const checked = check.checkedTerminals.map((t) => t.elementId);
  if (request.expectedTerminalIds != null && ids(checked) !== ids(request.expectedTerminalIds))
    reasons.push(
      `Revit checked terminal(s) ${ids(checked)}, not the admitted ${ids(request.expectedTerminalIds)}.`,
    );
  if (native.failureKind !== "none") reasons.push("A successful reply names a failure.");
  return reasons;
}

/** Settled Decision #1: each state's postconditions, for the action and mode that produced it. */
function decisionReason(n: Native): string | null {
  const placed = n.placedElementIds.length;
  switch (n.state) {
    case "refused":
      if (n.kept || n.replaceable || placed || n.failureKind === "none" || !n.reason?.trim())
        return "A refusal must explain a clean rollback with no placement.";
      return n.mode === "manual" &&
        n.action === "convert" &&
        !n.draftRetained &&
        ["collision", "unresolved-check", "joint-failure", "terminal-loop"].includes(n.failureKind)
        ? "Manual conversion lost the editable draft."
        : null;
    case "drafted":
      return n.action === "solve" && n.draftRetained && !n.kept && !n.replaceable && !placed
        ? null
        : "Solve must retain an unconverted draft and nothing else.";
    case "converted":
    case "kept":
      if (!n.jointsVerified || !n.clearanceVerified || !placed || n.draftRetained)
        return "Placement requires verified joints, clearance and converted members.";
      if (n.state === "converted")
        return n.action === "convert" && n.mode === "manual" && !n.kept && n.replaceable
          ? null
          : "Manual conversion must stay replaceable until Keep.";
      return (n.action === "keep" || (n.action === "convert" && n.mode === "automatic")) &&
        n.kept &&
        !n.replaceable
        ? null
        : "Only Keep or automatic conversion may keep a placement.";
  }
}

/** The receipt this attempt earns: Revit's outcome when the host can stand behind it, else an incident. */
export function judgeBuild(attempt: BuildAttempt): BuildBody {
  const { native, ...provenance } = attempt;
  const decision = decisionReason(native);
  const reasons = [...bindingReasons(attempt), ...(decision ? [decision] : [])];
  if (reasons.length) return { ...provenance, state: "incident", reasons, native };
  const {
    documentKey: _document,
    report: _report,
    placedElementIds,
    placedUniqueIds,
    ...facts
  } = native;
  return {
    ...provenance,
    ...facts,
    residueCount: 0,
    generation: native.generation ?? null,
    checkedGeneration: native.checkedGeneration ?? null,
    reason: native.reason ?? null,
    blocker: native.blocker ?? null,
    placed: placedElementIds.map((elementId, i) => ({ elementId, uniqueId: placedUniqueIds[i]! })),
  };
}

import {
  machineInventory,
  resolveCallTarget,
  resolveInventoryDocument,
  type TargetInventory,
  type DocumentRef,
  type DocumentRequest,
  type Machine,
} from "@pe/agent-contracts";

const attachmentsOf = (machine: Machine | null) => [
  ...(machine?.revit.sessions ?? []).flatMap((s) => (s.attachment ? [s.attachment] : [])),
  ...(machine?.revit.unclassifiedAttachments ?? []),
];

/** Access evidence applies only to the exact open lifetime reported by the Machine. */
export function observedDocumentAccess(machine: Machine | null, ref: DocumentRef) {
  return attachmentsOf(machine)
    .find(({ session }) => session === ref.session)
    ?.documents?.find(({ openId }) => openId === ref.openId)?.access;
}

/**
 * A new thread's visible first target: the one user document when exactly one connected Revit has
 * exactly one open, and it is not Pea's. The human's send with the chip showing it adds it
 * (ADR 0021); any other machine leaves the draft with no target.
 */
export function soleUserDocument(machine: Machine | null): DocumentRequest | null {
  if (!machine) return null;
  const revits = attachmentsOf(machine);
  const [only] = revits;
  if (revits.length !== 1 || only?.documents?.length !== 1) return null;
  const document = only.documents[0];
  if (!document?.key || document.access.kind === "pea") return null;
  const request: DocumentRequest = { kind: "document", key: document.key };
  return resolveCallTarget({ needs: "document" }, [request], machineInventory(machine)).kind ===
    "resolved"
    ? request
    : null;
}

/**
 * The route's Target: a `?target` pin resolved against the live inventory; with no pin, a fallback to
 * the machine's sole user document; else the route refuses until a document is chosen. Resolving
 * the fallback never writes target, head, or authority; explicit human actions remain subject to
 * existing freshness/admission. The selected conversation never defaults it.
 */
export function retainSoleDocument(
  machine: Machine | null,
  last: DocumentRequest | null,
  live: TargetInventory | null = null,
) {
  const inventory = machineInventory(machine ?? undefined);
  const busy =
    inventory.kind !== "ready" ||
    Object.values(inventory.sessions).some((s) => s.kind !== "ready") ||
    (machine?.revit.sessions?.some(
      (s) => "process" in s.row && s.row.process != null && s.attachment === null,
    ) ??
      false);
  // Keep the tab's default through uncertainty and while its exact lifetime stays open. Once
  // live inventory answers, it decides which lifetimes are open even if the Machine census lags.
  const liveAnswered = live?.kind === "ready";
  const observed = liveAnswered ? live : inventory;
  const held = last && resolveCallTarget({ needs: "document" }, [last], observed);
  const keep = liveAnswered ? held?.kind !== "choose" : busy || held?.kind === "resolved";
  const request =
    last && keep
      ? last
      : liveAnswered
        ? liveSoleDocument(live)
        : busy
          ? null
          : soleUserDocument(machine);
  const bound = request && resolveInventoryDocument(request.key, observed);
  const access =
    bound?.kind === "resolved" && bound.target.kind === "document"
      ? observedDocumentAccess(machine, bound.target.ref)
      : null;
  return { request: access?.kind === "pea" ? null : request, busy };
}

/**
 * The live inventory can establish a sole open lifetime before the Machine census classifies its
 * access. `retainSoleDocument` excludes Pea's document once it has evidence for that exact ref.
 */
function liveSoleDocument(
  live: Extract<TargetInventory, { kind: "ready" }>,
): DocumentRequest | null {
  const sessions = Object.entries(live.sessions);
  if (sessions.length !== 1) return null;
  const found = sessions[0]?.[1];
  const key = found?.kind === "ready" && found.values.length === 1 ? found.values[0]?.key : null;
  return key ? { kind: "document", key } : null;
}

import type { HostWorldOp, Maturity } from "./types";

export interface PartGuide {
  id: string;
  title: string;
  role: string;
  engineerSummary: string;
  safetyNet: string;
  mechanics: string;
  anchors: Array<{ label: string; path: string }>;
}

export const PART_GUIDES: Record<string, PartGuide> = {
  "host-kernel": {
    id: "host-kernel",
    title: "Pe.Host Kernel",
    role: "Out-of-process substrate",
    engineerSummary:
      "One calm hub outside Revit. Your browser tools, Pea assistants, and saved drafts connect here instead of living inside a fragile Revit window.",
    safetyNet:
      "If any Revit window freezes or crashes, Pe.Host stays alive, preserves your staged edits, and keeps other Revit sessions and calculations moving.",
    mechanics:
      "Publishes closed cross-domain snapshot cuts (ShellReadings), enforces DocumentKey/OpenFence admission (ADR 0060), and reconciles durable journal rows against SDK receipts.",
    anchors: [
      { label: "HostWorld.tla", path: "ts/tools/host-world/models/HostWorld.tla" },
      { label: "ShellReadings.tla", path: "ts/tools/kernel-tla/models/ShellReadings.tla" },
      { label: "KernelComposition.tla", path: "ts/tools/kernel-tla/models/KernelComposition.tla" },
    ],
  },
  "fence-gate": {
    id: "fence-gate",
    title: "OpenFence Gate",
    role: "Target verification barrier",
    engineerSummary:
      "Checks that every write still points at the exact Revit file session you intended. If you closed, reopened, or ran Save As mid-flight, the old write is blocked automatically.",
    safetyNet:
      "Guarantees neither your tool nor Pea can ever accidentally edit the wrong model or a reopened copy.",
    mechanics:
      "Addresses carry stable DocumentKey only; mutating acts also carry OpenFence (incarnationId, openId, keyEpoch). Stale fences return refused_stale before touching Revit.",
    anchors: [
      { label: "ADR 0060", path: "docs/adr/0060-a-document-is-addressed-by-its-key.md" },
      {
        label: "DocumentIdentity.tla (SDK)",
        path: "../Pe.Revit.Sdk/docs/models/DocumentIdentity.tla",
      },
      {
        label: "DocumentIdentityConsumer.tla",
        path: "ts/tools/kernel-tla/models/DocumentIdentityConsumer.tla",
      },
    ],
  },
  "fence-bin": {
    id: "fence-bin",
    title: "Refused Chute",
    role: "Where blocked ops land",
    engineerSummary:
      "Operations refused for a stale fence, a closed document, or a content conflict rest here, along with proposals the engineer rejected.",
    safetyNet:
      "A refused op never reached Revit, so nothing was written to the wrong file. Your staged Work is still in Pe.Host to retry.",
    mechanics:
      "DispatchHead compares the op's OpenFence with the document's live fence; a mismatch sets refused_stale, a closed target sets refused_closed.",
    anchors: [
      { label: "HostWorld.tla · DispatchHead", path: "ts/tools/host-world/models/HostWorld.tla" },
    ],
  },
  "human-hold": {
    id: "human-hold",
    title: "Human Hold",
    role: "Project act review",
    engineerSummary:
      "Review proposals to synchronize a project or bring detached edits back to the main model.",
    safetyNet: "Approval sends the proposal to the Revit queue. Dispatch checks its target again.",
    mechanics: "ApproveHeldAct queues the held operation. RejectHeldAct retires it.",
    anchors: [
      {
        label: "ADR 0038",
        path: "docs/adr/0038-consent-is-a-notice-three-guards-on-project-documents.md",
      },
      { label: "ADR 0052", path: "docs/adr/0052-no-guard-on-sending-outward.md" },
      { label: "HostWorld.tla · ApproveHeldAct", path: "ts/tools/host-world/models/HostWorld.tla" },
    ],
  },
  "consumers-rail": {
    id: "consumers-rail",
    title: "Consumers Cut Rail",
    role: "Closed host snapshot readers",
    engineerSummary: "Ducts, fans, and the Pod read snapshots published by Pe.Host.",
    safetyNet:
      "A shared older cut is lagging. A torn reading or a disagreement between readers is marked as a fault.",
    mechanics: "SyncConsumers publishes one cut to the readers.",
    anchors: [
      { label: "HostWorld.tla · SyncConsumers", path: "ts/tools/host-world/models/HostWorld.tla" },
    ],
  },
  "source-rail": {
    id: "source-rail",
    title: "Source Rail",
    role: "Document Sources",
    engineerSummary:
      "Locals share the Central Source. Detach and Save As each create a new Source.",
    safetyNet:
      "The content digest (K4) tracks a document's content independently of NumberOfSaves. IsModified marks unsaved edits.",
    mechanics:
      "Each Source edge names the destination's Source and whether the path is live or target vision.",
    anchors: [{ label: "HostWorld.tla · Edge", path: "ts/tools/host-world/models/HostWorld.tla" }],
  },
  "journal-drum": {
    id: "journal-drum",
    title: "Durable Action Journal",
    role: "Crash-safe command ledger",
    engineerSummary:
      "Records every approved change before it enters Revit and compares it against the SDK receipt afterward. Even a rare host restart will never apply your edit twice.",
    safetyNet:
      "Your draft edits stay editable while Revit runs, and clear only when Revit proves the write landed.",
    mechanics:
      "ActionJournal persists the consumed edit version; native truth is the SDK OpAttempt receipt. Recovery retires landed Work purely from stored receipts without re-running executors.",
    anchors: [
      { label: "WorkCommit.tla", path: "ts/tools/kernel-tla/models/WorkCommit.tla" },
      { label: "WorkLineage.tla", path: "ts/tools/kernel-tla/models/WorkLineage.tla" },
    ],
  },
  "offthread-bay": {
    id: "offthread-bay",
    title: "Off-Revit Compute Bypass",
    role: "Out-of-process calculation lane",
    engineerSummary:
      "Duct sizing, fan curves, Pod validation, and schedule math run here in Pe.Host without touching Revit's single thread.",
    safetyNet:
      "Even when Revit is completely locked behind a modal dialog or restarting, engineering math and Pea analysis keep flowing.",
    mechanics:
      "Host-owned Effect services run off the Revit API thread; reads are cached as compact DTO snapshots (Pe.Shared.RevitData) so computation stays decoupled from UIApplication.",
    anchors: [
      { label: "ARCHITECTURE.md", path: "docs/ARCHITECTURE.md" },
      { label: "HostWorld.tla · StartOffThread", path: "ts/tools/host-world/models/HostWorld.tla" },
    ],
  },
  "actor-user": {
    id: "actor-user",
    title: "MEP Engineer (You)",
    role: "Human operator",
    engineerSummary:
      "You stage edits in Work, review Pea's proposals, and decide when changes commit to your main project model.",
    safetyNet:
      "Synchronizing or discarding project state stays under human control; Work remains editable and undoable at all times.",
    mechanics:
      "Human and Pea share editable Work and semantic commands, with explicit human custody over destructive project acts.",
    anchors: [{ label: "AGENTS.md · Product Posture", path: "AGENTS.md" }],
  },
  "actor-pea1": {
    id: "actor-pea1",
    title: "Pea #1 (Model Operator)",
    role: "Autonomous Revit agent",
    engineerSummary:
      "Reads your model, runs off-Revit calculations, and spins up a detached sandbox copy in a second Revit to do heavy lifts safely.",
    safetyNet:
      "Pea's detached edits happen in R2025 Sandbox and cannot touch your main model until you review and bring them in.",
    mechanics:
      "Detach mints an independent draft DocumentKey and OpenFence; Save As re-keys atomically; main document stays isolated.",
    anchors: [
      { label: "ADR 0060", path: "docs/adr/0060-a-document-is-addressed-by-its-key.md" },
      {
        label: "HostWorld.tla · DetachCopyForPea",
        path: "ts/tools/host-world/models/HostWorld.tla",
      },
    ],
  },
  "actor-pea2": {
    id: "actor-pea2",
    title: "Pea #2 (Family & Compute)",
    role: "Parallel background agent",
    engineerSummary:
      "Works on families in Revit 2026 and runs Pod checks in parallel while you keep working in Revit 2025.",
    safetyNet:
      "Multiple Peas and multiple Revit versions share one host without stepping on each other's queues or documents.",
    mechanics: "Each Revit incarnation has its own isolated FIFO queue and OpenFence namespace.",
    anchors: [
      {
        label: "ADR 0009 (SDK)",
        path: "../Pe.Revit.Sdk/docs/adr/0009-document-and-op-surface-final-form.md",
      },
    ],
  },
  "revit-r1": {
    id: "revit-r1",
    title: "Revit 2025 · Main",
    role: "Engineer's primary Revit session",
    engineerSummary:
      "Your active Revit workstation. Revit only has one API thread and throws surprise dialogs or hangs, so Pe.Host wraps it behind a single-file queue and Fence Gate.",
    safetyNet:
      "Queued operations wait politely, cancel cleanly if Revit jams, and survive crashes without losing your Work.",
    mechanics:
      "One op at a time per session (ADR 0009 Law 1); bounded cancellation ladder (ADR 0003); incarnation increments on reset.",
    anchors: [
      {
        label: "ADR 0003 (SDK)",
        path: "../Pe.Revit.Sdk/docs/adr/0003-bounded-cancellation-ladder.md",
      },
      {
        label: "ADR 0009 (SDK)",
        path: "../Pe.Revit.Sdk/docs/adr/0009-document-and-op-surface-final-form.md",
      },
    ],
  },
  "revit-r2": {
    id: "revit-r2",
    title: "Revit 2025 · Sandbox",
    role: "Pea's isolated background Revit",
    engineerSummary:
      "A separate Revit process where Pea opens detached copies or a second local of the central model to run heavy changes out of your way.",
    safetyNet:
      "Even if Sandbox crashes or hangs during a risky script, your Main Revit stays completely untouched.",
    mechanics:
      "Two locals of one central get distinct DocumentKeys (file path, never shared central path), preventing cross-local collisions.",
    anchors: [
      {
        label: "DocumentIdentity.tla (SDK)",
        path: "../Pe.Revit.Sdk/docs/models/DocumentIdentity.tla",
      },
      { label: "ADR 0060", path: "docs/adr/0060-a-document-is-addressed-by-its-key.md" },
    ],
  },
  "revit-r3": {
    id: "revit-r3",
    title: "Revit 2026 · Family Lab",
    role: "Cross-version Revit session",
    engineerSummary:
      "A second Revit version running simultaneously, connected to the exact same Pe.Host for Family Foundry builds and checks.",
    safetyNet:
      "Host routes every operation to the right Revit version and incarnation automatically.",
    mechanics:
      "SDK session key (worktree, project, year) keeps R2025 and R2026 runtimes isolated with independent queues.",
    anchors: [
      {
        label: "ADR 0006 (SDK)",
        path: "../Pe.Revit.Sdk/docs/adr/0006-session-runtime-final-form.md",
      },
    ],
  },
};

// Display names for spec ids (I1: name the Subject). Unknown ids fall back to a humanized id, so a new
// actor, Revit, document or job added to HostWorld.tla still renders without touching this file.
const DOC_LABELS: Record<string, string> = {
  d_main: "Tower_HVAC_Loc1.rvt",
  d_link: "Tower_MEP_Link.rvt",
  d_loc2: "Tower_HVAC_Loc2.rvt",
  d_detach: "Pea_Detached_Copy.rvt",
  d_saveas: "Tower_HVAC_R2.rvt",
  d_fam: "AHU_Roof_Unit.rfa",
};

const SOURCE_LABELS: Record<string, string> = {
  src_central: "Central Source",
  src_link: "Link Source",
  src_fam: "Family Source",
  src_detach: "Detached Source",
  src_saveas: "Save As Source",
  none: "No Source",
};

const REVIT_LABELS: Record<string, string> = {
  r1: "Revit 2025 · Main",
  r2: "Revit 2025 · Sandbox",
  r3: "Revit 2026 · Family Lab",
};

const ACTOR_LABELS: Record<string, string> = {
  user: "Engineer (you)",
  pea1: "Pea #1",
  pea2: "Pea #2",
  host: "Pe.Host",
  sdk: "Revit SDK",
  revit: "Revit",
};

const JOB_LABELS: Record<string, string> = {
  duct_calc: "duct sizing",
  fan_curve: "fan curve",
  pod_lint: "Pod check",
};

const humanize = (id: string) => id.replaceAll("_", " ");
export const nameSource = (id: string) => SOURCE_LABELS[id] ?? humanize(id);
export const nameDoc = (id = "none") =>
  DOC_LABELS[id] ?? (id.startsWith("src_") ? nameSource(id) : humanize(id));
export const nameRevit = (id: string) => REVIT_LABELS[id] ?? `Revit ${id}`;
export const nameActor = (id: string) => ACTOR_LABELS[id] ?? humanize(id);
export const nameJob = (id: string) => JOB_LABELS[id] ?? humanize(id);
export const maturityLabel = (maturity: Maturity) =>
  maturity === "live" ? "LIVE TODAY" : "TARGET VISION";
export const sourceKindLabel = {
  local: "Local",
  detach: "Detach",
  saveas: "Save As",
  apply_back: "Bring back",
};
export const isMisrouted = (op: HostWorldOp) =>
  op.appliedDoc !== "none" && op.appliedDoc !== op.doc;
export const isRefused = (stage: string) =>
  stage.startsWith("refused_") || stage === "rejected_by_human";

export const PHASE_WORDS: Record<string, string> = {
  ready: "Ready",
  busy: "Running one op",
  modal: "Modal dialog · blocked",
  hung: "API thread hung",
  crashed: "Crashed",
};

export type Tone = "" | "host" | "pea" | "done" | "caution" | "alarm";

interface EventCtx {
  action: string;
  actor: string;
  revit: string;
  doc: string;
  detail: string;
  /** Fence verdict of the op this event moved, when it moved one. */
  fenceOk: boolean | null;
  kind: string | null;
  held: boolean;
  refused: boolean;
}

/**
 * One plain-English line for what the last TLC step did and why the engineer's model stayed safe.
 * Keyed on HostWorld.tla action names; any action not listed falls back to the spec's own detail text.
 */
export function describeEvent(e: EventCtx): { tone: Tone; text: string } {
  const you = nameActor(e.actor).endsWith("(you)");
  const who = you ? "You" : nameActor(e.actor);
  const whose = you ? "your" : `${who}'s`;
  const doc = e.doc && e.doc !== "none" ? nameDoc(e.doc) : "the document";
  const rv = e.revit && e.revit !== "none" && e.revit !== "host" ? nameRevit(e.revit) : "Revit";
  const job = nameJob(e.detail);
  switch (e.action) {
    case "Init":
      return {
        tone: "",
        text: "Pe.Host is online and every Revit session is connected. Nothing has moved yet.",
      };
    case "StartOffThread":
      return {
        tone: "host",
        text: `${who} started ${job} in Pe.Host. It runs off Revit's thread, so no Revit waits on it.`,
      };
    case "FinishOffThread":
      return {
        tone: "done",
        text: `${job[0]!.toUpperCase()}${job.slice(1)} finished in Pe.Host without touching any Revit.`,
      };
    case "SyncConsumers":
      return { tone: "host", text: "Pe.Host published a snapshot to the consumer rail." };
    case "StageWork":
      return {
        tone: "caution",
        text: `${who} staged a draft edit for ${doc}. It stays editable in Work until Revit confirms it.`,
      };
    case "EditWorkWhileBusy":
      return {
        tone: "caution",
        text: `${who} edited Work for ${doc} while Revit ran the older draft.`,
      };
    case "EnqueueRead":
      return {
        tone: "host",
        text: `${who} queued a read of ${doc} in ${rv}, stamped with that document's open fence.`,
      };
    case "EnqueueWrite":
      return {
        tone: "host",
        text: `${who} queued a write to ${doc}. It is logged in the journal before it reaches Revit.`,
      };
    case "EnqueuePreview":
      return {
        tone: "host",
        text: `${who} queued a preview for ${doc}. Revit rolls back the preview after it runs.`,
      };
    case "EnqueueSync":
      return e.held
        ? {
            tone: "caution",
            text: `Synchronizing ${doc} with Central is waiting for your approval.`,
          }
        : {
            tone: "alarm",
            text: `Synchronization of ${doc} entered the queue without human approval.`,
          };
    case "ApplyBackToMain":
      if (e.refused)
        return {
          tone: "caution",
          text: `The bring-back was refused because ${doc}'s content digest differs from the detach baseline.`,
        };
      return e.held
        ? {
            tone: "caution",
            text: `Bringing detached edits back to ${doc} is waiting for your approval.`,
          }
        : {
            tone: "alarm",
            text: `Detached edits for ${doc} entered the queue without human approval.`,
          };
    case "ApproveHeldAct":
      return {
        tone: "host",
        text: `You approved the ${humanize(e.kind ?? "operation")} for ${doc}. It is now in the Revit queue.`,
      };
    case "RejectHeldAct":
      return {
        tone: "caution",
        text: `You rejected the ${humanize(e.kind ?? "operation")} for ${doc}. The model is unchanged.`,
      };
    case "RefuseConflict":
      return {
        tone: "caution",
        text: `Dispatch refused the bring-back because ${doc}'s content digest differs from the detach baseline.`,
      };
    case "DispatchToRevit":
      return e.fenceOk === false
        ? {
            tone: "alarm",
            text: `Fence check skipped: ${whose} op entered ${rv} with a stale fence and can land on the wrong file.`,
          }
        : {
            tone: "host",
            text: `Fence check passed: ${whose} ${e.kind ?? "op"} entered ${rv}'s API thread, one op at a time.`,
          };
    case "RefuseStaleFence":
      return {
        tone: "caution",
        text: `Fence gate blocked ${whose} op: ${doc} was reopened or saved as since it was queued, so nothing wrote to the wrong file.`,
      };
    case "RefuseClosed":
      return {
        tone: "caution",
        text: `Fence gate refused ${whose} op: ${doc} is closed, so nothing was written.`,
      };
    case "CompleteInRevit":
      switch (e.kind) {
        case "write":
          return {
            tone: "done",
            text: `${rv} wrote to ${doc}, marked it modified, and returned a receipt for the Work version it consumed.`,
          };
        case "preview":
          return {
            tone: "done",
            text: `${rv} ran and rolled back the preview of ${doc}. The model is unchanged.`,
          };
        case "sync":
          return {
            tone: "done",
            text: `${rv} synchronized ${doc} with Central and cleared IsModified.`,
          };
        case "apply_back":
          return { tone: "done", text: `${rv} brought the detached edits back to ${doc}.` };
        default:
          return {
            tone: "done",
            text: `${rv} returned ${whose} read of ${doc}. The model is unchanged.`,
          };
      }
    case "CancelQueuedOp":
      return {
        tone: "caution",
        text: `${whose[0]!.toUpperCase()}${whose.slice(1)} queued op for ${doc} was cancelled before it reached Revit. Nothing was half-applied.`,
      };
    case "DetachCopyForPea":
      return {
        tone: "pea",
        text: `${who} opened a detached copy in ${rv} with a new Source and the main model's digest as its baseline.`,
      };
    case "SwitchActiveTab":
      return {
        tone: "host",
        text: `You switched ${rv}'s active tab to ${doc}. Queued ops keep their original targets.`,
      };
    case "DiscardDetachedBranch":
      return {
        tone: "caution",
        text: `You discarded the detached branch ${doc} and its staged Work.`,
      };
    case "SaveAsMainDoc":
      return {
        tone: "caution",
        text: `Save As created a new Source for ${doc}, cleared IsModified, and carried over the staged Work.`,
      };
    case "CloseAndReopenDoc":
      return {
        tone: "caution",
        text: `${doc} was closed and reopened. Older queued ops now carry a stale fence and will be blocked.`,
      };
    case "RevitModalJam":
      return {
        tone: "alarm",
        text: `${rv} threw a modal dialog. Its queue is frozen; other Revits and Pe.Host keep running.`,
      };
    case "RevitApiHang":
      return {
        tone: "alarm",
        text: `${rv}'s API thread hung. Its queue waits; your Work stays safe in Pe.Host.`,
      };
    case "RevitCrash":
      return {
        tone: "alarm",
        text: `${rv} crashed. Its queued ops were abandoned; staged Work survived in Pe.Host.`,
      };
    case "DismissModal":
      return {
        tone: "done",
        text: `The Revit SDK dismissed ${rv}'s dialog and resumed its queue.`,
      };
    case "SessionResetRevit":
      return {
        tone: "done",
        text: `The Revit SDK restarted ${rv} as a fresh session and reopened its documents.`,
      };
    case "HostCrash":
      return {
        tone: "alarm",
        text: "Pe.Host restarted. The durable journal still holds every in-flight intent.",
      };
    case "HostRecover":
      return {
        tone: "done",
        text: "Pe.Host recovered: landed writes retired from Revit receipts, nothing written twice.",
      };
    default:
      return { tone: "", text: `${e.action}: ${e.detail}` };
  }
}

/** Plain-English group for an enabled TLC action, by its name's verb. Unknown names land in Flow. */
export type ActionGroup = "Flow" | "Human review" | "Lifecycle" | "Revit faults" | "Recovery";
export const ACTION_GROUPS: ActionGroup[] = [
  "Flow",
  "Human review",
  "Lifecycle",
  "Revit faults",
  "Recovery",
];
export function groupForAction(name: string): ActionGroup {
  if (/Crash|Modal|Hang/.test(name) && !/Dismiss/.test(name)) return "Revit faults";
  if (/Dismiss|Reset|Recover|Cancel/.test(name)) return "Recovery";
  if (/HeldAct|EnqueueSync|ApplyBackToMain|RefuseConflict/.test(name)) return "Human review";
  if (/SaveAs|CloseAndReopen|Detach|SwitchActiveTab|StageWork/.test(name)) return "Lifecycle";
  return "Flow";
}

/**
 * Statechart view mapper for KernelIntent.tla (M4 — Round 4 9-Var Platonic Core).
 */

export const title = "KernelIntent — Work Admission, OCC, Dual-Sub Feed & Timeline";

export function state(v) {
  const c = v.client ?? {};
  const w = v.writer ?? {};
  const feedLabel = !c.live
    ? `Scope departed (${c.key})`
    : c.phase === "ready"
      ? `Feed ready on ${c.key} @ r${c.rev}`
      : c.phase === "gap"
        ? `Feed gap detected (${c.key})`
        : c.phase === "failed"
          ? "Feed failed (mismatch latched)"
          : c.phase === "absent"
            ? `Work absent (${c.key})`
            : `Feed pending (${c.key})`;

  const intentState = w.intent?.state ?? "none";
  const writerLabel =
    intentState === "pending"
      ? v.wire?.reply?.status === "committed"
        ? "Human edit committed (reply in flight)"
        : "Human edit pending OCC"
      : intentState === "refused"
        ? w.obs === "pending"
          ? "Edit refused (observer STRANDED)"
          : w.conflict
            ? "Edit refused (OCC conflict latched)"
            : "Edit refused (intent preserved)"
        : "Writer idle";

  const hostLabel =
    v.hostFp === "NONE"
      ? "Host admission withdrawn"
      : v.pendingStep?.status === "prepared"
        ? `Host timeline ${v.pendingStep.dir} prepared`
        : v.saveAs === "carried"
          ? `Host on addr (carried, ${v.hostFp})`
          : `Host admitted (${v.hostFp})`;

  return { Host: hostLabel, Feed: feedLabel, Writer: writerLabel };
}

export function group(v) {
  if (v.writer?.intent?.state === "refused" && v.writer?.obs === "pending") return "drift";
  if (v.client?.phase === "failed" || v.hostFp === "NONE") return "terminated";
  if (v.client?.phase === "gap" || v.writer?.intent?.state === "refused") return "recovering";
  if (v.client?.phase === "ready") return "active";
  return "initializing";
}

export const colors = {
  initializing: "init",
  active: "ok",
  recovering: "warn",
  terminated: "done",
  drift: "breaks",
};

export function step(action, _from, to) {
  switch (action) {
    case "HostReplaceFingerprint":
      return "host rotates route fingerprint";
    case "HostWithdrawAdmission":
      return "host withdraws route admission";
    case "HostNotifyAdmissionFailure":
      return "host notifies admission failure";
    case "HostEmitWorkSnapshot":
      return "host publishes work snapshot";
    case "HostEmitAcksSnapshot":
      return "host publishes work-acks snapshot";
    case "ClientReceiveWorkSnapshot":
      return to.client?.phase === "failed"
        ? "work snapshot fails fingerprint check"
        : "client processes work snapshot";
    case "ClientReceiveAcksSnapshot":
      return to.client?.phase === "failed"
        ? "work-acks snapshot fails fingerprint check"
        : "client processes work-acks snapshot";
    case "ClientReceiveStale":
      return "client receives stale invalidation";
    case "ClientObserveAdmissionFailure":
      return "client latches fingerprint mismatch";
    case "ClientReceiveAck":
      return "client applies contiguous work ack";
    case "ClientReceiveDuplicateAck":
    case "ClientDiscardStaleAck":
    case "ClientDiscardWrongKeySnapshot":
      return null;
    case "ClientDetectGap":
      return "client detects revision gap";
    case "ClientRecoverFromGap":
      return "client requests recovery snapshot";
    case "DepartScope":
      return "route scope departs";
    case "AcceptDepartedAck":
      return "departed ack filed receipt-only";
    case "ReenterScope":
      return `route scope re-enters on ${to.client?.key}`;
    case "ClientRehomeToAddr":
      return "client re-homes open -> addr after Save-As";
    case "ClientReload":
      return `tab reloads with ${to.client?.fp}`;
    case "SubmitEdit":
      return "human submits Work edit";
    case "HostCommitHumanWrite":
      return "host commits human edit (OCC ok)";
    case "HostRefusePendingWrite":
      return "host refuses stale edit";
    case "ClientReceiveWriteReply":
      return "client receives write POST reply";
    case "ExecutorRejectWrite":
      return "executor rejects edit";
    case "HostWrite":
      return "Pea or host writes Work";
    case "SaveAsCarryOver":
      return to.saveAs === "carried"
        ? "Save-As atomically carries open to addr"
        : "Save-As preserves existing addr Work";
    case "RecordReceipt":
      return "native Revit write consumes Work";
    case "SettleReceipt":
      return "native Revit receipt settles";
    case "PrepareTimelineStep":
      return "host prepares cross-author undo/redo";
    case "CommitTimelineStep":
      return "host commits verified restore";
    case "RefuseTimelineStep":
      return "host refuses stale or blocked restore";
    case "Done":
      return "quiescent end state";
    default:
      return action;
  }
}

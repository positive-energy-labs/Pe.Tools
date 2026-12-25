// TODO: 2026-12-21 Verify Broan reload after resolving system compatibility refusal 7524f854-2853-4b41-9929-d551a7d8319e.
import {
  familyApplyResultSchema,
  writePreviewSchema,
  type FamilyApplyResult,
} from "@pe/host-contracts/agent";
type ApplyReceipt = {
  readonly state: string;
  readonly result?: unknown;
  readonly error?: string;
  readonly notDispatched?: boolean;
  readonly steps: readonly unknown[];
};
type Refusal = { code: "not-ready" | "failed" | "partial"; message: string };
const refuse = (code: Refusal["code"], message: string): Refusal => ({ code, message });

const resultOf = ({ state, result }: ApplyReceipt): FamilyApplyResult =>
  state !== "succeeded" || writePreviewSchema.safeParse(result).success
    ? { results: [] }
    : familyApplyResultSchema.parse(result);
const receiptsOf = (action: ApplyReceipt) => {
  const result = resultOf(action);
  return ("results" in result ? result.results : [result]).flatMap(({ native }) => native.receipts);
};

export function applyTally(action: ApplyReceipt) {
  const receipts = receiptsOf(action);
  const dirs = [
    ...new Set(receipts.flatMap((r) => (r.artifactDirectory ? [r.artifactDirectory] : []))),
  ];
  const common = dirs.reduce((a, b) => {
    let i = 0;
    while (i < a.length && a[i] === b[i]) i++;
    return a.slice(0, i);
  }, dirs[0] ?? "");
  return {
    families: receipts.length,
    converged: receipts.filter((r) => r.converged).length,
    residue: receipts.filter((r) => r.success && !r.converged).length,
    failed: receipts.filter((r) => !r.success).length,
    artifact:
      dirs.length === 1
        ? dirs[0]!
        : common.slice(0, Math.max(common.lastIndexOf("/"), common.lastIndexOf("\\"))) || null,
  };
}

export function applyOutcome(action: ApplyReceipt, families: readonly string[]): Refusal | null {
  if (action.state !== "succeeded") {
    const noDispatch = action.notDispatched === true;
    const reason = "error" in action ? action.error : `families.apply ${action.state}`;
    return refuse(
      noDispatch && !action.steps.length ? "not-ready" : "failed",
      noDispatch
        ? `nothing ran: ${families.join(", ") || "families.apply"} (${reason})`
        : `${action.state === "running" ? "not finished yet" : "did not finish"}; some families may have been written: ${reason}`,
    );
  }
  const receipts = receiptsOf(action);
  const applied = receipts.filter((receipt) => receipt.success).length;
  const failed = [
    ...receipts.flatMap(({ success, familyName, error, errors }) =>
      success ? [] : [{ familyName, reason: error || errors.join(", ") || "no reason given" }],
    ),
    ...(resultOf(action).leftOut ?? []),
  ].map(({ familyName, reason }) => `${familyName} (${reason})`);
  return failed.length
    ? refuse(
        applied ? "partial" : "failed",
        `${applied} written, ${failed.length} failed or left out: ${failed.join("; ")}`,
      )
    : null;
}

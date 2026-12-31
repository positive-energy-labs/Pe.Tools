import {
  sameOpenFence,
  stagedPlanSchema,
  type DocumentMark,
  type StagedPlan,
} from "@pe/host-contracts/agent";
import { Effect } from "effect";
import { Refused, type BindContext } from "./services.ts";
import { canonicalJson } from "./journal/json.ts";
import { sha256Hex } from "./sha256.ts";

const stale = (message: string) =>
  new Refused({ next: { kind: "again" }, problem: "preview.stale", status: 409, message });

const fingerprint = ({ state: _, settlement: __, fingerprint: ___, ...facts }: StagedPlan) =>
  sha256Hex(canonicalJson(facts));

function stagePlan(
  planId: string,
  kind: string,
  mark: DocumentMark,
  payload: unknown,
  diff: unknown,
  keepProof?: StagedPlan["keepProof"],
): StagedPlan {
  const plan = stagedPlanSchema.parse({
    planId,
    kind,
    documentKey: mark.key,
    openFence: mark.fence,
    changeRevision: mark.changeRevision,
    source: mark.source,
    payload,
    diff,
    keepProof,
    state: "staged",
    fingerprint: "",
  });
  return { ...plan, fingerprint: fingerprint(plan) };
}

const inspectPlan = Effect.fn("Work.inspectPlan")(function* (
  ctx: BindContext,
  planId: string,
  mark: DocumentMark,
  refresh = false,
) {
  const [receipt] = yield* ctx.readReceipts({ id: planId, document: mark.key });
  const plan = stagedPlanSchema.safeParse(receipt?.stagedPlan).data;
  if (
    !plan ||
    plan.planId !== planId ||
    receipt?.state !== "succeeded" ||
    plan.documentKey !== mark.key ||
    fingerprint(plan) !== plan.fingerprint
  )
    return yield* stale("No intact plan with that id exists for this document. Stage again.");
  if (plan.state === "committed" || plan.state === "discarded")
    return yield* new Refused({
      next: { kind: "again" },
      problem: "action.receipt-consumed",
      status: 409,
      message: `Plan ${planId} is already ${plan.state}. Read receipt ${plan.settlement?.id}.`,
    });
  if (plan.state !== "staged")
    return yield* stale(
      `Plan ${planId} is ${plan.state}. ${plan.settlement?.reason ?? "Read its settlement."}`,
    );
  if (!sameOpenFence(plan.openFence, mark.fence) || plan.source !== mark.source)
    return yield* stale(
      "The document was reopened or changed identity. Stage again in this opening.",
    );
  if (plan.changeRevision !== mark.changeRevision && !(refresh && plan.kind === "placement"))
    return yield* stale(
      `The reviewed document changed from revision ${plan.changeRevision} to ${mark.changeRevision}. Inspect and stage again.`,
    );
  return { receipt, plan };
});

function settle(
  plan: StagedPlan,
  id: string,
  state: Exclude<StagedPlan["state"], "staged">,
  reason?: string,
): StagedPlan {
  if (plan.state !== "staged") {
    if (plan.settlement?.id === id && plan.state === state) return plan;
    throw stale(`Plan ${plan.planId} is already ${plan.state}.`);
  }
  return { ...plan, state, settlement: { id, reason } };
}

export const Work = {
  stagePlan,
  inspectPlan,
  commitPlan: (plan: StagedPlan, id: string) => settle(plan, id, "committed"),
  discardPlan: (plan: StagedPlan, id: string) => settle(plan, id, "discarded"),
  invalidatePlan: (plan: StagedPlan, id: string, reason: string) =>
    settle(plan, id, "invalidated", reason),
};

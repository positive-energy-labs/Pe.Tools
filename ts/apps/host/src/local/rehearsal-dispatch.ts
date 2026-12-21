import type { ExecutionTarget } from "@pe/host-contracts/agent";
import type { RehearsalNativeRun } from "@pe/host-contracts/generated";
import { nativeRequestSchema } from "@pe/host-contracts/native-schemas";
import { Refused, RequestIdentity, RevitFleet, RevitRead, resolveRoster } from "@pe/host-core";
import {
  bindingMismatches,
  decodeRehearsalOutcome,
  ingestRehearsalOutcome,
  keptAnswer,
  rehearsalSha256Schema,
  rehearsedPlacementSchema,
  revisionInputs,
  type AdmittedRehearsal,
} from "@pe/host-core/rehearsal";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { Effect } from "effect";
import { z } from "zod";
import { RehearsalWorker, readSavedFileIdentity } from "./rehearsal-worker.ts";

const NATIVE_KEY = "rehearsal.native-run";
type Outcome = RehearsalNativeRun.Res.Response;

const refused = (problem: string, status: number, message: string) =>
  new Refused({ problem, status, message });

const WORKER_CAN_LIFT = {
  none: false,
  "invalid-option-count": false,
  "document-modifiable": false,
  "read-only-document": true,
  "workshared-file-central": true,
  "cloud-worksharing-unproven": true,
  "multi-option-exploration": true,
  "arbitrary-script-isolation": true,
} as const satisfies Record<Outcome["route"]["reason"], boolean>;

const decoded = (raw: unknown) => {
  const outcome = decodeRehearsalOutcome(raw);
  return outcome.success
    ? Effect.succeed(outcome.data)
    : Effect.fail(
        refused("native.rehearsal", 502, `Rehearsal outcome: ${z.prettifyError(outcome.error)}`),
      );
};

const forWorker = (outcome: Outcome) =>
  outcome.state === "refused" &&
  outcome.route.kind === "refused" &&
  WORKER_CAN_LIFT[outcome.route.reason];

const inWorker = Effect.fn("Rehearsal.inWorker")(function* (
  request: unknown,
  openPath: string | null | undefined,
  year: number,
  targetKey: string,
  session: Outcome,
) {
  if (!openPath)
    return yield* refused(
      "rehearsal.worker-unavailable",
      409,
      `Revit refused it in place (${session.route.reason}), and a detached worker opens the saved model: ${targetKey} has no saved path in a connected session.`,
    );
  const savedFile = yield* readSavedFileIdentity(openPath, year);
  const raw = yield* (yield* RehearsalWorker).run({
    basis: savedFile,
    key: NATIVE_KEY,
    body: request,
  });
  return { raw, savedFile };
});

export const dispatchRehearsal = Effect.fn("Rehearsal.dispatch")(function* (
  request: unknown,
  target: ExecutionTarget,
) {
  const { caller, readOnly } = yield* RequestIdentity;
  const local =
    caller.kind === "pea" || (caller.kind === "human" && ["local", "cli"].includes(caller.via));
  if (readOnly || !local)
    return yield* refused(
      "rehearsal.read-only",
      403,
      "A rehearsal keeps durable evidence and may start a background Revit; only Pea or a person at this host runs one.",
    );
  if (target.kind !== "document")
    return yield* refused("read.target", 409, "A rehearsal runs on one exact open document.");
  const parsed = nativeRequestSchema(NATIVE_KEY).safeParse(request);
  if (!parsed.success)
    return yield* refused("read.invalid", 400, `rehearsal.run: ${z.prettifyError(parsed.error)}`);
  const { alternative, run, recipeSha256, placement } = parsed.data;
  const design = rehearsedPlacementSchema.nullable().safeParse(
    parsed.data.kind === "placement-commit"
      ? {
          level: placement?.level,
          intentJson: placement?.intentJson ?? null,
          convertDraft: placement?.convertDraft ?? true,
        }
      : null,
  );
  if (!design.success)
    return yield* refused("read.invalid", 400, `rehearsal.run: ${z.prettifyError(design.error)}`);
  if (!alternative)
    return yield* refused(
      "rehearsal.unbound",
      400,
      "A rehearsal rehearses one design alternative revision: name `alternative: { id, revision }`.",
    );
  if (run != null && !z.uuid().safeParse(run).success)
    return yield* refused("read.invalid", 400, "A rehearsal run id is a UUID the host can key.");
  const normalizedRecipe = recipeSha256 == null ? null : recipeSha256.trim().toLowerCase();
  if (normalizedRecipe !== null && !rehearsalSha256Schema.safeParse(normalizedRecipe).success)
    return yield* refused(
      "read.invalid",
      400,
      "A rehearsal recipeSha256 must be a 64-character hexadecimal SHA-256 digest.",
    );
  const inputs = yield* revisionInputs(target.key, alternative);
  const roster = yield* (yield* RevitFleet).roster;
  const resolved = resolveRoster(
    roster,
    {
      documentKey: target.key,
      bridgeSessionId: target.session,
      documentFence: "fence" in target ? target.fence : undefined,
    },
    "native",
  );
  if (resolved instanceof Refused) return yield* resolved;
  const open = resolved.document;
  if (!open)
    return yield* refused(
      "document-closed",
      409,
      "No connected Revit session holds the requested document",
    );

  const bound = {
    ...parsed.data,
    run: run ?? crypto.randomUUID(),
    ...(design.data && { placement: design.data }),
  };
  const sessionAdmitted: AdmittedRehearsal = {
    run: bound.run,
    document: open.act.key,
    alternative,
    recipeSha256: normalizedRecipe,
    placement: design.data,
    execution: { kind: "session", openingFence: open.act.fence },
    inputs,
  };
  const fencedTarget: ExecutionTarget = {
    kind: "document",
    key: open.act.key,
    fence: open.act.fence,
    session: resolved.sessionId,
  };
  const answer = yield* (yield* RevitRead)
    .owned(NATIVE_KEY, { via: "rehearsal.run", request: bound, target: fencedTarget })
    .pipe(Effect.provide(FeedDepsNoopLayer));
  const first = yield* decoded(answer.body);

  const canLift = bindingMismatches(sessionAdmitted, first).length === 0 && forWorker(first);
  if (canLift) {
    const { raw, savedFile } = yield* inWorker(
      bound,
      open.path,
      resolved.session.year,
      open.act.key,
      first,
    );
    const workerOutcome = yield* decoded(raw);
    const workerRecipe =
      normalizedRecipe ??
      (rehearsalSha256Schema.safeParse(first.recipeSha256).success
        ? first.recipeSha256.toLowerCase()
        : null);
    const workerAdmitted: AdmittedRehearsal = {
      ...sessionAdmitted,
      recipeSha256: workerRecipe,
      execution: { kind: "worker", savedFile },
    };
    const kept = yield* ingestRehearsalOutcome(workerAdmitted, workerOutcome);
    return keptAnswer(kept);
  }

  const kept = yield* ingestRehearsalOutcome(sessionAdmitted, first);
  return keptAnswer(kept);
});

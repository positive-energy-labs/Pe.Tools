import type { ExecutionTarget } from "@pe/host-contracts/agent";
import { nativeRequestSchema } from "@pe/host-contracts/native-schemas";
import { Refused, RequestIdentity, RevitRead, resolveOpenDocument } from "@pe/host-core";
import {
  ingestRehearsalOutcome,
  publicOutcome,
  rehearsalSha256Schema,
  rehearsedPlacementSchema,
  revisionInputs,
} from "@pe/host-core/rehearsal";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { Effect } from "effect";
import { z } from "zod";

const NATIVE_KEY = "rehearsal.native-run";
const refused = (problem: string, status: number, message: string) =>
  new Refused({ problem, status, message });

export const dispatchRehearsal = Effect.fn("Rehearsal.dispatch")(function* (
  request: unknown,
  target: ExecutionTarget,
) {
  // Who may rehearse is who may keep local History (`localHistory`): Pea, or a person here.
  const { caller, readOnly } = yield* RequestIdentity;
  const local =
    caller.kind === "pea" || (caller.kind === "human" && ["local", "cli"].includes(caller.via));
  if (readOnly || !local)
    return yield* refused(
      "rehearsal.read-only",
      403,
      "A rehearsal keeps durable evidence; only Pea or a person at this host runs one.",
    );
  if (target.kind !== "document")
    return yield* refused("read.target", 409, "A rehearsal runs on one exact open document.");
  const parsed = nativeRequestSchema(NATIVE_KEY).safeParse(request);
  if (!parsed.success)
    return yield* refused("read.invalid", 400, `rehearsal.run: ${z.prettifyError(parsed.error)}`);
  const { alternative, run, recipeSha256, placement } = parsed.data;
  // Resolve the C# PlacementRehearsalRecipe defaults once, before dispatch.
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
  const { act, sessionId } = yield* resolveOpenDocument(target);
  const bound = {
    ...parsed.data,
    run: run ?? crypto.randomUUID(),
    ...(design.data && { placement: design.data }),
  };
  const answer = yield* (yield* RevitRead).native(NATIVE_KEY, {
    via: "rehearsal.run",
    request: bound,
    target: { kind: "document", ...act, session: sessionId },
  });
  const kept = yield* ingestRehearsalOutcome(
    {
      run: bound.run,
      document: act.key,
      openingFence: act.fence,
      alternative,
      recipeSha256: normalizedRecipe,
      placement: design.data,
      inputs,
    },
    answer.body,
  );
  return publicOutcome(kept);
}, Effect.provide(FeedDepsNoopLayer));

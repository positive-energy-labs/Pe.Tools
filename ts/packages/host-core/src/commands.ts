import { writeSealSchema } from "@pe/host-contracts/agent/write-intent";
import { z } from "zod";
/** Portable `defineCommand` and seal/preview helpers on `@pe/host-core`'s `Command<I, P>`. Zero Node imports. */
import { Effect } from "effect";

import type * as A from "@pe/host-contracts/agent";
import {
  sameOpenFence,
  workHandleSchema,
  workKey,
  writePreviewSchema,
} from "@pe/host-contracts/agent";
import { canonicalJson, sameJson } from "./journal/json.ts";
import type * as S from "./services.ts";
import { Refused, RevitRead } from "./services.ts";
import { sha256Hex } from "./sha256.ts";

type WriteSeal = z.infer<typeof writeSealSchema>;

export const valueHashOf = (value: unknown) => sha256Hex(canonicalJson(value));
const refuse = (problem: string, message: string, status = 409) =>
  new Refused({ problem, status, message });
export type CommandContract<I = unknown> = { readonly key: string; readonly input?: z.ZodType<I> };

export function defineCommand<I, P = unknown>(
  contract: CommandContract<I>,
  handlers: Pick<S.Command<I, P>, "bind" | "run" | "recover">,
): S.Command<I, P> {
  return {
    key: contract.key,
    bind: (raw, ctx) => {
      if (!contract.input) return handlers.bind(raw, ctx);
      const r = contract.input.safeParse(raw);
      return r.success
        ? handlers.bind(r.data, ctx)
        : Effect.fail(
            refuse(
              "input.invalid",
              r.error.issues.map((i) => i.message).join("; ") || "Invalid input",
              422,
            ),
          );
    },
    run: handlers.run,
    recover: handlers.recover,
  };
}

const uniq = <T>(xs: ReadonlyArray<T>): T[] =>
  [...new Set(xs.map((v) => canonicalJson(v)))].sort().map((v) => JSON.parse(v) as T);

export function computeWriteSeal(a: {
  caller: WriteSeal["caller"];
  request: unknown;
  input: unknown;
  work: A.WorkHandle;
  incarnation: unknown;
  documentMark: WriteSeal["documentMark"];
  consumed: ReadonlyArray<Exclude<A.Consumed, { kind: "document-mark" }>>;
  evidence: unknown;
}): WriteSeal {
  const deps = uniq(
    a.consumed.map((i) =>
      i.kind !== "work"
        ? i
        : {
            ...i,
            probe: { ...i.probe, paths: uniq(i.probe.paths), edits: uniq(i.probe.edits ?? []) },
          },
    ),
  );
  return {
    caller: a.caller,
    requestHash: sha256Hex(canonicalJson(a.request)),
    work: { handle: a.work, consumed: deps.filter((i) => i.kind === "work") },
    documentMark: a.documentMark,
    incarnation: a.incarnation,
    dependencies: sha256Hex(
      canonicalJson({ input: a.input, dependencies: deps, evidence: a.evidence }),
    ),
  };
}

/** Both seals record their own author. Only the reviewed inputs establish freshness. */
export const sealDiff = (prev: WriteSeal | undefined, next: WriteSeal): string[] =>
  (Object.keys(next) as (keyof WriteSeal)[]).filter(
    (k) => k !== "caller" && !sameJson(prev?.[k], next[k]),
  );

export function documentMarkOf(doc: S.FleetDocument): A.DocumentMark {
  if (!doc.connection)
    throw refuse("document.stale", "The connection to Revit was lost. Read again before applying.");
  return {
    ...doc.act,
    source: doc.source,
    changeRevision: doc.changeRevision,
    connection: doc.connection,
  };
}

/** The one mark equivalence: every field of the SDK basis, plus the connection that witnessed it. */
export const sameDocumentMark = (a: A.DocumentMark | undefined, b: A.DocumentMark) =>
  a?.key === b.key &&
  a.source === b.source &&
  sameOpenFence(a.fence, b.fence) &&
  a.changeRevision === b.changeRevision &&
  a.connection === b.connection;

export const sealedMarkProbe = (mark: A.DocumentMark): ReadonlyArray<A.Consumed> => [
  { kind: "document-mark", probe: mark, expected: true },
];

export const workWriteEnvelope = (
  p: {
    previewOnly: boolean;
    derivedRequest: unknown;
    evidence: unknown;
    input: Record<string, unknown>;
    seal: WriteSeal;
  },
  body?: unknown,
) => ({
  ...(p.previewOnly ? { evidence: p.evidence, authoredIntent: p.input } : {}),
  ...(body && typeof body === "object" ? (body as object) : {}),
  previewOnly: p.previewOnly,
  derivedRequest: p.derivedRequest,
  seal: p.seal,
});

export const resolveOpenDocument = (sel: Extract<A.ExecutionTarget, { kind: "document" }>) =>
  Effect.gen(function* () {
    const docs = (yield* (yield* RevitRead).documents).filter(
      (d) =>
        d.act.key === sel.key &&
        (!("fence" in sel) || sameJson(d.act.fence, sel.fence)) &&
        (!sel.session || d.sessionId === sel.session),
    );
    if (docs.length !== 1)
      return yield* refuse(
        docs.length ? "target.ambiguous" : "target.document-closed",
        docs.length
          ? `${sel.key} is open in several Revit sessions; name one`
          : `${sel.key} is not open in this exact lifetime`,
      );
    const openDoc = docs[0]!;
    return {
      openDoc,
      act: "fence" in sel ? { key: sel.key, fence: sel.fence } : openDoc.act,
      sessionId: openDoc.sessionId,
    };
  });

// Do not strip an unfamiliar dependency from a stored seal before checking it.
const reviewedPlan = writePreviewSchema.extend({ seal: z.strictObject(writeSealSchema.shape) });

/** Select before checking the outcome. A failed or refused review supersedes older plans too. */
export const selectPreviewReceipt = Effect.fn("Command.selectPreviewReceipt")(function* (
  { readReceipts, previewRef }: S.BindContext,
  previewKey: string,
  { act, sessionId }: { act: A.DocumentActTarget; sessionId: string },
  work: A.WorkHandle,
) {
  const rows = yield* readReceipts({ id: previewRef, document: act.key });
  const preview = rows.find((r) => {
    if (
      r.key !== previewKey ||
      r.target.kind !== "document" ||
      !("fence" in r.target) ||
      !sameOpenFence(r.target.fence, act.fence) ||
      (r.target.session && r.target.session !== sessionId)
    )
      return false;
    if (previewRef) return true;
    const handle = workHandleSchema.safeParse(r.input.work).data;
    return handle && workKey(handle.key) === workKey(work.key);
  });
  const plan = preview?.state === "succeeded" && reviewedPlan.safeParse(preview.result).data;
  if (!preview || !plan) return yield* refuse("preview.stale", "Plan the current Work first");
  if (plan.planRefusal)
    return yield* refuse(plan.planRefusalCode ?? "preview.refused", plan.planRefusal);
  return { preview, seal: plan.seal };
});

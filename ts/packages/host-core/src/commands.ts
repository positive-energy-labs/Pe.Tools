import { Work } from "./staged-plan.ts";
import { writeSealSchema } from "@pe/host-contracts/agent/verb-route";
import { z } from "zod";
import { Effect } from "effect";

import type * as A from "@pe/host-contracts/agent";
import {
  sameOpenFence,
  workHandleSchema,
  workKey,
  writePreviewSchema,
  everyRefusalCode,
  type RefusalCode,
} from "@pe/host-contracts/agent";
import { canonicalJson, overlaps, sameJson, setAt, valueAt } from "./journal/json.ts";
import type * as S from "./services.ts";
import { Refused, RevitRead, WorkRead } from "./services.ts";
import { sha256Hex } from "./sha256.ts";

type WriteSeal = z.infer<typeof writeSealSchema>;

export const valueHashOf = (value: unknown) => sha256Hex(canonicalJson(value));
const refuse = (problem: RefusalCode, message: string, status = 409) =>
  new Refused({ next: { kind: "again" }, problem, status, message });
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

export const consumedWorkSubset = Effect.fn("Command.consumedWorkSubset")(function* (
  handle: A.WorkHandle,
  doc: unknown,
  paths: readonly A.WorkPath[],
  liveRevision: number,
) {
  const read = yield* WorkRead;
  const scope = paths.map((path) => (path.at(-1) === "edit" ? path.slice(0, -1) : path));
  if (handle.revision !== liveRevision) {
    const history = yield* read.history(handle.key);
    if (
      handle.revision > liveRevision ||
      (history[0]?.base ?? liveRevision) > handle.revision ||
      history.some(
        ({ revision, record }) =>
          revision > handle.revision &&
          record.changes.some((change) => scope.some((path) => overlaps(change.path, path))),
      )
    )
      return yield* refuse(
        "preview.stale",
        `A reviewed cell changed after the plan. Read route:${handle.key.route} again, plan it again, and pass the new receipt's id as input.previewRef.`,
      );
  }
  const expected = paths.reduce<unknown>((subset, path) => {
    const cell = path.at(-1) === "edit" ? path.slice(0, -1) : path;
    return setAt(subset, cell, valueAt(doc, cell));
  }, {});
  const cells = paths.map((path) => ({
    work: handle.key,
    path,
    consumedAt: handle.revision,
    valueHash: valueHashOf(valueAt(doc, path)),
  }));
  const probe = { handle, paths: paths.map((path) => [...path]) };
  return {
    consumed: { kind: "work" as const, probe, expected: z.json().parse(expected) },
    cells,
  };
});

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
  const input =
    a.input && typeof a.input === "object" && !Array.isArray(a.input)
      ? Object.fromEntries(Object.entries(a.input).filter(([key]) => key !== "previewRef"))
      : a.input;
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
    dependencies: sha256Hex(canonicalJson({ input, dependencies: deps, evidence: a.evidence })),
  };
}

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

export const sameDocumentMark = (a: A.DocumentMark | undefined, b: A.DocumentMark) =>
  a?.key === b.key &&
  a.source === b.source &&
  sameOpenFence(a.fence, b.fence) &&
  a.changeRevision === b.changeRevision &&
  a.connection === b.connection;

interface BasisIdentity {
  readonly key: string;
  readonly source: string;
  readonly fence: A.OpenFence;
  readonly revision: number;
}
export const basisConflicts = (asked: BasisIdentity, own: BasisIdentity) =>
  [
    asked.key !== own.key && "key",
    asked.source !== own.source && "source",
    !sameOpenFence(asked.fence, own.fence) && "fence",
    asked.revision !== own.revision && "revision",
  ].filter((field): field is string => field !== false);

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
          ? `Document '${sel.key}' is open more than once. Resend with documentKey and session set to one of: ${docs.map((d) => d.sessionId).join(", ")}.`
          : `Document '${sel.key}' was closed or reopened since it was read. Find it again with find and resend with the documentKey it gives.`,
      );
    const openDoc = docs[0]!;
    return {
      openDoc,
      act: "fence" in sel ? { key: sel.key, fence: sel.fence } : openDoc.act,
      sessionId: openDoc.sessionId,
    };
  });

const reviewedPlan = writePreviewSchema.extend({ seal: z.strictObject(writeSealSchema.shape) });

export const selectPreviewReceipt = Effect.fn("Command.selectPreviewReceipt")(function* (
  ctx: S.BindContext,
  previewKey: string,
  { act, sessionId, mark }: { act: A.DocumentActTarget; sessionId: string; mark: A.DocumentMark },
  work: A.WorkHandle,
) {
  const { previewRef } = ctx;
  if (!previewRef)
    return yield* refuse(
      "preview.missing",
      `This write needs a reviewed plan. Run op:${previewKey} with the same input.work, then resend this with that receipt's id as input.previewRef.`,
    );
  const { receipt: preview } = yield* Work.inspectPlan(ctx, previewRef, mark);
  const stage = preview.key === "work.stagePlan" ? preview.input.payload : preview.input;
  const handle = workHandleSchema.safeParse(Object(stage).work).data;
  const plan = preview?.state === "succeeded" && reviewedPlan.safeParse(preview.result).data;
  if (
    !preview ||
    !plan ||
    preview.id !== previewRef ||
    (preview.key !== previewKey && preview.key !== "work.stagePlan") ||
    preview.target.kind !== "document" ||
    preview.target.key !== act.key ||
    !("fence" in preview.target) ||
    !sameOpenFence(preview.target.fence, act.fence) ||
    preview.target.session !== sessionId ||
    !handle ||
    workKey(handle.key) !== workKey(work.key)
  )
    return yield* refuse(
      "preview.stale",
      `Receipt ${previewRef} is not a finished ${previewKey} of this Work in this open document. Run op:${previewKey} again and pass the new receipt's id as input.previewRef.`,
    );
  const incarnation = plan.seal.incarnation;
  if (
    incarnation &&
    typeof incarnation === "object" &&
    "host" in incarnation &&
    incarnation.host !== ctx.incarnation
  )
    return yield* refuse(
      "preview.stale",
      "Host restarted after this review. Read the current Work and stage a new plan before committing.",
    );
  if (plan.planRefusal) {
    const { planRefusal, planRefusalCode: code = "preview.refused" } = plan;
    const known = everyRefusalCode.find((row) => row === code);
    return yield* known
      ? refuse(known, planRefusal)
      : refuse("preview.refused", `${code}: ${planRefusal}`);
  }
  return { preview, seal: plan.seal };
});

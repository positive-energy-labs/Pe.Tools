import { Effect } from "effect";
import { z } from "zod";
import type { workAdmissionSchema } from "@pe/host-contracts/agent/verb-route";
import {
  bindWork,
  workKey,
  suggestionsWaiting,
  suggestionsWaitingText,
  type WorkPath,
  type WorkHandle,
  type Consumed,
  type Footprint,
  type Claim,
  type VerbRoute,
  type DocumentActTarget,
  type DocumentMark,
  type SettingTierRead,
  type RefusalCode,
} from "@pe/host-contracts/agent";
import {
  computeWriteSeal,
  documentMarkOf,
  sameDocumentMark,
  defineCommand,
  Refused,
  resolveOpenDocument,
  sealDiff,
  sealedMarkProbe,
  selectPreviewReceipt,
  valueHashOf,
  Work,
  WorkRead,
  workWriteEnvelope,
  type BindContext,
  type Bound,
  type Command as CoreCommand,
  type RetirementCellSpec,
  type FeedDeps,
  type HomeRead,
  type RevitRead,
  type RequestIdentity,
  type SettingTier,
  type StepDispatched,
  type StepRunner,
} from "@pe/host-core";
import type { DocumentDecisions } from "@pe/host-core/decisions";

export type ProductDocumentMark = (act: DocumentActTarget) => Promise<DocumentMark>;

export const productRefusal = (
  message: string,
  problem: RefusalCode = "domain.refused",
  status = 409,
) => new Refused({ next: { kind: "again" }, problem, message, status });

const productFailure = (problem: RefusalCode) => (error: unknown) =>
  error instanceof Refused
    ? error
    : productRefusal(error instanceof Error ? error.message : String(error), problem);

export const productIO = <A>(problem: RefusalCode, run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: productFailure(problem) });

export const productTry = <A>(problem: RefusalCode, run: () => A) =>
  Effect.try({ try: run, catch: productFailure(problem) });

export const productDecode = <S extends z.ZodType>(
  schema: S,
  raw: unknown,
  problem: RefusalCode = "input.invalid",
): Effect.Effect<z.output<S>, Refused> => {
  const result = z.safeParse(schema, raw);
  return result.success
    ? Effect.succeed(result.data)
    : Effect.fail(productRefusal(result.error.message, problem, 422));
};

export const openProductDocument = Effect.fn("Product.openDocument")(function* (
  target: BindContext["target"],
) {
  if (target?.kind !== "document")
    return yield* productRefusal("Select an exact document lifetime", "missing");
  const resolved = yield* resolveOpenDocument(target);
  return {
    ...resolved,
    mark: yield* productTry("document.stale", () => documentMarkOf(resolved.openDoc)),
    target: { kind: "document" as const, ...resolved.act, session: resolved.sessionId },
  };
});

export const readProductWork = Effect.fn("Product.readWork")(function* <A>(
  schema: z.ZodType<A>,
  handle: WorkHandle,
) {
  const live = yield* (yield* WorkRead).get(handle.key);
  if (live.revision !== handle.revision)
    return yield* productRefusal(
      `Work moved to revision ${live.revision} since you read it. Read route:${handle.key.route} again and send its handle as input.work.`,
      "action.stale_revision",
    );
  return yield* productDecode(
    schema,
    live.revision === 0 ? (live.doc ?? {}) : live.doc,
    "work.invalid",
  );
});

export const consumedWork = (
  handle: WorkHandle,
  doc: unknown,
  paths: readonly WorkPath[] = [],
  edits?: readonly WorkPath[],
): Extract<Consumed, { kind: "work" }> => ({
  kind: "work",
  probe: {
    handle,
    paths: paths.map((p) => [...p]),
    ...(edits && { edits: edits.map((p) => [...p]) }),
  },
  expected: z.json().parse(doc),
});

const workValue = (doc: unknown, path: WorkPath) =>
  path.reduce<unknown>(
    (value, segment) =>
      value && typeof value === "object" ? Reflect.get(value, segment) : undefined,
    doc,
  );

export const editCell = (
  work: WorkHandle,
  doc: unknown,
  path: WorkPath,
): RetirementCellSpec | undefined => {
  const edit = [...path, "edit"];
  const value = workValue(doc, edit);
  return value == null
    ? undefined
    : {
        work: work.key,
        consumedAt: work.revision,
        path: edit,
        valueHash: valueHashOf(value),
      };
};

export const stepResult = (step: StepDispatched) => {
  const { outcome } = step;
  return outcome.kind === "succeeded"
    ? Effect.succeed(outcome.result)
    : Effect.fail(
        productRefusal(
          "message" in outcome ? outcome.message : "The operation was cancelled.",
          `step.${outcome.kind}`,
          outcome.kind === "failed"
            ? outcome.status
            : outcome.kind === "cancelled"
              ? 499
              : outcome.kind === "unknown"
                ? 503
                : 409,
        ),
      );
};

type ProductBindR = RevitRead | WorkRead | HomeRead | FeedDeps | RequestIdentity;
type Opening = Effect.Success<ReturnType<typeof openProductDocument>>;
export const verifyDocumentMark = Effect.fn("Product.verifyDocumentMark")(function* (
  opening: Opening,
  provider?: ProductDocumentMark,
) {
  const latest = provider
    ? yield* productIO("document.stale", () => provider(opening.act))
    : (yield* openProductDocument(opening.target)).mark;
  if (!sameDocumentMark(opening.mark, latest))
    return yield* productRefusal(
      "The document changed during review. Read and plan again.",
      "document.stale",
    );
});

export const toSettingTierReads = (tiers: readonly SettingTier[]): SettingTierRead[] =>
  tiers.map(({ home, at, sha256, value, problem }) => ({
    tier: home.tier,
    home: home.homeId,
    name: home.label,
    path: at.relPath,
    sha256,
    ...(value != null && { json: value }),
    ...(problem && { error: problem }),
  }));

type RecordArgs = Parameters<DocumentDecisions["record"]>;
export type DecidedValue = Omit<Extract<RecordArgs[0]["decision"], { kind: "value" }>, "kind">;
export const decisionCommand = <I extends { readonly saw: RecordArgs[0]["saw"] }>(
  contract: { readonly key: string; readonly input: z.ZodType<I> },
  decisions: DocumentDecisions,
  decide: (
    asked: I,
    target: Opening["target"]["key"],
  ) => Effect.Effect<DecidedValue, Refused, ProductBindR>,
) =>
  defineCommand<I, RecordArgs>(contract, {
    bind: Effect.fn("Product.bindDecision")(function* (asked, ctx) {
      const { target } = yield* openProductDocument(ctx.target);
      const decided = yield* decide(asked, target.key);
      return {
        prepared: [
          { decision: { kind: "value", ...decided }, saw: asked.saw },
          target,
          ctx.by.caller,
        ],
        target,
        claims: [],
        consumes: [],
        footprint: [],
      };
    }),
    run: (args) => Effect.map(decisions.record(...args), (result) => ({ result })),
  });

type ProductWriteContext<D> = BindContext &
  Opening & {
    readonly doc: D;
    readonly authored: unknown;
    readonly work: WorkHandle;
    readonly readWorks?: Record<string, WorkHandle>;
    readonly preview?: import("@pe/host-contracts/agent").ActionReceipt;
    readonly previewId: string;
    readonly bindEdit: (
      path: WorkPath,
      proof: NonNullable<RetirementCellSpec["proof"]>,
    ) => RetirementCellSpec[];
  };
type WorkAdmission = z.output<typeof workAdmissionSchema>;
type ProductPrepared = {
  readonly request: unknown;
  readonly evidence?: unknown;
  readonly note?: string | undefined;
  readonly diff?: unknown;
  readonly footprint?: Footprint;
  readonly consumes?: readonly Consumed[];
  readonly claims?: readonly Claim[];
};

export function productWorkWrite<D, P extends ProductPrepared>(
  contract: { key: string; input: z.ZodType<WorkAdmission>; verbRoute: VerbRoute },
  work: { route: string; schema: z.ZodType<D>; editable: readonly WorkPath[]; consumes?: WorkPath },
  mark: ProductDocumentMark | undefined,
  prepare: (ctx: ProductWriteContext<D>) => Effect.Effect<P, Refused, ProductBindR>,
  run?: (prepared: P, opening: Opening, step: StepRunner) => Effect.Effect<unknown, Refused>,
): CoreCommand<WorkAdmission, any> {
  const { phase, previewKey } = contract.verbRoute;
  const previewOnly = phase === "preview";
  return defineCommand(contract, {
    bind: (admission, ctx) =>
      Effect.gen(function* () {
        const opening = yield* openProductDocument(ctx.target);
        const handle = admission.work;
        if (workKey(handle.key) !== workKey(bindWork(work.route, opening.act.key)))
          return yield* productRefusal(
            `Expected ${work.route} Work for the selected document.`,
            "work.target",
          );
        const doc = yield* readProductWork(work.schema, handle);
        const paths = work.consumes ? [work.consumes] : [];
        const waiting = suggestionsWaiting(work.consumes ? workValue(doc, work.consumes) : doc);
        if (!previewOnly && waiting)
          return yield* productRefusal(
            suggestionsWaitingText(waiting, work.route),
            "work.suggestions-waiting",
          );
        const selected = previewOnly
          ? undefined
          : yield* selectPreviewReceipt(ctx, previewKey, opening, handle);
        const { kind } = contract.verbRoute;
        if (selected && selected.preview.stagedPlan?.kind !== kind)
          return yield* productRefusal("This plan belongs to another action.", "preview.stale");
        const authored = yield* productTry("domain.refused", () =>
          contract.verbRoute.derive(doc, admission),
        );
        const retirementCells: RetirementCellSpec[] = [];
        const p = yield* prepare({
          ...ctx,
          ...opening,
          doc,
          authored,
          work: handle,
          readWorks: admission.readWorks,
          preview: selected?.preview,
          previewId: selected?.preview.id ?? ctx.admissionId,
          bindEdit: (path, proof) => {
            const cell = !previewOnly && editCell(handle, doc, path);
            if (!cell) return [];
            const bound = { ...cell, proof };
            retirementCells.push(bound);
            return [bound];
          },
        });
        const consumes = [consumedWork(handle, doc, paths, work.editable), ...(p.consumes ?? [])];
        yield* verifyDocumentMark(opening, mark);
        const input = {
          ...(authored && typeof authored === "object" ? authored : {}),
          ...admission,
        };
        const seal = computeWriteSeal({
          caller: ctx.by.caller,
          request: p.request,
          input,
          work: handle,
          incarnation: { target: opening.target, host: ctx.incarnation },
          documentMark: opening.mark,
          evidence: p.evidence,
          consumed: consumes.filter(
            (item): item is Exclude<Consumed, { kind: "document-mark" }> =>
              item.kind !== "document-mark",
          ),
        });
        const changed = selected ? sealDiff(selected.seal, seal) : [];
        const reviewed = selected?.preview.stagedPlan;
        if (
          reviewed &&
          (valueHashOf(reviewed.payload) !== valueHashOf(p.request) ||
            (p.diff !== undefined && valueHashOf(p.diff) !== valueHashOf(reviewed.diff)))
        )
          return yield* productRefusal(
            "The reviewed request or diff changed. Stage it again.",
            "preview.stale",
          );
        if (changed.length)
          return yield* productRefusal(
            `Plan changed (${changed.join(", ")}). Run op:${previewKey} again and pass the new receipt's id as input.previewRef.`,
            "preview.stale",
          );
        return {
          retirementCells,
          prepared: {
            opening,
            p,
            kind,
            planId: ctx.admissionId,
            previewOnly,
            input,
            seal,
            derivedRequest: p.request,
            evidence: p.evidence,
          },
          target: opening.target,
          previewRef: selected?.preview.id,
          claims: previewOnly ? [] : (p.claims ?? []),
          consumes: [...consumes, ...sealedMarkProbe(seal.documentMark)],
          footprint: previewOnly
            ? []
            : (p.footprint ?? [{ kind: "document", key: opening.act.key }]),
        } satisfies Bound<unknown>;
      }),
    run: (bound, step) =>
      Effect.gen(function* () {
        const body = run ? yield* run(bound.p, bound.opening, step) : undefined;
        const { note } = bound.p;
        const result = { ...workWriteEnvelope(bound, body), ...(note && { note }) };
        return {
          result,
          stagedPlan: previewOnly
            ? Work.stagePlan(
                bound.planId,
                bound.kind,
                bound.opening.mark,
                bound.derivedRequest,
                bound.p.diff ?? body ?? bound.derivedRequest,
              )
            : undefined,
        };
      }),
  });
}

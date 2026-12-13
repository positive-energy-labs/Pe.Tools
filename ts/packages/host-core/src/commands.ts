/**
 * Portable command constructors (`defineCommand`, `defineWorkWrite`) and runtime-unforgeable
 * confirmation tokens on `@pe/host-core`'s single `Command<I, P>` contract. Zero Node imports.
 */
import { Effect } from "effect";
import type { z } from "zod";
import { sameCaller, workAdmissionSchema, writePreviewSchema } from "@pe/host-contracts/agent";
import type * as A from "@pe/host-contracts/agent";
import type { RequestIdentity, Sha256 } from "./ports.ts";
import { Refused, RevitRead, WorkRead } from "./services.ts";
import type * as S from "./services.ts";
import { sha256Hex } from "./sha256.ts";
import { canonicalJson, sameJson, valueAt } from "./journal/json.ts";

const tokenAuthority = Symbol("work-confirmation-token");
const refuse = (problem: string, message: string, status = 409) =>
  new Refused({ problem, status, message });

class WorkConfirmationTokenImpl implements S.WorkConfirmationToken {
  readonly #leaf: S.BoundRetirementLeaf;
  readonly workKey: A.WorkKey;
  readonly rev: number;
  readonly path: A.WorkPath;
  readonly valueHash: Sha256;
  readonly stepId: string | undefined;
  private constructor(leaf: S.BoundRetirementLeaf, authority: symbol) {
    if (authority !== tokenAuthority) throw new TypeError("Unforgeable confirmation token");
    this.#leaf = { ...leaf, path: Object.freeze([...leaf.path]) };
    this.workKey = leaf.work;
    this.rev = leaf.consumedAt;
    this.path = this.#leaf.path;
    this.valueHash = leaf.valueHash;
    this.stepId = leaf.stepId;
    Object.freeze(this);
  }
  static mint = (leaf: S.BoundRetirementLeaf): S.WorkConfirmationToken =>
    new WorkConfirmationTokenImpl(leaf, tokenAuthority);
  static inspect = (v: unknown): S.BoundRetirementLeaf | null =>
    typeof v === "object" && v !== null && #leaf in v
      ? { ...(v as WorkConfirmationTokenImpl).#leaf }
      : null;
}

export const isConfirmationToken = (v: unknown): v is S.WorkConfirmationToken =>
  WorkConfirmationTokenImpl.inspect(v) !== null;

export const verifyConfirmationToken = (
  token: unknown,
  bound: ReadonlyArray<S.BoundRetirementLeaf>,
): S.BoundRetirementLeaf | null => {
  const l = WorkConfirmationTokenImpl.inspect(token);
  if (!l) return null;
  return (
    bound.find(
      (e) =>
        e.consumedAt === l.consumedAt &&
        e.valueHash === l.valueHash &&
        e.stepId === l.stepId &&
        sameJson(e.work, l.work) &&
        sameJson(e.path, l.path),
    ) ?? null
  );
};

export interface CommandContract<I = unknown> {
  readonly key: string;
  readonly input?: z.ZodType<I>;
}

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

export type WorkAdmissionInput = z.output<typeof workAdmissionSchema>;
export type WorkWriteContract = {
  readonly key: string;
  readonly input?: z.ZodType;
  readonly writeBoundary: A.WriteBoundaryBinding;
};
export type DocumentMarkObservation = Pick<
  A.WriteSeal["documentMark"],
  "observedSince" | "changedAt"
>;
export type WorkWriteBindContext = S.BindContext & {
  readonly work: A.WorkHandle;
  readonly doc: unknown;
  readonly revision: number;
  readonly act: A.DocumentActTarget;
  readonly sessionId: string;
  readonly phase: A.WriteBoundaryBinding["phase"];
  readonly mintToken: (path: A.WorkPath, stepId?: string) => S.WorkConfirmationToken;
};
export type WorkWriteBound<P> = {
  readonly prepared: P;
  readonly seal: { readonly request: unknown; readonly evidence: unknown };
  readonly claims?: ReadonlyArray<A.Claim>;
  readonly consumes?: ReadonlyArray<A.Consumed>;
  readonly footprint: A.Footprint;
  readonly held?: { readonly kind: S.HeldActionKind; readonly message: string } | null;
};
type WorkBindR = RevitRead | WorkRead | S.HomeRead | S.FeedDeps | RequestIdentity;
export type WorkWriteHandlers<D, P> = {
  readonly bind: (
    derived: D,
    ctx: WorkWriteBindContext,
  ) => Effect.Effect<WorkWriteBound<P>, Refused, WorkBindR>;
  readonly run: (
    prepared: P,
    step: S.StepRunner,
    derived: D,
  ) => Effect.Effect<S.CommandRunResult, Refused>;
  readonly previewRun?: (
    prepared: P,
    step: S.StepRunner,
    derived: D,
  ) => Effect.Effect<S.CommandRunResult, Refused>;
  readonly recover?: (
    prepared: P,
    recovery: S.StepRecovery,
  ) => Effect.Effect<S.CommandRunResult, Refused>;
  readonly observeDocumentMark?: (
    act: A.DocumentActTarget,
  ) => Effect.Effect<DocumentMarkObservation, Refused>;
};

const canonicalSet = <T>(values: ReadonlyArray<T>): T[] =>
  [...new Set(values.map((v) => canonicalJson(v)))].sort().map((v) => JSON.parse(v) as T);

export function computeWriteSeal(args: {
  readonly caller: A.WriteSeal["caller"];
  readonly request: unknown;
  readonly input: unknown;
  readonly work: A.WorkHandle;
  readonly incarnation: unknown;
  readonly documentMark: A.WriteSeal["documentMark"];
  readonly consumed: ReadonlyArray<Exclude<A.Consumed, { kind: "document-mark" }>>;
  readonly evidence: unknown;
}): A.WriteSeal {
  const deps = canonicalSet(
    args.consumed.map((i) =>
      i.kind !== "work"
        ? i
        : {
            ...i,
            probe: {
              ...i.probe,
              paths: canonicalSet(i.probe.paths),
              edits: canonicalSet(i.probe.edits ?? []),
            },
          },
    ),
  );
  return {
    caller: args.caller,
    requestHash: sha256Hex(canonicalJson(args.request)),
    work: { handle: args.work, consumed: deps.filter((i) => i.kind === "work") },
    documentMark: args.documentMark,
    incarnation: args.incarnation,
    dependencies: sha256Hex(
      canonicalJson({ input: args.input, dependencies: deps, evidence: args.evidence }),
    ),
  };
}

export const sealDiff = (prev: A.WriteSeal | undefined, next: A.WriteSeal): string[] =>
  [...new Set([...Object.keys(prev ?? {}), ...Object.keys(next)])].filter((k) =>
    k === "caller"
      ? !sameCaller(prev?.caller, next.caller)
      : canonicalJson({ v: prev?.[k as keyof A.WriteSeal] }) !==
        canonicalJson({ v: next[k as keyof A.WriteSeal] }),
  );

export const sealedMarkProbe = (
  key: A.DocumentActTarget["key"],
  seal: A.WriteSeal | undefined,
): ReadonlyArray<A.Consumed> => {
  const m = seal?.documentMark;
  return m
    ? [
        {
          kind: "document-mark",
          probe: { key, sealed: { observedSince: m.observedSince, changedAt: m.changedAt } },
          expected: true,
        },
      ]
    : [];
};

export const workWriteEnvelope = (
  p: {
    readonly previewOnly: boolean;
    readonly derivedRequest: unknown;
    readonly evidence: unknown;
    readonly input: Record<string, unknown>;
    readonly seal: A.WriteSeal;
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

const sealOf = (r: A.ActionReceipt | undefined) =>
  r?.state === "succeeded" ? (r.result as { seal?: A.WriteSeal } | null)?.seal : undefined;

export function selectPreviewReceipt(
  newestFirst: ReadonlyArray<A.ActionReceipt>,
  previewKey: string,
  act: A.DocumentActTarget,
  caller: A.WriteSeal["caller"],
  previewRef?: string,
): { readonly preview: A.ActionReceipt; readonly seal: A.WriteSeal | undefined } | Refused {
  const previews = newestFirst.filter(
    (r) =>
      r.key === previewKey &&
      r.state === "succeeded" &&
      r.target.kind === "document" &&
      r.target.key === act.key &&
      (!("fence" in r.target) || sameJson(r.target.fence, act.fence)),
  );
  const latest = previewRef ? previews.find((r) => r.id === previewRef) : previews[0];
  const parsed = latest?.state === "succeeded" ? writePreviewSchema.safeParse(latest.result) : null;
  if (parsed?.success && parsed.data.planRefusal)
    return refuse(parsed.data.planRefusalCode ?? "preview.refused", parsed.data.planRefusal);
  const match = previewRef
    ? latest && sameCaller(sealOf(latest)?.caller, caller)
      ? latest
      : undefined
    : previews.find((r) => sameCaller(sealOf(r)?.caller, caller));
  if (match) return { preview: match, seal: sealOf(match) };
  return previews.length > 0 && !previewRef
    ? refuse("preview.caller", "Plan belongs to another caller; plan the current Work first")
    : refuse("preview.stale", "Plan the current Work first");
}

export function defineWorkWrite<D = Record<string, unknown>, P = unknown>(
  contract: WorkWriteContract,
  handlers: WorkWriteHandlers<D, P>,
) {
  const wb = contract.writeBoundary;
  const previewOnly = wb.phase === "preview";
  const bind = ({ work, readWorks }: WorkAdmissionInput, ctx: S.BindContext) =>
    Effect.gen(function* () {
      if (ctx.target?.kind !== "document")
        return yield* refuse("target.document-required", "Exact document target is required", 422);
      const { openDoc, act, sessionId } = yield* resolveOpenDocument(ctx.target);
      const stored = yield* (yield* WorkRead).get(work.key);
      if (stored.revision !== work.revision)
        return yield* refuse(
          "work.stale",
          `Work revision moved (${work.revision} vs ${stored.revision})`,
        );
      const derived = yield* Effect.try({
        try: () => wb.derive(stored.doc),
        catch: (e) => refuse("work.unstaged", e instanceof Error ? e.message : String(e), 422),
      });
      const input: Record<string, unknown> = {
        ...(derived && typeof derived === "object" ? (derived as object) : {}),
        work,
        ...(readWorks ? { readWorks } : {}),
      };
      const receipts = previewOnly ? [] : yield* ctx.readReceipts({ document: act.key });
      const chosen = previewOnly
        ? null
        : selectPreviewReceipt(receipts, wb.previewKey, act, ctx.by.caller, ctx.previewRef);
      if (chosen instanceof Refused) return yield* chosen;
      const leaves: S.BoundRetirementLeaf[] = [];
      const mintToken = (path: A.WorkPath, stepId?: string): S.WorkConfirmationToken => {
        if (previewOnly) throw new TypeError("Cannot mint confirmation tokens during preview");
        const val = valueAt(stored.doc, path);
        if (val === undefined) throw new TypeError(`Absent Work path ${path.join(".")}`);
        const leaf: S.BoundRetirementLeaf = {
          ...(stepId ? { stepId } : {}),
          work: work.key,
          consumedAt: stored.revision,
          path: [...path],
          valueHash: sha256Hex(canonicalJson(val)),
        };
        leaves.push(leaf);
        return WorkConfirmationTokenImpl.mint(leaf);
      };
      const p = yield* handlers.bind(input as D, {
        ...ctx,
        previewRef: chosen?.preview.id ?? ctx.previewRef,
        work,
        doc: stored.doc,
        revision: stored.revision,
        act,
        sessionId,
        phase: wb.phase,
        mintToken,
      });
      const mark = handlers.observeDocumentMark
        ? yield* handlers.observeDocumentMark(act)
        : { observedSince: null, changedAt: openDoc.changeRevision };
      const seal = computeWriteSeal({
        caller: ctx.by.caller,
        request: p.seal.request,
        input,
        work,
        incarnation: { target: act.key, sessionId, hostIncarnation: ctx.incarnation },
        documentMark: { key: act.key, fence: act.fence, ...mark },
        consumed: (p.consumes ?? []).filter(
          (i): i is Exclude<A.Consumed, { kind: "document-mark" }> => i.kind !== "document-mark",
        ),
        evidence: p.seal.evidence,
      });
      const changed = previewOnly ? [] : sealDiff(chosen?.seal, seal);
      if (changed.length > 0)
        return yield* refuse("preview.stale", `Plan changed; plan again (${changed.join(", ")})`);
      const receiptClaim = chosen ? [{ kind: "receipt" as const, id: chosen.preview.id }] : [];
      return {
        prepared: {
          input,
          value: p.prepared,
          derivedRequest: p.seal.request,
          evidence: p.seal.evidence,
          seal,
          previewOnly,
        },
        claims: previewOnly ? [] : [...(p.claims ?? []), ...receiptClaim],
        consumes: [...(p.consumes ?? []), ...sealedMarkProbe(act.key, chosen?.seal)],
        footprint: previewOnly ? [] : p.footprint,
        target: { kind: "document" as const, key: act.key, fence: act.fence, session: sessionId },
        previewRef: chosen?.preview.id,
        held: p.held,
        boundRetirements: leaves.length ? leaves : undefined,
      };
    });
  return defineCommand(
    { key: contract.key, input: workAdmissionSchema },
    {
      bind,
      run: (p, step) =>
        Effect.gen(function* () {
          const fn = p.previewOnly ? handlers.previewRun : handlers.run;
          const ans = fn ? yield* fn(p.value, step, p.input as D) : undefined;
          return {
            result: workWriteEnvelope(p, ans?.result),
            confirmedRetirement: ans?.confirmedRetirement,
            confirmedTokens: ans?.confirmedTokens,
          };
        }),
      recover: handlers.recover ? (p, rec) => handlers.recover!(p.value, rec) : undefined,
    },
  );
}

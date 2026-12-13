/** Portable `defineCommand`, `defineWorkWrite`, and seal/preview helpers on `@pe/host-core`'s `Command<I, P>`. Zero Node imports. */
import { Effect } from "effect";
import type { z } from "zod";
import { sameCaller, writePreviewSchema } from "@pe/host-contracts/agent";
import type * as A from "@pe/host-contracts/agent";
import type { RequestIdentity } from "./ports.ts";
import { Refused, RevitRead } from "./services.ts";
import type * as S from "./services.ts";
import { sha256Hex } from "./sha256.ts";
import { canonicalJson, sameJson } from "./journal/json.ts";
import {
  attachBoundAuthority,
  isConfirmationToken,
  mintLeafToken,
  valueHashOf,
  type BoundCellRecord,
} from "./journal/confirmation.ts";

export { isConfirmationToken, valueHashOf };
const refuse = (problem: string, message: string, status = 409) =>
  new Refused({ problem, status, message });
export type CommandContract<I = unknown> = { readonly key: string; readonly input?: z.ZodType<I> };
type BindR = RevitRead | S.WorkRead | S.HomeRead | S.FeedDeps | RequestIdentity;
type WorkRun = Omit<S.CommandRunResult, "confirmedRetirement">;
type MintFn = (cell: S.RetirementCellSpec) => S.ConfirmationToken;

export function defineCommand<I, P = unknown>(
  contract: CommandContract<I>,
  handlers: Pick<S.Command<I, P>, "bind" | "run" | "recover">,
): S.Command<I, P> {
  return {
    key: contract.key,
    bind: (raw, ctx) => {
      if (!contract.input) return handlers.bind(raw, ctx);
      const r = contract.input.safeParse(raw);
      const err = r.success
        ? ""
        : r.error.issues.map((i) => i.message).join("; ") || "Invalid input";
      return r.success
        ? handlers.bind(r.data, ctx)
        : Effect.fail(refuse("input.invalid", err, 422));
    },
    run: handlers.run,
    recover: handlers.recover,
  };
}

/** Single-bind Work-write command with deeply frozen, runtime-unforgeable confirmation tokens. */
export function defineWorkWrite<I = unknown, P = unknown>(
  contract: CommandContract<I>,
  handlers: {
    readonly bind: (
      input: I,
      ctx: S.BindContext & { readonly mintConfirmation: MintFn },
    ) => Effect.Effect<Omit<S.Bound<P>, "retire">, Refused, BindR>;
    readonly run: (prepared: P, step: S.StepRunner) => Effect.Effect<WorkRun, Refused>;
    readonly recover?: (prepared: P, recovery: S.StepRecovery) => Effect.Effect<WorkRun, Refused>;
  },
): S.Command<I, P> {
  return defineCommand(contract, {
    bind: (input, ctx) =>
      Effect.suspend(() => {
        const bindId = Symbol(`bind:${contract.key}`);
        let active = true;
        const cells: BoundCellRecord[] = [];
        const revoke = () => void (active = false);
        const mintConfirmation: MintFn = (cell) => {
          if (!active)
            throw new Error(
              `ConfirmationToken mint for '${contract.key}' was revoked after bind() exited.`,
            );
          const { token, record } = mintLeafToken(bindId, cells.length, cell);
          cells.push(record);
          return token;
        };
        let handoff = false;
        let effect: Effect.Effect<Omit<S.Bound<P>, "retire">, Refused, BindR>;
        try {
          effect = handlers.bind(input, { ...ctx, mintConfirmation });
          if (!Effect.isEffect(effect))
            throw new TypeError(`defineWorkWrite('${contract.key}').bind must return an Effect.`);
          handoff = true;
        } finally {
          if (!handoff) revoke();
        }
        return effect.pipe(
          Effect.map((bound) => {
            revoke();
            const sealed: S.Bound<P> = { ...bound };
            attachBoundAuthority(sealed, { bindId, cells: Object.freeze([...cells]) });
            return sealed;
          }),
          Effect.ensuring(Effect.sync(revoke)),
        );
      }),
    run: handlers.run,
    recover: handlers.recover,
  });
}

const uniq = <T>(xs: ReadonlyArray<T>): T[] =>
  [...new Set(xs.map((v) => canonicalJson(v)))].sort().map((v) => JSON.parse(v) as T);

export function computeWriteSeal(a: {
  caller: A.WriteSeal["caller"];
  request: unknown;
  input: unknown;
  work: A.WorkHandle;
  incarnation: unknown;
  documentMark: A.WriteSeal["documentMark"];
  consumed: ReadonlyArray<Exclude<A.Consumed, { kind: "document-mark" }>>;
  evidence: unknown;
}): A.WriteSeal {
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
  if (!m) return [];
  const sealed = { observedSince: m.observedSince, changedAt: m.changedAt };
  return [{ kind: "document-mark", probe: { key, sealed }, expected: true }];
};

export const workWriteEnvelope = (
  p: {
    previewOnly: boolean;
    derivedRequest: unknown;
    evidence: unknown;
    input: Record<string, unknown>;
    seal: A.WriteSeal;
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
    if (docs.length !== 1) {
      const code = docs.length ? "target.ambiguous" : "target.document-closed";
      const msg = docs.length
        ? `${sel.key} is open in several Revit sessions; name one`
        : `${sel.key} is not open in this exact lifetime`;
      return yield* refuse(code, msg);
    }
    const openDoc = docs[0]!;
    const act = "fence" in sel ? { key: sel.key, fence: sel.fence } : openDoc.act;
    return { openDoc, act, sessionId: openDoc.sessionId };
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

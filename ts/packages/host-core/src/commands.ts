import { writeSealSchema } from "@pe/host-contracts/agent/write-intent";
import { z } from "zod";
/** Portable `defineCommand`, `defineWorkWrite`, and seal/preview helpers on `@pe/host-core`'s `Command<I, P>`. Zero Node imports. */
import { Effect } from "effect";

import type * as A from "@pe/host-contracts/agent";
import { sameCaller, sameOpenFence, writePreviewSchema } from "@pe/host-contracts/agent";
import { resolveRoster } from "./fleet/revit-read.ts";
import * as C from "./journal/confirmation.ts";
import { canonicalJson, sameJson } from "./journal/json.ts";
import type { RequestIdentity } from "./ports.ts";
import type * as S from "./services.ts";
import { Refused, RevitRead } from "./services.ts";
import { sha256Hex } from "./sha256.ts";

type WriteSeal = z.infer<typeof writeSealSchema>;

export const { isConfirmationToken, valueHashOf } = C;
/** Bind and preview refusals come before the command dispatches anything. */
const refuse = (problem: string, message: string, status = 409) =>
  new Refused({ problem, status, message, dispatched: "no" });
export type CommandContract<I = unknown> = { readonly key: string; readonly input?: z.ZodType<I> };
type BindR = RevitRead | S.WorkRead | S.HomeRead | S.FeedDeps | RequestIdentity;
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

/** Single-bind Work-write command with deeply frozen, runtime-unforgeable confirmation tokens. */
export function defineWorkWrite<I = unknown, P = unknown>(
  contract: CommandContract<I>,
  handlers: {
    readonly bind: (
      input: I,
      ctx: S.BindContext & { readonly mintConfirmation: MintFn },
    ) => Effect.Effect<S.Bound<P>, Refused, BindR>;
    readonly run: (prepared: P, step: S.StepRunner) => Effect.Effect<S.CommandRunResult, Refused>;
    readonly recover?: (
      prepared: P,
      recovery: S.StepRecovery,
    ) => Effect.Effect<S.CommandRunResult, Refused>;
  },
): S.Command<I, P> {
  return defineCommand(contract, {
    bind: (input, ctx) =>
      Effect.suspend(() => {
        const bindId = Symbol(`bind:${contract.key}`);
        let active = true;
        const cells: C.BoundCellRecord[] = [];
        const revoke = () => void (active = false);
        const mintConfirmation: MintFn = (cell) => {
          if (!active)
            throw new Error(
              `ConfirmationToken mint for '${contract.key}' was revoked after bind() exited.`,
            );
          const { token, record } = C.mintLeafToken(bindId, cells.length, cell);
          cells.push(record);
          return token;
        };
        let handoff = false;
        let effect: Effect.Effect<S.Bound<P>, Refused, BindR>;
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
            C.attachBoundAuthority(sealed, { bindId, cells: Object.freeze([...cells]) });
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

export const sealDiff = (prev: WriteSeal | undefined, next: WriteSeal): string[] =>
  [...new Set([...Object.keys(prev ?? {}), ...Object.keys(next)])].filter((k) =>
    k === "caller"
      ? !sameCaller(prev?.caller, next.caller)
      : canonicalJson({ v: prev?.[k as keyof WriteSeal] }) !==
        canonicalJson({ v: next[k as keyof WriteSeal] }),
  );

export const sealedMarkProbe = (
  key: A.DocumentActTarget["key"],
  seal: WriteSeal | undefined,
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
    const roster = yield* (yield* RevitRead).roster;
    const fence = "fence" in sel ? sel.fence : undefined;
    // The shared resolver owns selection (SCT-56): a bare key waits for every session's inventory.
    // A fence names one opening by itself, so it scopes to the session that reports it.
    const holder = fence
      ? roster.documents.find((d) => d.act.key === sel.key && sameOpenFence(d.act.fence, fence))
      : undefined;
    const found = resolveRoster(roster, {
      documentKey: sel.key,
      bridgeSessionId: sel.session ?? holder?.sessionId,
      documentFence: fence,
    });
    if (found instanceof Refused && found.problem === "ambiguous")
      return yield* refuse(
        "target.ambiguous",
        `${sel.key} is open in several Revit sessions; name one`,
      );
    if (found instanceof Refused && found.problem !== "document-inventory-incomplete")
      return yield* refuse(
        "target.document-closed",
        `${sel.key} is not open in this exact lifetime`,
      );
    if (found instanceof Refused) return yield* found;
    const openDoc = found.document!;
    return {
      openDoc,
      act: "fence" in sel ? { key: sel.key, fence: sel.fence } : openDoc.act,
      sessionId: openDoc.sessionId,
    };
  });

const sealOf = (r: A.ActionReceipt | undefined) =>
  r?.state === "succeeded" ? (r.result as { seal?: WriteSeal } | null)?.seal : undefined;

export function selectPreviewReceipt(
  newestFirst: ReadonlyArray<A.ActionReceipt>,
  previewKey: string,
  act: A.DocumentActTarget,
  caller: WriteSeal["caller"],
  previewRef?: string,
): { readonly preview: A.ActionReceipt; readonly seal: WriteSeal | undefined } | Refused {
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

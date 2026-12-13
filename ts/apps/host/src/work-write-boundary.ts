import { Effect } from "effect";
import { z } from "zod";
import * as Core from "@pe/host-core";
import * as A from "@pe/host-contracts/agent";
import { tools } from "@pe/product-catalog/actions";
import * as P from "@pe/host-internal/product";
import type { DocumentMarks } from "./document-marks.ts";
import { fleetLifetime, fleetOpenAct } from "./fleet-helpers.ts";

const preparedSchema = z.object({
  input: z.record(z.string(), z.unknown()),
  value: z.unknown(),
  seal: A.writeResponseSchema.shape.seal,
  previewOnly: z.boolean(),
});

type WorkSpec = NonNullable<A.Tool["work"]> & { schema: z.ZodType<Record<string, unknown>> };
type RouteSpec = A.RouteStateSpec<z.ZodType>;
const workSpec = (route: string, registered?: RouteSpec) =>
  (registered ??
    (Object.values(tools) as readonly A.Tool[]).find((t) => t.work?.route === route)
      ?.work) as WorkSpec;
type Workspace = { spec(route: string): RouteSpec | undefined };
const specFor =
  (route: string, fixed: WorkSpec | undefined, ws?: Workspace) => (h: A.WorkHandle) => {
    if (route !== A.ANY_ROUTE) return fixed!;
    const s = ws?.spec(h.key.route) ?? workSpec(h.key.route);
    if (!s) throw P.refused(`No Work is registered for route ${h.key.route}`, "work.unavailable");
    return s as WorkSpec;
  };

/** Primitive 1 on the host: read the authored cells of the admitted Work, derive the input. */
async function deriveFromWork(
  ctx: P.CommandContext,
  definition: A.Command,
  hooks: A.WorkIntentBinding,
  specOf: (handle: A.WorkHandle) => WorkSpec,
  fleet: P.CommandFleet,
) {
  const { work, readWorks } = A.workAdmissionSchema.parse(
    definition.input.parse(ctx.admission.input),
  );
  const selected = ctx.admission.target;
  if (selected.kind !== "document") throw P.refused("Exact document required");
  const target = selected.key;
  const observed = await fleetLifetime(fleet, "fence" in selected ? selected : target, false);
  const act =
    "fence" in selected
      ? { key: target, fence: selected.fence }
      : // effect-edge: island, phase 5
        fleetOpenAct(await Effect.runPromise(fleet.roster), target, observed.session.sessionId);
  if (!act) throw P.refused("The document's open lifetime has no fence yet", "missing");
  const spec = specOf(work);
  const doc = (await ctx.selectWork(spec, work, (_doc, cells) => ({
    cells: cells.filter(({ cell }) => cell.edit).map(({ path }) => path),
    facts: Object.keys(_doc as object)
      .filter((name) => name !== "writeIntent")
      .map((name) => [name]),
    edits: spec.editable,
  }))) as { writeIntent?: Record<string, { edit?: { value: Record<string, unknown> } }> };
  return {
    work,
    input: { ...(hooks.derive(doc) as object), work, ...(readWorks ? { readWorks } : {}) },
    target,
    observed,
    act,
  };
}
const withInput = (ctx: P.CommandContext, input: Record<string, unknown>): P.CommandContext => ({
  ...ctx,
  admission: { ...ctx.admission, input },
});
const intentPrepared = z.object({ input: z.record(z.string(), z.unknown()), value: z.unknown() });
export function workIntentBoundary(
  executor: P.CommandExecutor,
  bridge: P.CommandFleet,
  _deps: { marks?: DocumentMarks } = {},
): P.CommandExecutor {
  const definition = executor.definition as A.Command & { workIntent: A.WorkIntentBinding };
  const hooks = definition.workIntent;
  if (typeof hooks?.derive !== "function")
    throw Error("Work command requires a typed derive binding");
  const spec = workSpec(hooks.route);
  return {
    ...executor,
    boundary: "work",
    prepared: intentPrepared,
    bind: async (ctx) => {
      const { input } = await deriveFromWork(ctx, definition, hooks, () => spec, bridge);
      const bound = await executor.bind(withInput(ctx, input));
      const prepare = () =>
        Effect.map(
          P.bindingStep(() => bound.prepare?.()),
          (v) => ({ input, value: executor.prepared.parse(v) }),
        );
      return { ...bound, prepare };
    },
    run: (ctx, execution) => {
      const p = intentPrepared.parse(execution.prepared);
      return executor.run(withInput(ctx, p.input), { ...execution, prepared: p.value });
    },
    retire: retireWith(executor.retire, (p) => intentPrepared.parse(p)),
    recover: executor.recover
      ? (s, p, t) => executor.recover!(s, intentPrepared.parse(p).value, t)
      : undefined,
  };
}

/** Forward a wrapped declaration over the boundary's own prepared value and derived input. */
const retireWith = (
  retire: P.RetirementDeclaration | undefined,
  unwrap: (prepared: unknown) => { value: unknown; input: Record<string, unknown> } | undefined,
): P.RetirementDeclaration | undefined =>
  retire &&
  ((prepared, outcomes) => {
    const p = unwrap(prepared);
    return p ? retire(p.value, outcomes, p.input) : [];
  });

// TODO: docs/features/routes/LEDGER.md#s3-native-seal Prove plan/refetch/apply in browser against a controlled Revit session.
/** Keep native derivation/recovery in its owner; admit only authored, revisioned Work. */
export function workWriteBoundary(
  executor: P.CommandExecutor,
  bridge: P.CommandFleet,
  deps: { marks?: DocumentMarks; workspace?: Workspace } = {},
  registeredWork?: A.RouteStateSpec<z.ZodType>,
  /** The preview entry has its own executor (a native plan leaf); otherwise it is synthesized. */
  ownsPreview = false,
): P.CommandExecutor {
  const definition = executor.definition as A.Command & {
    authoredInput: z.ZodType;
    writeBoundary: A.WriteBoundaryBinding;
  };
  const hooks = definition.writeBoundary;
  if (hooks?.phase !== "preview" && hooks?.phase !== "apply")
    throw Error("Write command requires a preview or apply phase");
  if (typeof hooks.derive !== "function" || typeof hooks.preview !== "function")
    throw Error("Write command requires typed derive and preview bindings");
  if (!executor.seal) throw Error("Write command requires a producer-owned seal projection");
  const project = executor.seal;
  const specOf = specFor(
    hooks.route,
    hooks.route === A.ANY_ROUTE ? undefined : workSpec(hooks.route, registeredWork),
    deps.workspace,
  );
  return {
    ...executor,
    boundary: "work",
    prepared: preparedSchema,
    bind: async (ctx) => {
      const marks = deps.marks!;
      const previewOnly = hooks.phase === "preview";
      const { work, input, target, observed, act } = await deriveFromWork(
        ctx,
        definition,
        hooks,
        specOf,
        bridge,
      );
      const chosen = previewOnly
        ? null
        : Core.selectPreviewReceipt(
            [...ctx.read.receipts()].reverse(),
            hooks.previewKey,
            act,
            ctx.caller,
          );
      const preview = chosen instanceof Core.Refused ? undefined : chosen?.preview;
      const previewSeal = chosen instanceof Core.Refused ? undefined : chosen?.seal;
      const derivedContext = withInput(ctx, input);
      derivedContext.admission.id = !previewOnly && preview ? preview.id : ctx.admission.id;
      const bound = await executor.bind(derivedContext);
      const prepare = Effect.fn("WorkWriteBoundary.prepare")(function* () {
        const value = executor.prepared.parse(yield* P.bindingStep(() => bound.prepare?.()));
        if (!previewOnly && !preview)
          throw P.refused("Plan the current Work first", "preview.stale");
        const consumed = [...ctx.consumed, ...(bound.consumes ?? [])].filter(
          (i): i is Exclude<A.Consumed, { kind: "document-mark" }> => i.kind !== "document-mark",
        );
        const { request, evidence } = project(value);
        yield* P.io(async () => marks.settled?.());
        const documentMark = {
          key: act.key,
          fence: act.fence,
          observedSince: marks.observedSince ?? null,
          changedAt: marks.changedAt(act.key),
        };
        const seal = Core.computeWriteSeal({
          caller: ctx.caller,
          request,
          input,
          work,
          incarnation: { target, process: observed.process },
          documentMark,
          consumed,
          evidence,
        });
        const changed = Core.sealDiff(previewSeal, seal);
        if (!previewOnly && changed.length)
          throw P.refused(
            `Plan changed; plan the current Work again (${changed.join(", ")})`,
            "preview.stale",
          );
        return { input, value, seal, previewOnly };
      });
      const receiptClaim = preview ? [{ kind: "receipt" as const, id: preview.id }] : [];
      return {
        ...bound,
        consumes: [...(bound.consumes ?? []), ...Core.sealedMarkProbe(target, previewSeal)],
        effects: previewOnly ? [] : bound.effects,
        claims: previewOnly ? [] : [...(bound.claims ?? []), ...receiptClaim],
        preflight: previewOnly ? undefined : () => Effect.asVoid(prepare()),
        prepare,
      };
    },
    run: (ctx, execution) =>
      Effect.gen(function* () {
        const p = preparedSchema.parse(execution.prepared);
        const proj = project(p.value);
        const body =
          p.previewOnly && !ownsPreview
            ? undefined
            : yield* executor.run(withInput(ctx, p.input), { ...execution, prepared: p.value });
        return Core.workWriteEnvelope(
          { ...p, derivedRequest: proj.request, evidence: proj.evidence },
          body,
        );
      }),
    retire: retireWith(executor.retire, (p) => {
      const parsed = preparedSchema.parse(p);
      return parsed.previewOnly ? undefined : parsed;
    }),
    recover: executor.recover
      ? (s, p, t) => executor.recover!(s, preparedSchema.parse(p).value, t)
      : undefined,
  };
}

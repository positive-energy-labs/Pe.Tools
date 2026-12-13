import { Effect } from "effect";
import {
  computeWriteSeal,
  Refused,
  sealDiff,
  sealedMarkProbe,
  selectPreviewReceipt,
  workWriteEnvelope,
} from "@pe/host-core";
import { type DocumentMarks } from "./document-marks.ts";
import { fleetLifetime, fleetOpenAct } from "./fleet-helpers.ts";
import { z } from "zod";
import {
  writeResponseSchema,
  workAdmissionSchema,
  ANY_ROUTE,
  type Tool,
  type WorkHandle,
  type Consumed,
  type WorkIntentBinding,
  type WriteBoundaryBinding,
} from "@pe/host-contracts/agent";
import { tools } from "@pe/product-catalog/actions";
import {
  refused,
  bindingStep,
  io,
  type CommandContext,
  type CommandExecutor,
  type CommandFleet,
  type RetirementDeclaration,
} from "@pe/host-internal/product";

const preparedSchema = z.object({
  input: z.record(z.string(), z.unknown()),
  value: z.unknown(),
  seal: writeResponseSchema.shape.seal,
  previewOnly: z.boolean(),
});

type WorkSpec = NonNullable<Tool["work"]> & { schema: z.ZodType<Record<string, unknown>> };
type RouteSpec = import("@pe/host-contracts/agent").RouteStateSpec<z.ZodType>;
const workSpec = (route: string, registeredWork?: RouteSpec) =>
  (registeredWork ??
    (Object.values(tools) as readonly Tool[]).find((tool) => tool.work?.route === route)
      ?.work) as WorkSpec;
type Workspace = { spec(route: string): RouteSpec | undefined };
const specFor =
  (route: string, fixed: WorkSpec | undefined, workspace?: Workspace) => (handle: WorkHandle) => {
    if (route !== ANY_ROUTE) return fixed!;
    const spec = workspace?.spec(handle.key.route) ?? workSpec(handle.key.route);
    if (!spec)
      throw refused(`No Work is registered for route ${handle.key.route}`, "work.unavailable");
    return spec as WorkSpec;
  };

/** Primitive 1 on the host: read the authored cells of the admitted Work, derive the input. */
async function deriveFromWork(
  ctx: CommandContext,
  definition: import("@pe/host-contracts/agent").Command,
  hooks: WorkIntentBinding,
  specOf: (handle: WorkHandle) => WorkSpec,
  fleet: CommandFleet,
) {
  const { work, readWorks } = workAdmissionSchema.parse(
    definition.input.parse(ctx.admission.input),
  );
  const selected = ctx.admission.target;
  if (selected.kind !== "document") throw refused("Exact document required");
  const target = selected.key;
  const admitted = "fence" in selected ? { key: target, fence: selected.fence } : null;
  const observed = await fleetLifetime(fleet, "fence" in selected ? selected : target, false);
  // effect-edge: island, phase 5
  const roster = await Effect.runPromise(fleet.roster);
  const act = admitted ?? fleetOpenAct(roster, target, observed.session.sessionId);
  if (!act) throw refused("The document's open lifetime has no fence yet", "missing");
  const spec = specOf(work);
  const doc = (await ctx.selectWork(spec, work, (_doc, cells) => ({
    cells: cells.filter(({ cell }) => cell.edit).map(({ path }) => path),
    facts: Object.keys(_doc as object)
      .filter((name) => name !== "writeIntent")
      .map((name) => [name]),
    edits: spec.editable,
  }))) as { writeIntent?: Record<string, { edit?: { value: Record<string, unknown> } }> };
  const input = { ...(hooks.derive(doc) as object), work, ...(readWorks ? { readWorks } : {}) };
  return { work, input, target, observed, act };
}
const withInput = (ctx: CommandContext, input: Record<string, unknown>): CommandContext => ({
  ...ctx,
  admission: { ...ctx.admission, input },
});
const intentPrepared = z.object({ input: z.record(z.string(), z.unknown()), value: z.unknown() });
export function workIntentBoundary(
  executor: CommandExecutor,
  bridge: CommandFleet,
  _deps: { marks?: DocumentMarks } = {},
): CommandExecutor {
  const definition = executor.definition as import("@pe/host-contracts/agent").Command & {
    workIntent: WorkIntentBinding;
  };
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
      return {
        ...bound,
        prepare: () =>
          Effect.map(
            bindingStep(() => bound.prepare?.()),
            (v) => ({
              input,
              value: executor.prepared.parse(v),
            }),
          ),
      };
    },
    run: (ctx, execution) => {
      const p = intentPrepared.parse(execution.prepared);
      return executor.run(withInput(ctx, p.input), { ...execution, prepared: p.value });
    },
    retire: retireWith(executor.retire, (prepared) => intentPrepared.parse(prepared)),
    recover: executor.recover
      ? (step, prepared, target) =>
          executor.recover!(step, intentPrepared.parse(prepared).value, target)
      : undefined,
  };
}

/** Forward a wrapped declaration over the boundary's own prepared value and derived input. */
const retireWith = (
  retire: RetirementDeclaration | undefined,
  unwrap: (prepared: unknown) => { value: unknown; input: Record<string, unknown> } | undefined,
): RetirementDeclaration | undefined =>
  retire &&
  ((prepared, outcomes) => {
    const p = unwrap(prepared);
    return p ? retire(p.value, outcomes, p.input) : [];
  });

// TODO: docs/features/routes/LEDGER.md#s3-native-seal Prove plan/refetch/apply in browser against a controlled Revit session.
/** Keep native derivation/recovery in its owner; admit only authored, revisioned Work. */
export function workWriteBoundary(
  executor: CommandExecutor,
  bridge: CommandFleet,
  deps: { marks?: DocumentMarks; workspace?: Workspace } = {},
  registeredWork?: import("@pe/host-contracts/agent").RouteStateSpec<z.ZodType>,
  /** The preview entry has its own executor (a native plan leaf); otherwise it is synthesized. */
  ownsPreview = false,
): CommandExecutor {
  const definition = executor.definition as import("@pe/host-contracts/agent").Command & {
    authoredInput: z.ZodType;
    writeBoundary: WriteBoundaryBinding;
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
    hooks.route === ANY_ROUTE ? undefined : workSpec(hooks.route, registeredWork),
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
        : selectPreviewReceipt(
            [...ctx.read.receipts()].reverse(),
            hooks.previewKey,
            act,
            ctx.caller,
          );
      const preview = chosen instanceof Refused ? undefined : chosen?.preview;
      const previewSeal = chosen instanceof Refused ? undefined : chosen?.seal;
      const derivedContext = withInput(ctx, input);
      derivedContext.admission.id = !previewOnly && preview ? preview.id : ctx.admission.id;
      const bound = await executor.bind(derivedContext);
      const prepare = Effect.fn("WorkWriteBoundary.prepare")(function* () {
        const value = executor.prepared.parse(yield* bindingStep(() => bound.prepare?.()));
        if (!previewOnly && !preview) throw refused("Plan the current Work first", "preview.stale");
        const consumed = [...ctx.consumed, ...(bound.consumes ?? [])].filter(
          (i): i is Exclude<Consumed, { kind: "document-mark" }> => i.kind !== "document-mark",
        );
        const { request, evidence } = project(value);
        yield* io(async () => marks.settled?.());
        const seal = computeWriteSeal({
          caller: ctx.caller,
          request,
          input,
          work,
          incarnation: { target, process: observed.process },
          documentMark: {
            key: act.key,
            fence: act.fence,
            observedSince: marks.observedSince ?? null,
            changedAt: marks.changedAt(act.key),
          },
          consumed,
          evidence,
        });
        const changed = sealDiff(previewSeal, seal);
        if (!previewOnly && changed.length)
          throw refused(
            `Plan changed; plan the current Work again (${changed.join(", ")})`,
            "preview.stale",
          );
        return { input, value, seal, previewOnly };
      });
      const receiptClaim = preview ? [{ kind: "receipt" as const, id: preview.id }] : [];
      return {
        ...bound,
        consumes: [...(bound.consumes ?? []), ...sealedMarkProbe(target, previewSeal)],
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
        return workWriteEnvelope(
          { ...p, derivedRequest: proj.request, evidence: proj.evidence },
          body,
        );
      }),
    // A preview writes nothing; an apply retires what the wrapped executor declares.
    retire: retireWith(executor.retire, (prepared) => {
      const p = preparedSchema.parse(prepared);
      return p.previewOnly ? undefined : p;
    }),
    recover: executor.recover
      ? (step, prepared, target) =>
          executor.recover!(step, preparedSchema.parse(prepared).value, target)
      : undefined,
  };
}

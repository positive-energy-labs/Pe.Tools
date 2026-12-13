import { Effect } from "effect";
import type { RevitFleet } from "@pe/host-core";
import { createHash } from "node:crypto";
import { assertFresh, type DocumentMarks } from "./document-marks.ts";
import { fleetLifetime, fleetOpenAct } from "./fleet-helpers.ts";
import { z } from "zod";
import {
  canonicalRouteInput,
  sameCaller,
  writeResponseSchema,
  writePreviewSchema,
  workAdmissionSchema,
  ANY_ROUTE,
  type DocumentActTarget,
  type Tool,
  type WorkHandle,
  type WriteSeal,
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

/** Flush received events first, then sample the same mark again inside the stamp transaction. */
export async function probeDocumentMark(
  marks: DocumentMarks,
  probe: Extract<Consumed, { kind: "document-mark" }>["probe"],
) {
  await marks.settled?.();
  return () => {
    if ("sealed" in probe)
      return (
        (marks.observedSince ?? null) === probe.sealed.observedSince &&
        marks.changedAt(probe.key) === probe.sealed.changedAt
      );
    try {
      assertFresh(marks, probe.key, probe.takenAt);
      return true;
    } catch {
      return false;
    }
  };
}

const hash = (value: unknown) =>
  createHash("sha256").update(canonicalRouteInput(value)).digest("hex");
// Dependency and path collections are sets; request arrays retain their semantic order.
const canonicalSet = <T>(values: readonly T[]): T[] =>
  [...new Set(values.map(canonicalRouteInput))].sort().map((value) => JSON.parse(value));
/** The document mark the plan read, as the seal carries it (ADR 0030 rule 4). */
const sealedDocumentMark = (
  marks: DocumentMarks,
  act: DocumentActTarget,
): WriteSeal["documentMark"] => ({
  // The fence is the exact lifetime the plan read: a reopen between plan and apply changes the seal.
  key: act.key,
  fence: act.fence,
  observedSince: marks.observedSince ?? null,
  changedAt: marks.changedAt(act.key),
});
interface WriteSealInput {
  caller: WriteSeal["caller"];
  request: unknown;
  input: unknown;
  work: WorkHandle;
  incarnation: unknown;
  documentMark: WriteSeal["documentMark"];
  /** Work, file, receipt and incarnation dependencies; the document mark is sealed by name, never as a probe. */
  consumed: readonly Exclude<Consumed, { kind: "document-mark" }>[];
  evidence: unknown;
}
function writeSeal({
  caller,
  request,
  input,
  work,
  incarnation,
  documentMark,
  consumed,
  evidence,
}: WriteSealInput): WriteSeal {
  const dependencies = canonicalSet(
    consumed.map((item) =>
      item.kind === "work"
        ? {
            ...item,
            probe: {
              ...item.probe,
              paths: canonicalSet(item.probe.paths),
              edits: canonicalSet(item.probe.edits ?? []),
            },
          }
        : item,
    ),
  );
  return {
    caller,
    requestHash: hash(request),
    work: { handle: work, consumed: dependencies.filter((item) => item.kind === "work") },
    documentMark,
    incarnation,
    // K2 dropped member bytes from consumed facts, so this hash changed for every bind that consumes a
    // saved member (families.apply). A plan sealed before
    // that is refused, but it already was: the seal carries the host's boot clock, and an upgrade restarts.
    dependencies: hash({ input, dependencies, evidence }),
  };
}
const preparedSchema = z.object({
  input: z.record(z.string(), z.unknown()),
  value: z.unknown(),
  seal: writeResponseSchema.shape.seal,
  previewOnly: z.boolean(),
});

type WorkSpec = NonNullable<Tool["work"]> & { schema: z.ZodType<Record<string, unknown>> };
const workSpec = (
  route: string,
  registeredWork?: import("@pe/host-contracts/agent").RouteStateSpec<z.ZodType>,
) =>
  (registeredWork ??
    (Object.values(tools) as readonly Tool[]).find((tool) => tool.work?.route === route)
      ?.work) as WorkSpec;
type Workspace = {
  spec(route: string): import("@pe/host-contracts/agent").RouteStateSpec<z.ZodType> | undefined;
};
/** A door bound to one owner has its spec at boot; `ANY_ROUTE` (the sheet pair) resolves the handle's owner. */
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
  // Kernel admission already fenced this Work to the target (action-journal.ts `admitWorkTarget`).
  const spec = specOf(work);
  // Each owner also resolves the native incarnation. The address check uses that same bound dependency below.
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
/**
 * Primitive 1's executor half, for a Work command with no seal (a SessionWrite capture): derive the
 * input from Work, then run the leaf. No preview entry, no seal, no recheck; it writes nothing to the model.
 */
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
            (value) => ({
              input,
              value: executor.prepared.parse(value),
            }),
          ),
      };
    },
    run: (ctx, execution) => {
      const p = intentPrepared.parse(execution.prepared);
      return executor.run(withInput(ctx, p.input), { ...execution, prepared: p.value });
    },
    // The wrapped executor declares over its own prepared value and the derived input.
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

/** Only the boundary selects a plan. Its evidence never comes from caller-authored input. */
export type WorkWriteContext = CommandContext & { readonly previewEvidence?: unknown };

// TODO: docs/features/routes/LEDGER.md#s3-native-seal Prove plan/refetch/apply in browser against a controlled Revit session.
/** Keep native derivation/recovery in its owner; admit only authored, revisioned Work. */
export function workWriteBoundary(
  executor: CommandExecutor,
  bridge: RevitFleet["Service"],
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
  if (!hooks || typeof hooks.derive !== "function" || typeof hooks.preview !== "function")
    throw Error("Write command requires typed derive and preview bindings");
  if (!executor.seal) throw Error("Write command requires a producer-owned seal projection");
  const project = executor.seal;
  const { route } = hooks;
  const specOf = specFor(
    route,
    route === ANY_ROUTE ? undefined : workSpec(route, registeredWork),
    deps.workspace,
  );
  return {
    ...executor,
    boundary: "work",
    prepared: preparedSchema,
    bind: async (ctx) => {
      const marks = deps.marks!;
      // The entry is the mode: seal at the plan, recheck at the ModelWrite.
      const previewOnly = hooks.phase === "preview";
      const { work, input, target, observed, act } = await deriveFromWork(
        ctx,
        definition,
        hooks,
        specOf,
        bridge,
      );
      // Bind once before native preparation. The seal hashes this same fact on plan and
      // apply, and the journal rechecks it at queue departure without waiting for SSE.
      const sequence: Consumed = {
        kind: "document-write-seq",
        probe: { key: target },
        expected: bridge.writeSequence(target),
      };
      const previews = ctx.read
        .receipts()
        .filter(
          (row) =>
            row.key === hooks.previewKey &&
            row.state === "succeeded" &&
            canonicalRouteInput(row.target) === canonicalRouteInput(ctx.admission.target),
        );
      const latest = previews.at(-1);
      const planRefusal =
        latest?.state === "succeeded" ? writePreviewSchema.parse(latest.result) : null;
      if (!previewOnly && planRefusal?.planRefusal)
        throw refused(planRefusal.planRefusal, planRefusal.planRefusalCode ?? "preview.refused");
      const matched = previews.findLast(
        (row) =>
          row.state === "succeeded" &&
          sameCaller((row.result as { seal?: WriteSeal }).seal?.caller, ctx.caller),
      );
      const preview =
        !previewOnly && matched?.state === "succeeded"
          ? { id: matched.id, result: writePreviewSchema.parse(matched.result) }
          : undefined;
      if (!previewOnly && !preview && previews.length)
        throw refused(
          "Plan belongs to another caller; plan the current Work first",
          "preview.caller",
        );
      // Reproduce paths, claims and plan references from the same receipt.
      const derivedContext: WorkWriteContext = {
        ...ctx,
        admission: { ...ctx.admission, input, id: preview?.id ?? ctx.admission.id },
        previewEvidence: preview?.result.evidence,
      };
      const bound = await executor.bind(derivedContext);
      const prepare = Effect.fn("WorkWriteBoundary.prepare")(function* () {
        const value = executor.prepared.parse(yield* bindingStep(() => bound.prepare?.()));
        if (!previewOnly && !preview) throw refused("Plan the current Work first", "preview.stale");
        // The seal names the document mark itself; mark probes (the plan's sealed mark below, a document
        // read's takenAt) are the journal's dispatch guard and stay out of the hash.
        const dependencies = [...ctx.consumed, ...(bound.consumes ?? []), sequence].filter(
          (item): item is Exclude<Consumed, { kind: "document-mark" }> =>
            item.kind !== "document-mark",
        );
        const projection = project(value);
        yield* io(async () => marks.settled?.());
        const seal = writeSeal({
          caller: ctx.caller,
          request: projection.request,
          input,
          work,
          incarnation: { target, process: observed.process },
          documentMark: sealedDocumentMark(marks, act),
          consumed: dependencies,
          evidence: projection.evidence,
        });
        const previousSeal = preview?.result.seal;
        // Wrap field values so a missing field cannot compare equal to an empty object.
        const changed = [
          ...new Set([...Object.keys(previousSeal ?? {}), ...Object.keys(seal)]),
        ].filter((key) =>
          key === "caller"
            ? !sameCaller(previousSeal?.caller, seal.caller)
            : canonicalRouteInput({ value: previousSeal?.[key as keyof WriteSeal] }) !==
              canonicalRouteInput({ value: seal[key as keyof WriteSeal] }),
        );
        if (!previewOnly && changed.length) {
          throw refused(
            `Plan changed; plan the current Work again (${changed.join(", ")})`,
            "preview.stale",
          );
        }
        return { input, value, seal, previewOnly };
      });
      // At the head of the session queue the journal checks this exact mark in the transaction
      // that stamps dispatch. A changed plan stays unsent and its receipt remains available.
      const plannedMark = preview?.result.seal.documentMark;
      return {
        ...bound,
        consumes: [
          ...(bound.consumes ?? []),
          ...(plannedMark
            ? [
                sequence,
                {
                  kind: "document-mark" as const,
                  probe: {
                    key: target,
                    sealed: {
                      observedSince: plannedMark.observedSince,
                      changedAt: plannedMark.changedAt,
                    },
                  },
                  expected: true as const,
                },
              ]
            : []),
        ],
        effects: previewOnly ? [] : bound.effects,
        // A read-only preview must not consume the adopted plan before Apply can claim it.
        claims: previewOnly
          ? []
          : [
              ...(bound.claims ?? []),
              ...(preview ? [{ kind: "receipt" as const, id: preview.id }] : []),
            ],
        // Seal eligibility is read-only; rederive again at preparation to catch intervening changes.
        preflight: previewOnly ? undefined : () => Effect.asVoid(prepare()),
        prepare,
      };
    },
    run: (ctx, execution) =>
      Effect.gen(function* () {
        const p = preparedSchema.parse(execution.prepared);
        if (p.previewOnly && !ownsPreview)
          return {
            previewOnly: true,
            derivedRequest: project(p.value).request,
            // What the plan observed beside the request (a before, touched ids): the review draws from this response.
            evidence: project(p.value).evidence,
            authoredIntent: p.input,
            seal: p.seal,
          };
        const result = yield* executor.run(withInput(ctx, p.input), {
          ...execution,
          prepared: p.value,
        });
        return {
          ...(result as object),
          previewOnly: p.previewOnly,
          derivedRequest: project(p.value).request,
          seal: p.seal,
        };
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

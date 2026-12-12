/** Plan seals record replacements for the native apply. */
import { z } from "zod";
import { Effect } from "effect";
import { sha256Hex } from "@pe/host-core";
import {
  nativeProcessSchema,
  workAdmissionSchema,
  workHandleSchema,
  type Consumed,
  type NativeProcess,
} from "@pe/host-contracts/agent";
import {
  stagedDecisions,
  stagedRoomEditSchema,
  stagedTakeoffEdits,
  takeoffCaptureSchema,
  takeoffDecisionAddress,
  takeoffDecisionKey,
  takeoffEditAddress,
  takeoffEditKey,
  type StagedRoomEdit,
} from "@pe/rooms-contract/takeoffs";
import { nativeRequestSchema, nativeResponseSchema } from "@pe/host-contracts/decoders";
import type { HostOperationKey } from "@pe/host-contracts/operation-types";
import type { RhvacSyncRequest } from "@pe/rooms-contract/local-operations";
import type { ActionExecution, Step } from "@pe/host-internal/action-execution";
import { sameOpenFence } from "@pe/host-contracts/agent/target";
import type { RevitBridge } from "@pe/host-internal/bridge";
import {
  command,
  nativeStep,
  actFor,
  refused,
  type CommandContext,
} from "@pe/host-internal/command-executor";
import type { RhvacOverrides, RhvacRoots } from "./rhvac-ops.ts";
import { commandFiles } from "./bodies.ts";
import type { CommandBody } from "@pe/host-internal/product";
import { product, takeoffsWork } from "@pe/rooms-contract/product";

/** Pure Windows/POSIX basename helper (zero `node:path`). */
const winBasename = (filePath: string): string => {
  const trimmed = filePath.replace(/[\\/]+$/, "");
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] ?? filePath;
};

const { commands } = product;
type CaptureStatus =
  | { kind: "empty"; target: import("@pe/host-contracts/agent").DocumentKey }
  | { kind: "reading"; target: import("@pe/host-contracts/agent").DocumentKey; previousId?: string }
  | { kind: "ready"; target: import("@pe/host-contracts/agent").DocumentKey; captureId: string }
  | {
      kind: "failed";
      target: import("@pe/host-contracts/agent").DocumentKey;
      error: string;
      previousId?: string;
    };

type CaptureKindsLike = {
  of<T extends { readonly id: string }>(
    kind: string,
    schema: z.ZodType<T>,
  ): {
    status(target: import("@pe/host-contracts/agent").DocumentKey): CaptureStatus;
    saved(id: string): Promise<T>;
    savedText(id: string): Promise<{ path: string; text: string }>;
    list(): Promise<T[]>;
  };
};
export type Deps = Parameters<CommandBody>[1] &
  RhvacOverrides & {
    /** The kernel store; this product reads its one declared kind through `takeoffs`. */
    captures: { readonly kept: CaptureKindsLike };
    /** Where the host keeps its checkout and state: the RHVAC file lane runs its scripts from there. */
    roots: RhvacRoots;
  };

export const takeoffs = (deps: Pick<Deps, "captures">) =>
  deps.captures.kept.of("takeoff", product.captures.takeoff);

/** Admission context is no native field. */
const nativeRequestInput = (input: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(input).filter(([key]) => !Object.hasOwn(workAdmissionSchema.shape, key)),
  );

const recordReplacements = nativeResponseSchema("takeoffs.record-replacements");
export const preparedReplacementSchema = z.strictObject({
  process: nativeProcessSchema,
  replacement: recordReplacements.optional(),
});
const preparedSyncSchema = preparedReplacementSchema.extend({
  edits: z.record(z.string(), stagedRoomEditSchema),
  decisions: z.record(z.string(), z.enum(["accept", "dismiss"])),
  capture: takeoffCaptureSchema,
  replacement: recordReplacements,
});
export const sealReplacement = ({
  process,
  replacement,
}: z.infer<typeof preparedReplacementSchema>) => ({
  request: { process, replacement },
  evidence: replacement,
});
export const replacing = (p: z.infer<typeof preparedReplacementSchema>) =>
  p.replacement?.regions ?? undefined;
const modelTarget = (ctx: CommandContext) => {
  if (ctx.admission.target.kind !== "document") throw refused("Exact document target required");
  return ctx.admission.target.key;
};
/** The Work boundary already bound the Work to this document; this binds the project's lifetime. */
async function bindModel(ctx: CommandContext, deps: Deps) {
  const target = modelTarget(ctx);
  if (!deps.projectLifetime) throw refused("No project lifetime is bound on this host");
  const selection = ctx.admission.target;
  return { target, process: await deps.projectLifetime("fence" in selection ? selection : target) };
}

const nativeFor =
  (
    ctx: CommandContext,
    execution: ActionExecution,
    bridge: RevitBridge["Service"],
    process: NativeProcess,
  ) =>
  <A = unknown>(key: string, input: unknown) =>
    execution.step(
      "native",
      key,
      input,
      (id) =>
        nativeStep<A>(bridge, { key: modelTarget(ctx), act: actFor(ctx, key) }, key, input, id),
      { process },
    );
type Native = ReturnType<typeof nativeFor>;

export const runModel = (
  ctx: CommandContext,
  execution: ActionExecution & { readonly prepared: { process: NativeProcess } },
  bridge: RevitBridge["Service"],
  perform: (native: Native) => Step<unknown>,
) => perform(nativeFor(ctx, execution, bridge, execution.prepared.process));

/** What the plan saw of the records an apply may replace; the apply sends exactly that. */
export const replacementEvidence = (bridge: RevitBridge["Service"], deps: Deps) => {
  const replacementFor = async (ctx: CommandContext, registry = false) => {
    // The platform sheet pair plans under its own key, not a `.preview` twin.
    if (!ctx.admission.key.endsWith(".preview") && ctx.admission.key !== "sheet.plan") {
      const plan = ctx.read.receipts(ctx.admission.id)[0];
      return plan?.state === "succeeded"
        ? recordReplacements.parse((plan.result as { evidence: unknown }).evidence)
        : { regions: null, registry: null };
    }
    const { regions, registry: systems } = recordReplacements.parse(
      await Effect.runPromise(
        nativeStep(
          bridge,
          { key: modelTarget(ctx), act: null },
          "takeoffs.record-replacements",
          {},
        ),
      ),
    );
    return { regions: regions ?? null, registry: registry ? (systems ?? null) : null };
  };
  /** `requests` are the native leaf's inputs: validated before the first model write. */
  const bind = async (
    ctx: CommandContext,
    leaf: HostOperationKey,
    requests: readonly unknown[],
    replaces: "regions" | "registry" = "regions",
  ) => {
    for (const request of requests) {
      const checked = nativeRequestSchema(leaf).safeParse(request);
      if (!checked.success)
        throw refused(
          `Invalid native input for '${leaf}': ${checked.error.message}`,
          "native.input",
        );
    }
    const { target, process } = await bindModel(ctx, deps);
    const replacement = await replacementFor(ctx, replaces === "registry");
    return {
      consumes: [
        {
          kind: "incarnation" as const,
          probe: { target: ctx.admission.target, process },
          expected: true as const,
        },
      ],
      effects: [{ kind: "document" as const, key: target }],
      prepare: async () => ({ process, replacement }),
    };
  };
  return { replacementFor, bind };
};

export function takeoffExecutors(bridge: RevitBridge["Service"], deps: Deps) {
  const { replacementFor, bind } = replacementEvidence(bridge, deps);
  const input = (ctx: CommandContext) => nativeRequestInput(ctx.admission.input);
  const value = (native: Native, key: string, input: unknown) =>
    Effect.map(native(key, input), (value) => ({ value }));
  return {
    "takeoffs.adopt": command(commands["takeoffs.adopt"], preparedReplacementSchema, {
      seal: sealReplacement,
      bind: (ctx) => bind(ctx, "takeoffs.adopt", ctx.admission.input.views, "registry"),
      run: (ctx, execution) =>
        runModel(ctx, execution, bridge, (native) =>
          Effect.gen(function* () {
            let adopted = 0;
            for (const [index, view] of ctx.admission.input.views.entries())
              adopted += (yield* native<{ adopted: unknown[] }>("takeoffs.adopt", {
                ...view,
                replacing: index === 0 ? replacing(execution.prepared) : undefined,
                replacingRegistry:
                  index === 0 ? (execution.prepared.replacement?.registry ?? undefined) : undefined,
              })).adopted.length;
            return { adopted, text: `adopted ${adopted} zoning regions` };
          }),
        ),
    }),
    "takeoffs.partition": command(commands["takeoffs.partition"], preparedReplacementSchema, {
      seal: sealReplacement,
      bind: (ctx) => bind(ctx, "takeoffs.partition", [{ ...input(ctx), runId: ctx.admission.id }]),
      run: (ctx, execution) =>
        runModel(ctx, execution, bridge, (native) => {
          return value(native, "takeoffs.partition", {
            ...nativeRequestInput(ctx.admission.input),
            runId: ctx.admission.id,
            replacing: replacing(execution.prepared),
          });
        }),
    }),
    "takeoffs.sync": command(commands["takeoffs.sync"], preparedSyncSchema, {
      // The synced file consumed each recorded room's staged edits.
      retire: (prepared, outcomes, input) => {
        const synced = outcomes.find(({ kind, key }) => kind === "file" && key === "rhvac.sync");
        const work = workHandleSchema.optional().parse(input.work);
        if (!synced || !work) return [];
        const { consumed, request } = z
          .object({
            consumed: z.array(z.string()),
            request: z.object({ inserts: z.array(z.unknown()) }),
          })
          .parse(synced.input);
        if (
          request.inserts.length &&
          !outcomes.some(({ kind, key }) => kind === "native" && key === "takeoffs.rhvac-links")
        )
          return [];
        return [
          {
            work: work.key,
            route: "takeoffs",
            paths: consumed.flatMap((roomId) =>
              Object.keys(prepared.edits[roomId]?.next ?? {}).map((field) => [
                "edits",
                takeoffEditKey(roomId, field as keyof StagedRoomEdit["next"]),
              ]),
            ),
          },
        ];
      },
      seal: (p) => ({
        request: {
          process: p.process,
          edits: p.edits,
          decisions: p.decisions,
          capture: p.capture.id,
          replacement: p.replacement,
        },
        evidence: p.replacement,
      }),
      bind: async (ctx) => {
        const { target, process } = await bindModel(ctx, deps);
        const { input } = ctx.admission;
        const captures = takeoffs(deps);
        const capture = await captures.saved(input.captureId);
        // The capture is evidence for the lifetime it was read on: the admitted act must name it.
        const act = ctx.act();
        if (
          capture.provenance.kind !== "live" ||
          capture.provenance.target.key !== target ||
          !sameOpenFence(capture.provenance.target.fence, act.fence)
        )
          throw refused("Capture is not evidence for the admitted lifetime");
        const artifact = await captures.savedText(capture.id);
        const consumes: Consumed[] = [
          { kind: "incarnation", probe: { target: ctx.admission.target, process }, expected: true },
          {
            kind: "file",
            probe: { path: artifact.path },
            expected: sha256Hex(artifact.text),
          },
          { kind: "file", probe: { path: input.path }, expected: input.fileVersion },
        ];
        let edits: Record<string, StagedRoomEdit> = {},
          decisions: Record<string, "accept" | "dismiss"> = {};
        const base = input.work;
        if (base) {
          const rooms = new Set(
            capture.snapshot.world.zones
              .filter((zone) => !input.zones.length || input.zones.includes(zone.zone.guid))
              .flatMap((zone) => zone.rooms.map((room) => room.guid)),
          );
          const doc = await ctx.selectWork(takeoffsWork, base, (_doc, cells) => {
            const selected = cells.filter(({ path }) =>
              path[0] === "edits"
                ? rooms.has(takeoffEditAddress(String(path[1])).roomId)
                : path[0] === "decisions" &&
                  rooms.has(takeoffDecisionAddress(String(path[1])).roomGuid),
            );
            return { cells: selected.map(({ path }) => path), facts: [] };
          });
          edits = Object.fromEntries(
            Object.entries(stagedTakeoffEdits(doc)).filter(([room]) => rooms.has(room)),
          );
          decisions = Object.fromEntries(
            Object.entries(stagedDecisions(doc)).filter(([key]) =>
              rooms.has(takeoffDecisionAddress(key).roomGuid),
            ),
          );
        }
        const replacement = await replacementFor(ctx);
        return {
          consumes,
          effects: [
            { kind: "document", key: target },
            { kind: "file", path: input.path },
          ],
          prepare: async () => ({
            process,
            edits,
            decisions,
            capture,
            replacement,
          }),
        };
      },
      run: (ctx, execution) => {
        const { input } = ctx.admission;
        const target = modelTarget(ctx);
        const base = input.work;
        const { process, edits: stagedEdits, decisions, capture } = execution.prepared;
        const submitted = { edits: stagedEdits, decisions };
        const native = nativeFor(ctx, execution, bridge, process);
        const rhvac = commandFiles(deps);
        return Effect.gen(function* () {
          const selected = new Set(input.zones);
          const zones = capture!.snapshot.world.zones.filter(
            (zone) => !selected.size || selected.has(zone.zone.guid),
          );
          const edits = new Map(Object.entries(submitted?.edits ?? {}));
          const blocked = zones.filter(
            (zone) =>
              zone.driftSqft === null ||
              zone.driftSqft > 0 ||
              zone.rooms.some(
                (room) =>
                  room.analysis?.state !== "current" ||
                  room.analysis.hold !== null ||
                  room.flags.some(
                    (flag) =>
                      submitted?.decisions[takeoffDecisionKey(room.guid, flag)] === undefined,
                  ),
              ) ||
              zone.runs.some((run) => run.orphaned > 0 || run.failures > 0),
          );
          if (blocked.length)
            throw refused(`${blocked.length} selected zones are not ready to sync`);
          const inserts = zones.flatMap((zone) =>
            zone.rooms
              .filter((room) => room.elementId !== null && !room.r10 && room.data !== null)
              .map((room) => ({ zone, room })),
          );
          const linked = zones
            .flatMap((zone) => zone.rooms)
            .filter((room) => room.r10 && edits.has(room.guid));
          if (!inserts.length && !linked.length)
            throw refused("No eligible inserts or linked staged updates");
          if (inserts.some(({ zone }) => !zone.tags[0]))
            throw refused("Every inserted room requires a system tag");
          const replacement = replacing(execution.prepared);
          if (inserts.length && replacement)
            throw refused(
              `${replacement.reason}. Preview and apply rooms.draw, rooms.partition, or takeoffs.adopt to recover it.`,
            );
          const request: RhvacSyncRequest = yield* Effect.gen(function* () {
            const before = yield* rhvac.open(input.path);
            const firstRoomNumber = Math.max(0, ...before.rooms.map((room) => room.number)) + 1;
            const bySystemName = new Map(
              before.systems
                .filter((system) => system.name.trim())
                .map((system) => [system.name.trim().toLocaleLowerCase(), system.number]),
            );
            const [only, ...others] = before.rooms;
            const firstRun =
              only !== undefined &&
              !others.length &&
              only.number === 1 &&
              !only.name.trim() &&
              only.areaSquareFeet === 0;
            let nextSystem = Math.max(0, ...before.systems.map((system) => system.number)) + 1;
            const systems = new Map<string, number>();
            for (const { zone } of inserts) {
              const tag = zone.tags[0]!;
              if (systems.has(tag)) continue;
              const existing = bySystemName.get(tag.trim().toLocaleLowerCase());
              if (existing !== undefined) systems.set(tag, existing);
              else if (firstRun) systems.set(tag, nextSystem++);
              else throw refused(`system '${tag}' does not exist in this non-first-run .r10`);
            }
            const fileRooms = new Map(before.rooms.map((room) => [room.identifier, room]));
            const updates = linked.map((room) => {
              const current = fileRooms.get(room.r10!.identifier);
              if (!current)
                throw refused(`Linked .r10 room ${room.r10!.identifier} no longer exists`);
              return rhvac.applyStaged(current, edits.get(room.guid)!);
            });
            return {
              targetPath: input.path,
              updates,
              inserts: inserts.map(({ zone, room }, index) =>
                edits.has(room.guid)
                  ? rhvac.applyStaged(
                      rhvac.buildInsert(room, firstRoomNumber + index, systems.get(zone.tags[0]!)!),
                      edits.get(room.guid)!,
                    )
                  : rhvac.buildInsert(room, firstRoomNumber + index, systems.get(zone.tags[0]!)!),
              ),
              systems: [
                ...before.systems.map((system) => ({
                  number: system.number,
                  name: system.name,
                })),
                ...[...systems]
                  .filter(
                    ([, number]) => !before.systems.some((system) => system.number === number),
                  )
                  .map(([name, number]) => ({ name, number })),
              ],
              deleteUntouchedSeedRoom: inserts.length > 0,
            } satisfies RhvacSyncRequest;
          });
          const syncedAt = new Date().toISOString();
          if (inserts.length) {
            // Jet assigns a signed int and the file identity is the input basename plus a 16-digit hex stamp.
            yield* nativeStep(
              bridge,
              { key: target, act: null },
              "takeoffs.rhvac-links.preflight",
              {
                writes: inserts.map(({ room }) => ({
                  elementId: room.elementId!,
                  uniqueId: room.guid,
                  link: {
                    identifier: -2147483648,
                    fileIdentity: `${winBasename(input.path)}#${"0".repeat(16)}`,
                    syncedAt,
                    lastSyncedSqft: room.sqft,
                  },
                })),
              },
            ).pipe(Effect.mapError((error) => refused(error.message)));
          }
          const expectedVersion = input.fileVersion as string;
          // The rooms whose staged edits this file write consumes: the retirement reads them back.
          const consumed = base
            ? [...linked, ...inserts.map(({ room }) => room)]
                .map((room) => room.guid)
                .filter((guid) => edits.has(guid))
            : [];
          const result = yield* execution.step(
            "file",
            "rhvac.sync",
            { request, expectedVersion, consumed },
            () => rhvac.sync(request, expectedVersion),
          );
          const byNumber = new Map(
            result.insertedRooms.map((room) => [room.number, room.identifier]),
          );
          const fileIdentity = `${result.fileIdentity.fileName}#${result.fileIdentity.stamp}`;
          const writes = inserts.map(({ room }, index) => {
            const identifier = byNumber.get(request.inserts![index]!.number);
            if (identifier === undefined)
              throw Error("RHVAC insertion result omitted a room identity");
            return {
              elementId: room.elementId!,
              uniqueId: room.guid,
              link: {
                identifier,
                fileIdentity,
                syncedAt,
                lastSyncedSqft: room.sqft,
              },
            };
          });
          if (writes.length)
            yield* native("takeoffs.rhvac-links", { writes, replacing: replacement });
          return {
            inserted: result.insertedRooms.length,
            updated: result.updated,
            text: `synced ${result.insertedRooms.length} inserted and ${result.updated} updated rooms into ${input.path}`,
            file: result,
          };
        });
      },
    }),
  };
}

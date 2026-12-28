import type { HostOffers } from "@pe/host-internal/product";
import { Clock, Effect, Schema } from "effect";
import { z } from "zod";
import { RevitRead, RhvacRunner, sha256Hex } from "@pe/host-core";
import { sameOpenFence, type ActionReceipt, type ExecutionTarget } from "@pe/host-contracts/agent";
import {
  stagedDecisions,
  stagedTakeoffEdits,
  takeoffDecisionKey,
  takeoffEditKey,
  type StagedRoomEdit,
} from "@pe/rooms-contract/takeoffs";
import { nativeRequestSchema, nativeResponseSchema } from "@pe/host-contracts/native-schemas";
import { localOperations, type RhvacSyncRequest } from "@pe/rooms-contract/local-operations";
import {
  productDecode,
  productIO,
  productRefusal,
  productTry,
  productWorkWrite,
  stepResult,
} from "@pe/host-internal/product-command";
import { product, regionCode, takeoffsWork } from "@pe/rooms-contract/product";
import { applyStaged, buildRhvacInsert, rhvacRunnerOps } from "./rhvac-portable.ts";

const { commands } = product;
export type Deps = Pick<
  HostOffers,
  "cache" | "captures" | "cited" | "documentMark" | "rhvac" | "readings" | "decisions"
>;
export const takeoffs = (deps: Pick<Deps, "captures">) =>
  deps.captures.kept.of("takeoff", product.captures.takeoff);

export const replacementEvidence = Effect.fn("Takeoffs.replacementEvidence")(function* (
  target: Extract<ExecutionTarget, { kind: "document" }>,
  provenance: string,
  preview?: ActionReceipt,
  registry = false,
) {
  const replacement = nativeResponseSchema("takeoffs.record-replacements");
  const { regions, registry: systems } =
    preview?.state === "succeeded"
      ? yield* productDecode(
          replacement,
          yield* productDecode(
            z.object({ evidence: z.object({ regions: z.unknown(), registry: z.unknown() }) }),
            preview.result,
            "preview.stale",
          ).pipe(Effect.map(({ evidence }) => evidence)),
          "preview.stale",
        )
      : (yield* (yield* RevitRead).native("takeoffs.record-replacements", {
          target,
          request: {},
          via: provenance,
        })).body;
  return { regions: regions ?? null, registry: registry ? (systems ?? null) : null };
});

const currentElementId = Effect.fn("Takeoffs.currentElementId")(function* (
  target: Extract<ExecutionTarget, { kind: "document" }>,
  via: string,
  view: string,
) {
  const { body } = yield* (yield* RevitRead).native("takeoffs.candidates", {
    target,
    request: { view },
    via,
  });
  const ids = new Map(body.regions.map(({ uniqueId, elementId }) => [uniqueId, elementId]));
  return (uniqueId: string, name: string) => {
    const elementId = ids.get(uniqueId);
    return elementId === undefined
      ? Effect.fail(
          productRefusal(
            `${name} is no longer a region on this plan. Refresh and choose the regions again.`,
            "takeoffs.region-missing",
          ),
        )
      : Effect.succeed(elementId);
  };
});

export const takeoffWrite = (
  key: "takeoffs.adopt" | "takeoffs.partition",
  preview: boolean,
  deps: Deps,
) =>
  productWorkWrite(
    {
      key: preview ? `${key}.preview` : key,
      ...commands[preview ? (`${key}.preview` as const) : key],
    },
    takeoffsWork,
    deps.documentMark,
    Effect.fn("Takeoffs.bindWrite")(function* (ctx) {
      const replacement = yield* replacementEvidence(
        ctx.target,
        `${key}.preview`,
        ctx.preview,
        key === "takeoffs.adopt",
      );
      const requests =
        key === "takeoffs.adopt"
          ? yield* Effect.forEach(
              (yield* productDecode(commands[key].authoredInput, ctx.authored)).views,
              Effect.fnUntraced(function* ({ view, items }, index) {
                const idOf = yield* currentElementId(ctx.target, `${key}.preview`, view);
                return {
                  view,
                  items: yield* Effect.forEach(items, (item) =>
                    Effect.map(idOf(item.uniqueId, item.name), (elementId) => ({
                      ...item,
                      elementId,
                    })),
                  ),
                  ...(index === 0 && {
                    replacing: replacement.regions ?? undefined,
                    replacingRegistry: replacement.registry ?? undefined,
                  }),
                };
              }),
            )
          : [
              yield* Effect.gen(function* () {
                const zone = yield* productDecode(commands[key].authoredInput, ctx.authored);
                const idOf = yield* currentElementId(ctx.target, `${key}.preview`, zone.view);
                return {
                  ...zone,
                  zoneRegion: yield* idOf(zone.zoneUniqueId, zone.zoneName),
                  runId: ctx.previewId,
                  replacing: replacement.regions ?? undefined,
                };
              }),
            ];
      yield* Effect.forEach(requests, (request) =>
        productDecode(nativeRequestSchema(key), request, "native.input"),
      );
      const cells = requests.map((body) =>
        "items" in body
          ? body.items.flatMap(({ uniqueId, name, systemTag }) => {
              const code = regionCode(uniqueId);
              return (["adopt", "adoptName", "adoptSystemTag"] as const).flatMap((field) =>
                ctx.doc[field][code]?.edit?.value ===
                { adopt: true, adoptName: name, adoptSystemTag: systemTag }[field]
                  ? ctx.bindEdit([field, code], { adopted: uniqueId })
                  : [],
              );
            })
          : [],
      );
      return { request: requests, cells, evidence: replacement };
    }),
    preview
      ? undefined
      : (p, opening, step) =>
          Effect.gen(function* () {
            let adopted = 0;
            for (const [i, body] of p.request.entries()) {
              const value = yield* stepResult(
                yield* step.native({
                  key,
                  sessionId: opening.sessionId,
                  target: opening.act,
                  body,
                  cells: p.cells[i],
                }),
              );
              if (key !== "takeoffs.adopt") return { value };
              adopted += (yield* productDecode(
                nativeResponseSchema("takeoffs.adopt"),
                value,
                "native.result",
              )).adopted.length;
            }
            return { adopted, text: `adopted ${adopted} zoning regions` };
          }),
  );

export const takeoffSync = (preview: boolean, deps: Deps) =>
  productWorkWrite(
    {
      key: preview ? "takeoffs.sync.preview" : "takeoffs.sync",
      ...commands[preview ? "takeoffs.sync.preview" : "takeoffs.sync"],
    },
    takeoffsWork,
    deps.documentMark,
    Effect.fn("Takeoffs.bindSync")(function* (ctx) {
      const input = yield* productDecode(commands["takeoffs.sync"].authoredInput, ctx.authored);
      const kept = takeoffs(deps);
      const capture = yield* productIO("takeoffs.capture", () => kept.saved(input.captureId));
      if (
        capture.provenance.kind !== "live" ||
        capture.provenance.target.key !== ctx.act.key ||
        !sameOpenFence(capture.provenance.target.fence, ctx.act.fence)
      )
        return yield* productRefusal("Capture is not evidence for the admitted lifetime");
      const artifact = yield* productIO("takeoffs.capture", () => kept.savedText(capture.id));
      const replacement = yield* replacementEvidence(
        ctx.target,
        "takeoffs.sync.preview",
        ctx.preview,
      );
      const decisions = stagedDecisions(ctx.doc);
      if (!deps.rhvac)
        return yield* productRefusal("RHVAC is unavailable.", "rhvac.unavailable", 501);
      const selected = new Set(input.zones);
      const zones = capture.snapshot.world.zones.filter(
        (zone) => !selected.size || selected.has(zone.zone.guid),
      );
      const edits = new Map(Object.entries(stagedTakeoffEdits(ctx.doc)));
      const blocked = zones.filter(
        (zone) =>
          zone.driftSqft === null ||
          zone.driftSqft > 0 ||
          zone.rooms.some(
            (room) =>
              room.analysis?.state !== "current" ||
              room.analysis.hold !== null ||
              room.flags.some(
                (flag) => decisions[takeoffDecisionKey(room.guid, flag)] === undefined,
              ),
          ) ||
          zone.runs.some((run) => run.orphaned > 0 || run.failures > 0),
      );
      if (blocked.length)
        return yield* productRefusal(`${blocked.length} selected zones are not ready to sync`);
      const inserts = zones.flatMap((zone) =>
        zone.rooms
          .filter((room) => room.elementId !== null && !room.r10 && room.data !== null)
          .map((room) => ({ zone, room })),
      );
      const linked = zones
        .flatMap((zone) => zone.rooms)
        .filter((room) => room.r10 && edits.has(room.guid));
      if (!inserts.length && !linked.length)
        return yield* productRefusal("No eligible inserts or linked staged updates");
      if (inserts.some(({ zone }) => !zone.tags[0]))
        return yield* productRefusal("Every inserted room requires a system tag");
      const replacing = replacement.regions ?? undefined;
      if (inserts.length && replacing)
        return yield* productRefusal(
          `${replacing.reason}. Preview and apply rooms.draw, rooms.partition, or takeoffs.adopt to recover it.`,
        );
      const request: RhvacSyncRequest = yield* Effect.gen(function* () {
        const before = yield* rhvacRunnerOps.open({ path: input.path }, deps).pipe(
          Effect.provideService(RhvacRunner, deps.rhvac),
          Effect.mapError((error) => productRefusal(error.message, "rhvac.open", error.status)),
        );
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
          else
            return yield* productRefusal(
              `system '${tag}' does not exist in this non-first-run .r10`,
            );
        }
        const fileRooms = new Map(before.rooms.map((room) => [room.identifier, room]));
        const updates = [];
        for (const room of linked) {
          const current = fileRooms.get(room.r10!.identifier);
          if (!current)
            return yield* productRefusal(
              `Linked .r10 room ${room.r10!.identifier} no longer exists`,
            );
          updates.push(applyStaged(current, edits.get(room.guid)!));
        }
        return {
          targetPath: input.path,
          updates,
          inserts: yield* productTry("rhvac.insert", () =>
            inserts.map(({ zone, room }, index) => {
              const insert = buildRhvacInsert(
                room,
                firstRoomNumber + index,
                systems.get(zone.tags[0]!)!,
              );
              const edit = edits.get(room.guid);
              return edit ? applyStaged(insert, edit) : insert;
            }),
          ),
          systems: [
            ...before.systems.map((system) => ({
              number: system.number,
              name: system.name,
            })),
            ...[...systems]
              .filter(([, number]) => !before.systems.some((system) => system.number === number))
              .map(([name, number]) => ({ name, number })),
          ],
          deleteUntouchedSeedRoom: inserts.length > 0,
        } satisfies RhvacSyncRequest;
      });
      const bindEdits = (rooms: typeof linked, proof: "success" | { updated: number }) =>
        rooms.flatMap(({ guid }) =>
          Object.keys(edits.get(guid)?.next ?? {}).flatMap((field) =>
            ctx.bindEdit(
              ["edits", takeoffEditKey(guid, field as keyof StagedRoomEdit["next"])],
              proof,
            ),
          ),
        );
      return {
        request,
        evidence: replacement,
        inserts,
        linked,
        replacing,
        insertEdits: bindEdits(
          inserts.map(({ room }) => room),
          "success",
        ),
        updateEdits: bindEdits(linked, { updated: request.updates.length }),
        expectedVersion: input.fileVersion,
        consumes: [
          {
            kind: "file" as const,
            probe: { path: artifact.path },
            expected: sha256Hex(artifact.text),
          },
          { kind: "file" as const, probe: { path: input.path }, expected: input.fileVersion },
        ],
        footprint: [
          { kind: "file" as const, path: input.path },
          { kind: "document" as const, key: ctx.act.key },
        ],
      };
    }),
    preview
      ? undefined
      : (p, opening, step) =>
          Effect.gen(function* () {
            const { request, inserts } = p;
            const dispatch = (key: string, body: unknown) =>
              step.native({
                key,
                body,
                cells: key === "takeoffs.rhvac-links" ? p.insertEdits : [],
                sessionId: opening.sessionId,
                target: opening.act,
              });
            const syncedAt = new Date(yield* Clock.currentTimeMillis).toISOString();
            const links = (identity: string, getIdentifier: (index: number) => number) =>
              inserts.map(({ room }, index) => ({
                elementId: room.elementId!,
                uniqueId: room.guid,
                link: {
                  identifier: getIdentifier(index),
                  fileIdentity: identity,
                  syncedAt,
                  lastSyncedSqft: room.sqft,
                },
              }));
            if (inserts.length)
              yield* stepResult(
                yield* dispatch("takeoffs.rhvac-links.preflight", {
                  writes: links(
                    `${request.targetPath.split(/[\\/]/).at(-1)}#0000000000000000`,
                    () => -2147483648,
                  ),
                }),
              );
            const wrote = yield* step.contributed({
              kind: "rhvac",
              key: "rhvac.sync",
              cells: p.updateEdits,
              input: { input: request, expectedVersion: p.expectedVersion },
            });
            const result = yield* Schema.decodeUnknownEffect(
              localOperations["rhvac.sync"].response,
            )(yield* stepResult(wrote)).pipe(
              Effect.mapError((error) => productRefusal(error.message, "rhvac.result")),
            );
            if (!result.swapped)
              return yield* productRefusal("RHVAC did not replace the target file", "rhvac.result");
            if (inserts.length) {
              const byNumber = new Map(
                result.insertedRooms.map((room) => [room.number, room.identifier]),
              );
              const ids = request.inserts.map(({ number }) => byNumber.get(number));
              if (ids.some((id) => id === undefined))
                return yield* productRefusal(
                  "RHVAC insertion result omitted a room identity",
                  "rhvac.result",
                );
              const changed = yield* dispatch("takeoffs.rhvac-links", {
                writes: links(
                  `${result.fileIdentity.fileName}#${result.fileIdentity.stamp}`,
                  (index) => ids[index]!,
                ),
                replacing: p.replacing,
              });
              yield* stepResult(changed);
            }
            return {
              inserted: result.insertedRooms.length,
              updated: result.updated,
              file: result,
              text: `synced ${result.insertedRooms.length} inserted and ${result.updated} updated rooms into ${request.targetPath}`,
            };
          }),
  );

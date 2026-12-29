import { Effect } from "effect";
import { RevitRead } from "@pe/host-core";
import { builtinCommands } from "@pe/host-contracts/agent/semantic-actions";
import { nativeRequestSchema, nativeResponseSchema } from "@pe/host-contracts/native-schemas";
import {
  productDecode,
  productRefusal,
  productWorkWrite,
  stepResult,
} from "@pe/host-internal/product-command";
import {
  product,
  regionCode,
  regionId,
  roomsWork,
  stagedRegions,
} from "@pe/rooms-contract/product";
import { replacementEvidence, type Deps } from "./takeoffs.ts";

const { commands } = product;

export const roomWrite = (
  key: "rooms.partition" | "rooms.draw" | "rooms.merge",
  preview: boolean,
  deps: Deps,
) =>
  productWorkWrite(
    {
      key: preview ? `${key}.preview` : key,
      ...commands[preview ? (`${key}.preview` as const) : key],
    },
    roomsWork,
    deps.documentMark,
    Effect.fn("Rooms.bindWrite")(function* (ctx) {
      const { authored, target } = ctx;
      const input =
        key === "rooms.partition"
          ? {
              ...(yield* productDecode(commands[key].authoredInput, authored)),
              runId: ctx.previewId,
            }
          : key === "rooms.draw"
            ? yield* productDecode(commands[key].authoredInput, authored)
            : yield* productDecode(commands[key].authoredInput, authored).pipe(
                Effect.map(({ regions, ...rest }) => ({
                  ...rest,
                  uniqueIds: regions.map(regionId),
                })),
              );
      yield* productDecode(nativeRequestSchema(key), input, "native.input");
      const replacement = yield* replacementEvidence(target, `${key}.preview`, ctx.preview);
      return {
        request: replacement.regions ? { ...input, replacing: replacement.regions } : input,
        evidence: replacement,
        edit: ctx.bindEdit(["writeIntent", key], "success"),
      };
    }),
    preview
      ? undefined
      : (p, opening, step) =>
          Effect.gen(function* () {
            const answer = yield* step.native({
              key,
              sessionId: opening.sessionId,
              target: opening.act,
              body: p.request,
              cells: p.edit,
            });
            return yield* stepResult(answer);
          }),
  );

export const roomsSheet =
  (key: "sheet.plan" | "sheet.apply"): import("@pe/host-internal/product").CommandBody<Deps> =>
  (deps) =>
    productWorkWrite(
      { key, ...builtinCommands[key] },
      roomsWork,
      deps.documentMark,
      Effect.fn("Rooms.bindSheet")(function* (ctx) {
        const { regions } = stagedRegions(ctx.doc);
        if (!regions.length)
          return yield* productRefusal("No room field is staged. Nothing was written.");
        const replacement = yield* replacementEvidence(ctx.target, "sheet.plan", ctx.preview);
        if (replacement.regions)
          return yield* productRefusal(
            `${replacement.regions.reason}. Preview and apply rooms.draw, rooms.partition, or takeoffs.adopt to recover it.`,
            "sheet.plan-refused",
          );
        const {
          body: { trackedRegionIds, unreadable },
        } = yield* (yield* RevitRead).native("rooms.roster", {
          target: ctx.target,
          request: {},
          via: null,
        });
        if (!trackedRegionIds)
          return yield* productRefusal(
            unreadable?.[0]?.reason ?? "The Rooms record is unreadable.",
            "rooms.record-unreadable",
          );
        const tracked = new Set(trackedRegionIds);
        const refused = regions.flatMap(({ uniqueId, ...values }) =>
          tracked.has(uniqueId)
            ? []
            : Object.keys(values).map((field) => ({
                uniqueId,
                field,
                reason: "The region is missing from the document.",
              })),
        );
        for (const { uniqueId, field } of refused)
          ctx.bindEdit([field, regionCode(uniqueId)], "refused");
        const request = yield* productDecode(
          nativeRequestSchema("rooms.write"),
          {
            regions: regions.filter(({ uniqueId }) => tracked.has(uniqueId)),
          },
          "native.input",
        );
        const cells = request.regions.flatMap(({ uniqueId, ...fields }) =>
          Object.entries(fields).flatMap(([field, value]) =>
            value === undefined
              ? []
              : ctx.bindEdit([field, regionCode(uniqueId)], { uniqueId, field, value }),
          ),
        );
        return { request, evidence: { ...replacement, refused }, refused, cells };
      }),
      (p, opening, step) =>
        Effect.gen(function* () {
          const { regions } = p.request;
          if (key === "sheet.plan")
            return {
              writes: regions,
              refused: p.refused,
              ...(!regions.length && {
                planRefusal:
                  "All staged room fields are on missing regions. Remove them from Work.",
              }),
            };
          if (!regions.length)
            return yield* productRefusal(
              "All staged room fields are on missing regions. Remove them from Work.",
            );
          const answer = yield* step.native({
            key: "rooms.write",
            cells: p.cells,
            body: p.request,
            target: opening.act,
            sessionId: opening.sessionId,
          });
          const result = yield* productDecode(
            nativeResponseSchema("rooms.write"),
            yield* stepResult(answer),
            "native.result",
          );
          return { ...result, refused: p.refused };
        }),
    );

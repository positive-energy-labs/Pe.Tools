/**
 * Portable Worker-ready entry for `@pe/ducts-host` (ADR 0072, Gate 2).
 * Built purely on `@pe/host-core` (`ReadR`, `RevitRead`, `WorkRead`, `HomeRead`, `HeavyReadCache`)
 * with zero `node:*` imports.
 */
import { ductInputError, solve } from "@pe/ducts-domain/duct-loss-math";
import { ductsDocumentSchema } from "@pe/ducts-contract/system-work";
import { ductsFirmSchema } from "@pe/ducts-contract/duct-inputs";
import { product } from "@pe/ducts-contract/product";
import { fansDocumentSchema } from "@pe/fans-contract/fans";
import {
  bindWork,
  documentKeySchema,
  type DocumentKey,
  type SettingTierRead,
} from "@pe/host-contracts/agent";
import { HomeRead, RevitRead, WorkRead, type SettingTier } from "@pe/host-core";
import { defineRead } from "@pe/host-core/reads";
import { Effect, Option } from "effect";
import {
  catalogReading,
  readDuctCatalogsFromContentStore,
  readDuctCatalogsFromHomes,
  resolveCatalogSourceRelPath,
  type CatalogReading,
} from "./catalog-reader.ts";
import {
  acquireSnapshotInputs,
  acquireSnapshotInputsEffect,
  editPatches,
  FIRM_SEED,
  firmLayer,
  snapshotInputs,
  terminalFlowSlot,
  workLayer,
  type FirmReading,
} from "./ducts-inputs.ts";

export {
  acquireSnapshotInputs,
  acquireSnapshotInputsEffect,
  catalogReading,
  editPatches,
  FIRM_SEED,
  firmLayer,
  readDuctCatalogsFromContentStore,
  readDuctCatalogsFromHomes,
  resolveCatalogSourceRelPath,
  snapshotInputs,
  terminalFlowSlot,
  workLayer,
  type CatalogReading,
  type FirmReading,
};

/** Adapt `@pe/host-core` `HomeRead.tiers` entries to the contract `SettingTierRead` shape. */
export function toSettingTierReads(tiers: ReadonlyArray<SettingTier>): SettingTierRead[] {
  return tiers.map((tier) => ({
    tier: tier.home.tier,
    home: tier.home.homeId,
    name: tier.home.label,
    path: tier.at.relPath,
    sha256: tier.sha256,
    ...(tier.value !== null && tier.value !== undefined ? { json: tier.value } : {}),
    ...(tier.problem ? { error: tier.problem } : {}),
  }));
}

/** Portable Effect `ReadDefinition`s for `@pe/ducts-host` on `ReadR`. */
export const ductsCoreReads = {
  ductLoss: defineRead({
    key: product.readings.ductLoss.handle.key,
    input: product.readings.ductLoss.handle.input,
    output: product.readings.ductLoss.handle.data,
    run: ({ target: _target, ...args }) =>
      Effect.sync(() => {
        const error = ductInputError(args);
        return { error, result: error ? null : solve(args) };
      }),
  }),

  snapshot: defineRead({
    key: product.readings.snapshot.handle.key,
    input: product.readings.snapshot.handle.input,
    run: ({ kind: _kind, target, ...request }) =>
      Effect.gen(function* () {
        const revit = yield* RevitRead;
        return request.selector.kind === "roster"
          ? yield* revit.native("ducts.snapshot.roster", {
              via: null,
              role: "acquire",
              target: { kind: "document", key: target },
              request,
            })
          : yield* revit.native("ducts.snapshot.walk", {
              via: null,
              role: "acquire",
              target: { kind: "document", key: target },
              request,
            });
      }),
  }),

  tables: defineRead({
    key: product.readings.tables.handle.key,
    input: product.readings.tables.handle.input,
    run: ({ session, ids }) =>
      Effect.gen(function* () {
        const revit = yield* RevitRead;
        return yield* revit.native("ducts.tables", {
          via: null,
          role: "acquire",
          target: { kind: "session", session },
          request: { ids },
        });
      }),
  }),

  catalogs: defineRead({
    key: product.readings.catalogs.handle.key,
    input: product.readings.catalogs.handle.input,
    output: catalogReading,
    run: ({ target }) =>
      Effect.gen(function* () {
        const homes = yield* HomeRead;
        const tiers = yield* homes.tiers("ducts", target);
        const refs = [...new Map(tiers.map((t) => [t.home.homeId, t.home])).values()];
        if (target) {
          const project = yield* homes.projectHome(target);
          if (Option.isSome(project) && !refs.some((r) => r.homeId === project.value.homeId)) {
            refs.push(project.value);
          }
        }
        return yield* readDuctCatalogsFromHomes(refs);
      }),
  }),

  designLayers: defineRead({
    key: "ducts.design-layers",
    input: documentKeySchema,
    run: (target: DocumentKey) =>
      Effect.gen(function* () {
        const work = yield* WorkRead;
        const homes = yield* HomeRead;
        const ductsWork = yield* work.get(bindWork("duct-systems", target));
        const fansWork = yield* work.get(bindWork("fans", target));
        const rawTiers = yield* homes.tiers("ducts", target);
        const settings = toSettingTierReads(rawTiers);
        const firmTier = rawTiers.find((t) => t.home.tier === "firm");
        const parsedFirm = firmTier?.value ? ductsFirmSchema.safeParse(firmTier.value) : null;
        const firm: FirmReading = !firmTier
          ? { refused: "no-shared-root" }
          : parsedFirm?.success
            ? { firm: parsedFirm.data, path: firmTier.at.relPath, present: true }
            : {
                firm: {},
                path: firmTier.at.relPath,
                present: false,
                ...(firmTier.problem
                  ? { error: firmTier.problem }
                  : parsedFirm && !parsedFirm.success
                    ? { error: parsedFirm.error.message }
                    : {}),
              };
        return {
          ducts: ductsDocumentSchema.parse(ductsWork.doc ?? {}),
          fans: fansDocumentSchema.parse(fansWork.doc ?? {}),
          revision: ductsWork.revision,
          fansRevision: fansWork.revision,
          firm,
          settings,
        };
      }),
  }),
} as const;

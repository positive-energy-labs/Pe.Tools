/**
 * Portable Worker-ready entry for `@pe/ducts-host` (ADR 0072, Gate 2).
 * Built purely on `@pe/host-core` (`ReadR`, `RevitRead`, `WorkRead`, `HomeRead`, `HeavyReadCache`)
 * with zero `node:*` imports.
 */
import { ductInputError, solve } from "@pe/ducts-domain/duct-loss-math";
import { ductsDocumentSchema } from "@pe/ducts-contract/system-work";
import { ductsFirmSchema } from "@pe/ducts-contract/duct-inputs";
import { product } from "@pe/ducts-contract/product";
import { fansDocumentSchema } from "@pe/ducts-contract/fans/fans";
import {
  bindWork,
  documentKeySchema,
  feedDep,
  type DocumentKey,
  type SettingTierRead,
} from "@pe/host-contracts/agent";
import { HomeRead, RevitRead, WorkRead, type SettingTier } from "@pe/host-core";
import { defineRead, recordFeedDep } from "@pe/host-core/reads";
import { Effect } from "effect";
import { readDuctCatalogs, type CatalogReading } from "./catalog-reader.ts";
import {
  acquireSnapshotInputs,
  editPatches,
  FIRM_SEED,
  firmLayer,
  snapshotInputs,
  terminalFlowSlot,
  workLayer,
  type FirmReading,
} from "./ducts-inputs.ts";

import { acquireDuctWalk, snapshotProvenance, walkOwnerKey } from "./walk-owner.ts";
export { rosterInputsFor } from "./ducts-inputs.ts";
export { acquireDuctWalk, snapshotProvenance, walkOwnerKey };
export {
  acquireSnapshotInputs,
  editPatches,
  FIRM_SEED,
  firmLayer,
  snapshotInputs,
  terminalFlowSlot,
  workLayer,
  type CatalogReading,
  type FirmReading,
};

/** Adapt `@pe/host-core` `HomeRead.tiers` entries to the contract `SettingTierRead` shape. */
function toSettingTierReads(tiers: ReadonlyArray<SettingTier>): SettingTierRead[] {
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

const ductHomes = Effect.fn("Ducts.homes")(function* (target: DocumentKey | null) {
  // A pointer change on the same opening publishes only an inventory update.
  if (target) yield* recordFeedDep(feedDep.inventory);
  const homes = yield* HomeRead;
  const tiers = yield* homes.tiers("ducts", target);
  return { tiers, catalogs: readDuctCatalogs(homes, tiers) };
});

export const ductLayers = Effect.fn("Ducts.layers")(function* (target: DocumentKey) {
  const { tiers, catalogs } = yield* ductHomes(target);
  const settings = toSettingTierReads(tiers);
  const firmTier = tiers.find((t) => t.home.tier === "firm");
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
  return { settings, firm, catalogs };
});

/** Portable Effect `ReadDefinition`s for `@pe/ducts-host` on `ReadR`. */
export const ductsCoreReads = {
  ductLoss: defineRead(product.readings.ductLoss.handle, ({ target: _target, ...args }) =>
    Effect.sync(() => {
      const error = ductInputError(args);
      return { error, result: error ? null : solve(args) };
    }),
  ),

  snapshot: defineRead(product.readings.snapshot.handle, ({ kind: _kind, target, ...request }) =>
    Effect.map(acquireDuctWalk(target, request), ({ body, version }) => ({ body, version })),
  ),

  tables: defineRead(product.readings.tables.handle, ({ session, ids }) =>
    Effect.gen(function* () {
      const revit = yield* RevitRead;
      return yield* revit.native("ducts.tables", {
        via: null,
        role: "acquire",
        target: { kind: "session", session },
        request: { ids },
      });
    }),
  ),

  catalogs: defineRead(product.readings.catalogs.handle, ({ target }) =>
    Effect.flatMap(ductHomes(target), ({ catalogs }) => catalogs),
  ),
} as const;
export const designLayers = defineRead({
  key: "ducts.design-layers",
  input: documentKeySchema,
  run: (target: DocumentKey) =>
    Effect.gen(function* () {
      const work = yield* WorkRead;
      const ductsWork = yield* work.get(bindWork("duct-systems", target));
      const fansWork = yield* work.get(bindWork("fans", target));
      const { settings, firm } = yield* ductLayers(target);
      return {
        ducts: ductsDocumentSchema.parse(ductsWork.doc ?? {}),
        fans: fansDocumentSchema.parse(fansWork.doc ?? {}),
        revision: ductsWork.revision,
        fansRevision: fansWork.revision,
        firm,
        settings,
      };
    }),
});

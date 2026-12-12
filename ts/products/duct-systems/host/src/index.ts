/**
 * Portable Worker-ready entry for `@pe/duct-systems-host` (ADR 0072, Gate 2).
 * Built purely on `@pe/host-core` (`ReadR`, `RevitRead`, `WorkRead`, `HomeRead`) + pure domain
 * modules, with zero `node:*` imports.
 */
import * as contracts from "@pe/duct-systems-contract/contract";
import { ductsDesign, stagedDucts } from "@pe/duct-systems-contract/ducts";
import { designCalcSlot } from "@pe/duct-systems-contract/slots";
import { pricingValue, pricingWire } from "@pe/duct-systems-domain/pricing-value";
import { systemList } from "@pe/duct-systems-domain/system-list";
import { resolveCriteria } from "@pe/ducts-domain/calc/inputs";
import { toGrids } from "@pe/ducts-domain/loss-grid";
import { mergeSnapshots, SYSTEMS_PER_READ } from "@pe/ducts-domain/system-reads";
import { TABLE_IDS } from "@pe/ducts-domain/table-ids";
import { acquireSnapshotInputsEffect, ductsCoreReads, firmLayer, workLayer } from "@pe/ducts-host";
import { stateCells } from "@pe/host-contracts/agent/slots";
import { Refused, RevitRead } from "@pe/host-core";
import { defineRead } from "@pe/host-core/reads";
import { Effect } from "effect";

const rosterRead = defineRead({
  key: contracts.roster.key,
  input: contracts.roster.input,
  run: ({ target }) =>
    Effect.gen(function* () {
      const revit = yield* RevitRead;
      const layers = yield* ductsCoreReads.designLayers.run(target);
      const design = ductsDesign(layers.ducts, layers.fans);
      const labelParameter = stagedDucts(design, design).labelParameter ?? undefined;
      let version: string | null = null;
      const acquired = yield* acquireSnapshotInputsEffect(layers.settings, (slots) =>
        revit
          .native("ducts.snapshot.roster", {
            via: null,
            role: "acquire",
            target: { kind: "document", key: target },
            request: {
              ...(Object.keys(slots).length ? { slots } : {}),
              labelParameter,
              selector: { kind: "roster" },
            },
          })
          .pipe(
            Effect.map((response) => {
              version = response.version ?? null;
              return response.body;
            }),
          ),
      );
      if (!version) {
        return yield* new Refused({
          problem: "ducts.missing-version",
          status: 409,
          message: "Duct roster has no observation version",
        });
      }
      return {
        ...acquired.snapshot,
        rows: systemList(acquired.snapshot, null),
        sourceVersion: version,
        slotSources: acquired.flow.slotSources,
      };
    }),
});

/** Portable Effect `ReadDefinition`s for `@pe/duct-systems-host` on `ReadR`. */
export const ductSystemsCoreReads = {
  roster: rosterRead,

  overview: defineRead({
    key: contracts.overview.key,
    input: contracts.overview.input,
    run: (args) =>
      Effect.gen(function* () {
        const { rows, sourceVersion } = yield* rosterRead.run(args);
        return { rows, sourceVersion };
      }),
  }),

  network: defineRead({
    key: contracts.network.key,
    input: contracts.network.input,
    run: (args) =>
      Effect.gen(function* () {
        const revit = yield* RevitRead;
        const roster = yield* rosterRead.run({ target: args.target });
        const layers = yield* ductsCoreReads.designLayers.run(args.target);
        const design = ductsDesign(layers.ducts, layers.fans);
        const staged = stagedDucts(design, design);
        const names = [...new Set(args.system)];
        const unknown = names.filter((name) => !roster.systems.some((s) => s.name === name));
        if (unknown.length) {
          return yield* new Refused({
            problem: "ducts.unknown-system",
            status: 400,
            message: `System is not in this document: ${unknown.join(", ")}`,
          });
        }
        const wanted = [
          ...new Set(
            roster.systems
              .filter((system) => names.includes(system.name))
              .map((system) => system.id),
          ),
        ];
        const parts = [];
        for (let i = 0; i < wanted.length; i += SYSTEMS_PER_READ) {
          const systemIds = wanted.slice(i, i + SYSTEMS_PER_READ);
          const response = yield* revit.native("ducts.snapshot.walk", {
            via: null,
            role: "acquire",
            target: { kind: "document", key: args.target },
            request: {
              slots: roster.slots,
              labelParameter: staged.labelParameter ?? undefined,
              selector: { kind: "systems", systemIds },
            },
          });
          if (!response.version) {
            return yield* new Refused({
              problem: "ducts.missing-version",
              status: 409,
              message: "Duct network has no observation version",
            });
          }
          parts.push({
            ...response.body,
            sourceVersion: response.version,
            slotSources: roster.slotSources,
            systemReads: {
              completed: systemIds,
              missing: systemIds.filter((id) => !response.body.systems.some((s) => s.id === id)),
            },
          });
        }
        return {
          ...(mergeSnapshots(parts) ?? roster),
          slotSources: parts.at(-1)?.slotSources ?? roster.slotSources,
          sourceVersion: parts.length
            ? parts.map((part) => part.sourceVersion).join("+")
            : roster.sourceVersion,
          systemReads: {
            completed: parts.flatMap((part) => part.systemReads.completed),
            missing: parts.flatMap((part) => part.systemReads.missing),
          },
        };
      }),
  }),
} as const;

export {
  designCalcSlot,
  firmLayer,
  pricingValue,
  pricingWire,
  resolveCriteria,
  stateCells,
  TABLE_IDS,
  toGrids,
  workLayer,
};

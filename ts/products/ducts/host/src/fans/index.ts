/**
 * Portable Worker-ready entry for `@pe/fans-host` (ADR 0072, Gate 2).
 * Built purely on `@pe/host-core` (`ReadR`, `RevitRead`, `WorkRead`, `HomeRead`, `sha256Hex`)
 * and `@pe/fans-domain` / `@pe/ducts-domain`, with zero `node:*` imports.
 */
import * as acquisition from "@pe/ducts-contract/product/fans";
import { ductsRosterResponseSchema } from "@pe/ducts-contract/fans/calc-read";
import { ductsDesign } from "@pe/ducts-contract/duct-systems/ducts";
import { elementLabeler } from "@pe/ducts-domain/element-label";
import { toGrids } from "@pe/ducts-domain/loss-grid";
import { suggestRoster } from "@pe/ducts-domain/roster";
import { rosterInputs } from "@pe/ducts-domain/roster-inputs";
import { designLayers, rosterInputsFor, firmLayer, workLayer } from "../index.ts";
import { networkCalcs } from "@pe/ducts-domain/calc/network-calcs";
import { resolveInputs } from "@pe/ducts-domain/calc/index";
import { canonicalRouteInput } from "@pe/host-contracts/agent";
import { sha256Hex } from "@pe/host-core";
import { readValue, defineRead } from "@pe/host-core/reads";
import { Effect } from "effect";

/** Pure deterministic fingerprint using `@pe/host-core`'s sync SHA-256 (zero `node:crypto`). */
export const fansFingerprint = (data: unknown) => sha256Hex(canonicalRouteInput([data]));

/** Portable Effect `ReadDefinition`s for `@pe/fans-host` on `ReadR`. */
export const fanRoster = defineRead(acquisition.fanRoster, ({ target, mark }) =>
  Effect.gen(function* () {
    const saved = yield* readValue(designLayers, target);
    const design = ductsDesign(saved.ducts, saved.fans);
    const { flow, snapshot: acquired } = yield* rosterInputsFor(target, saved);
    const snapshot = {
      ...acquired,
      nodes: acquired.nodes.filter(
        (node) =>
          ductsRosterResponseSchema.shape.rows.element.shape.uniqueId.safeParse(node.uniqueId)
            .success,
      ),
    };
    const inputs = resolveInputs({
      terminalFlow: flow.terminalFlow,
      snapshot,
      work: workLayer(design),
      versions: { Work: saved.revision },
      firm: firmLayer(saved.firm, saved.settings),
    });
    const roster = suggestRoster(snapshot, [], rosterInputs(inputs));
    const label = elementLabeler(snapshot);
    const wanted = mark?.trim().toLowerCase();
    return ductsRosterResponseSchema.parse({
      target,
      activeSlot: flow.slots.terminalFlow,
      slots: flow.coverage,
      rows: [...roster.fans, ...roster.suggestions]
        .map((port) => {
          const unit = snapshot.nodes.find((node) => node.id === port.unitId);
          return {
            unitId: port.unitId,
            uniqueId: unit?.uniqueId,
            portIndex: port.portIndex,
            mark: port.tag || label(port.unitId),
            level: snapshot.levels.find((level) => level.id === unit?.levelId)?.name ?? null,
            system: unit?.systemName ?? null,
            kind: port.kind,
            side: port.side,
            ratedEspInWg: inputs.units[String(port.unitId)]?.esp.value ?? null,
            confirmed: roster.fans.includes(port),
          };
        })
        .filter((row) => wanted === undefined || row.mark.trim().toLowerCase() === wanted),
    });
  }),
);

export const networkCalcsBody = defineRead(acquisition.networkCalcs, (args) =>
  Effect.sync(() =>
    acquisition.networkCalcs.data.parse(
      networkCalcs(
        args.snapshot,
        toGrids(args.tables),
        args.catalogs,
        args.design,
        args.firm,
        args.revision,
      ),
    ),
  ),
);

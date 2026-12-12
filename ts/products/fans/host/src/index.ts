/**
 * Portable Worker-ready entry for `@pe/fans-host` (ADR 0072, Gate 2).
 * Built purely on `@pe/host-core` (`ReadR`, `RevitRead`, `WorkRead`, `HomeRead`, `sha256Hex`)
 * and `@pe/fans-domain` / `@pe/ducts-domain`, with zero `node:*` imports.
 */
import * as contracts from "@pe/fans-contract/contract";
import * as acquisition from "@pe/fans-contract/fans-host-reads";
import { ductsRosterResponseSchema } from "@pe/fans-contract/calc-read";
import { ductsDesign } from "@pe/duct-systems-contract/ducts";
import { elementLabeler } from "@pe/ducts-domain/element-label";
import { toGrids } from "@pe/ducts-domain/loss-grid";
import { suggestRoster } from "@pe/ducts-domain/roster";
import { rosterInputs } from "@pe/ducts-domain/roster-inputs";
import { acquireSnapshotInputsEffect, ductsCoreReads, firmLayer, workLayer } from "@pe/ducts-host";
import { networkCalcs } from "@pe/fans-domain/calc/network-calcs";
import { resolveInputs } from "@pe/fans-domain/calc/index";
import { canonicalRouteInput } from "@pe/host-contracts/agent";
import { RevitRead, sha256Hex } from "@pe/host-core";
import { defineRead } from "@pe/host-core/reads";
import { Effect } from "effect";

/** Pure deterministic fingerprint using `@pe/host-core`'s sync SHA-256 (zero `node:crypto`). */
export const fansFingerprint = (data: unknown) => sha256Hex(canonicalRouteInput([data]));

/** Portable Effect `ReadDefinition`s for `@pe/fans-host` on `ReadR`. */
export const fansCoreReads = {
  roster: defineRead({
    key: acquisition.fanRoster.key,
    input: acquisition.fanRoster.input,
    output: acquisition.fanRoster.data,
    run: ({ target, mark }) =>
      Effect.gen(function* () {
        const revit = yield* RevitRead;
        const saved = yield* ductsCoreReads.designLayers.run(target);
        const design = ductsDesign(saved.ducts, saved.fans);
        const { flow, snapshot: acquired } = yield* acquireSnapshotInputsEffect(
          saved.settings,
          (slots) =>
            revit
              .native("ducts.snapshot.roster", {
                via: null,
                role: "acquire",
                target: { kind: "document", key: target },
                request: {
                  ...(Object.keys(slots).length ? { slots } : {}),
                  selector: { kind: "roster" },
                },
              })
              .pipe(Effect.map((response) => response.body)),
        );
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
  }),

  networkCalcs: defineRead({
    key: acquisition.networkCalcs.key,
    input: acquisition.networkCalcs.input,
    output: acquisition.networkCalcs.data,
    run: (args) =>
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
  }),
} as const;

export { contracts };

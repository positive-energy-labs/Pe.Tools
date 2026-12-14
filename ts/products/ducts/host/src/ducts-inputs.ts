import { Effect } from "effect";
import { RevitRead } from "@pe/host-core";
import { ductsDesign, stagedDucts } from "@pe/ducts-contract/duct-systems/ducts";
/**
 * The host side of the inputs resolver (ducts LEDGER 2026-10-29): load the layers the pure
 * `resolveInputs` reads (Work's staged edits, the firm file) and turn a sheet's `edits` into Work
 * patches. `Settings/ducts.json` in the project home, then in the firm home (read through the host),
 * is the base under Work; a criterion neither states runs on the engine default
 * below and is labelled `default`, so a sheet never prices on an unnamed constant.
 */
import {
  DUCTS_CRITERIA_CELLS,
  type DuctsCriteriaCell,
  type DuctsFirm,
  type DuctsFirmFile,
} from "@pe/ducts-contract/duct-inputs";
import { serveSetting, type DocumentKey, type SettingTierRead } from "@pe/host-contracts/agent";
import { ductParameterSlots, ductSlotRequest } from "@pe/ducts-contract/system-work";
import type { FirmValue } from "@pe/host-internal/firm-file";
import type { DuctSnapshot } from "@pe/ducts-domain/types";
import { slotCoverage, REVIT_FLOW_SLOT } from "@pe/ducts-domain/kernel/terminal-flow";
export const snapshotInputs = (settings: readonly SettingTierRead[], snapshot: DuctSnapshot) => {
  const flow = terminalFlowSlot(settings, snapshot);
  // A derived input view; the retained native body and its parameter facts stay unchanged.
  return { snapshot: { ...snapshot, slots: { ...snapshot.slots, ...flow.slots } }, flow };
};

export const acquireSnapshotInputs = <E, R>(
  settings: readonly SettingTierRead[],
  read: (slots: ReturnType<typeof ductSlotRequest>) => Effect.Effect<DuctSnapshot, E, R>,
) => Effect.map(read(ductSlotRequest(settings)), (snapshot) => snapshotInputs(settings, snapshot));

export const rosterInputsFor = Effect.fn("Ducts.rosterInputs")(function* (
  target: DocumentKey,
  saved: {
    settings: readonly SettingTierRead[];
    ducts: Parameters<typeof ductsDesign>[0];
    fans: Parameters<typeof ductsDesign>[1];
  },
) {
  const revit = yield* RevitRead;
  const design = ductsDesign(saved.ducts, saved.fans);
  const labelParameter = stagedDucts(design, design).labelParameter ?? undefined;
  const slots = ductSlotRequest(saved.settings);
  const { body, version } = yield* revit.native("ducts.snapshot.roster", {
    via: null,
    role: "acquire",
    target: { kind: "document", key: target },
    request: {
      ...(Object.keys(slots).length ? { slots } : {}),
      labelParameter,
      selector: { kind: "roster" },
    },
  });
  return { ...snapshotInputs(saved.settings, body), version };
});

/** One project choice, measured before the fan walk when no setting serves a name. */
export function terminalFlowSlot(settings: readonly SettingTierRead[], snapshot: DuctSnapshot) {
  const slots = ductSlotRequest(settings),
    named = slots.terminalFlow;
  const coverage = slotCoverage(snapshot.nodes, [named ?? "PE_M_Grd_AirFlow"]).filter(
    (row) => row.slot === (named ?? "PE_M_Grd_AirFlow") || row.slot === REVIT_FLOW_SLOT,
  );
  const chosen = coverage.find((row) => row.slot === (named ?? coverage[0]?.slot));
  if (!chosen) throw Error("Terminal airflow coverage returned no candidate");
  const better = coverage.find((row) => row.covered > chosen.covered);
  const label = (slot: string) => (slot === REVIT_FLOW_SLOT ? "Revit Flow" : slot);
  const slotSources = ductParameterSlots(settings);
  const terminal = slotSources.terminalFlow;
  const ref = `${terminal.source} · ${chosen.slot}${named ? "" : " chosen by coverage"} ${chosen.covered}/${chosen.total}`;
  return {
    slots: { ...slots, terminalFlow: chosen.slot },
    coverage,
    slotSources: { ...slotSources, terminalFlow: { ...terminal, note: terminal.note ?? ref } },
    terminalFlow: { slot: chosen.slot, ref },
    terminalFlowNote:
      named && better
        ? `${chosen.covered}/${chosen.total} terminals have ${label(chosen.slot)}; ${label(better.slot)} covers ${better.covered}. Save terminalFlow = ${label(better.slot)} at project`
        : undefined,
  };
}

import { FIRM_SEED } from "@pe/ducts-domain/input-layers";
export { FIRM_SEED, workLayer } from "@pe/ducts-domain/input-layers";

/** The ducts firm file as read through the firm home, or refused without a firm home. */
export type FirmReading = FirmValue<DuctsFirmFile>;

/**
 * The base layer a resolver runs on (ADR 0037 rule 8): each criterion from the project home's file,
 * else the firm home's, else the engine default, with the tier that served it. A firm home that was
 * not found, or holds no file, serves nothing: its criteria are `default`, never `firm`.
 */
export function firmLayer(reading: FirmReading, settings: readonly SettingTierRead[]): DuctsFirm {
  const firmFile = "refused" in reading || !reading.present ? null : reading.firm;
  const criteria: Record<string, unknown> = structuredClone(FIRM_SEED.criteria);
  const served: Record<string, "project" | "firm" | "default"> = {};
  for (const [cell, declared] of Object.entries(DUCTS_CRITERIA_CELLS)) {
    const [key, side] = declared.layer;
    const { value, tier } = serveSetting<number | string>(
      settings,
      ["project", "firm"],
      ["criteria", ...declared.layer],
      declared.value,
    );
    served[cell as DuctsCriteriaCell] = tier as "project" | "firm" | "default";
    if (value == null) continue;
    if (side) (criteria[key] as Record<string, unknown>)[side] = value;
    else criteria[key] = value;
  }
  return {
    version: firmFile?.version ?? (firmFile ? "firm" : FIRM_SEED.version),
    criteria: criteria as DuctsFirm["criteria"],
    served,
  };
}

export { editPatches } from "@pe/ducts-domain/calc/edits";

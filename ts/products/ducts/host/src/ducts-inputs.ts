import type { z } from "zod";
import { Effect } from "effect";
import { acquireDuctWalk } from "./walk-owner.ts";
import { ductsDesign, stagedDucts } from "@pe/ducts-contract/duct-systems/ducts";
import {
  collectCriteria,
  ductsCriteriaValuesSchema,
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
  const design = ductsDesign(saved.ducts, saved.fans);
  const labelParameter = stagedDucts(design, design).labelParameter ?? undefined;
  const slots = ductSlotRequest(saved.settings);
  const { body, version, reuse } = yield* acquireDuctWalk(target, {
    ...(Object.keys(slots).length ? { slots } : {}),
    labelParameter,
    selector: { kind: "roster" },
  });
  return { ...snapshotInputs(saved.settings, body), version, reuse };
});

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

export type FirmReading = FirmValue<DuctsFirmFile>;

export function firmLayer(reading: FirmReading, settings: readonly SettingTierRead[]): DuctsFirm {
  const firmFile = "refused" in reading || !reading.present ? null : reading.firm;
  const served: NonNullable<DuctsFirm["served"]> = {};
  const criteria = collectCriteria(ductsCriteriaValuesSchema, (cell, declared) => {
    const { value, tier } = serveSetting<z.output<typeof declared.value>>(
      settings,
      ["project", "firm"],
      ["criteria", ...declared.layer],
      declared.value,
    );
    served[cell] = tier as "project" | "firm" | "default";
    return value ?? declared.initial;
  });
  return {
    version: firmFile?.version ?? (firmFile ? "firm" : FIRM_SEED.version),
    criteria,
    served,
  };
}

export { editPatches } from "@pe/ducts-domain/calc/edits";

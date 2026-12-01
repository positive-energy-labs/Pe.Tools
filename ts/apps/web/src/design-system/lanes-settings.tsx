/**
 * Specimen: the production Settings → Pea view (`ProviderSettings`) on four sample machines, at the
 * Settings pane's 388 px and a wide 1366 px. A regression surface for the grid; nothing reaches a
 * host. URL: /design-system/lanes-settings?machine=coworker&w=388 (w=0 fills the pane)
 */
import { ProviderSettings } from "#/machine/provider-settings";
import { SAMPLE_MACHINES, type SampleMachineId } from "#/machine/lane-samples";
import { Provenance } from "@pe/kit/lang/section";

export function LanesSettingsSpecimen({
  machine,
  width,
}: {
  machine: SampleMachineId;
  width: number;
}) {
  const sample = SAMPLE_MACHINES[machine];
  return (
    <div
      id={`lanes-settings-${machine}`}
      data-surface="page"
      className="px-3 py-2"
      style={{ width: width || undefined }}
    >
      <Provenance>{`sample · ${sample.name} · ${sample.says}`}</Provenance>
      <ProviderSettings
        snapshot={sample.snapshot}
        lanes={sample.lanes}
        defaultChoice={sample.default}
        disabled={false}
        apply={async () => {}}
        choose={async () => {}}
      />
    </div>
  );
}

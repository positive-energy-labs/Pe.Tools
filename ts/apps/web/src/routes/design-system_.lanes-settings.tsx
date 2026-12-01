/** /design-system/lanes-settings — Settings → Pea on sample machines (?machine=&w=). */
import { createFileRoute } from "@tanstack/react-router";
import { LanesSettingsSpecimen } from "#/design-system/lanes-settings";
import { SAMPLE_MACHINES, type SampleMachineId } from "#/machine/lane-samples";

const ids = Object.keys(SAMPLE_MACHINES) as SampleMachineId[];

export const Route = createFileRoute("/design-system_/lanes-settings")({
  validateSearch: (search: Record<string, unknown>) => ({
    machine: ids.find((id) => id === search.machine),
    w: Number(search.w) || 388,
  }),
  component: LanesSettingsRoute,
});

function LanesSettingsRoute() {
  const { machine, w } = Route.useSearch();
  return (
    <div className="flex flex-col gap-6 p-4">
      {ids
        .filter((id) => !machine || id === machine)
        .map((id) => (
          <LanesSettingsSpecimen key={id} machine={id} width={w} />
        ))}
    </div>
  );
}

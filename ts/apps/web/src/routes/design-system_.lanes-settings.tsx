/** /design-system/lanes-settings — Settings → Pea on sample machines (?machine=&w=). */
import { LanesSettingsSpecimen } from "#/design-system/lanes-settings";
import { SAMPLE_MACHINES, type SampleMachineId } from "#/machine/lane-samples";
import { createFileRoute } from "@tanstack/react-router";

const ids = Object.keys(SAMPLE_MACHINES).filter((id): id is SampleMachineId =>
  Object.hasOwn(SAMPLE_MACHINES, id),
);

export const Route = createFileRoute("/design-system_/lanes-settings")({
  validateSearch: (search: Record<string, unknown>) => ({
    machine: ids.find((id) => id === search.machine),
    // 0 fills the pane: a wide window is the app at that size, the pane being what it is there.
    w: search.w === undefined ? 388 : Number(search.w) || 0,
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

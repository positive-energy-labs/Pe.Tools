/**
 * /design-system/lanes-picker — the composer's model picker on sample machines.
 * URL: ?machine=coworker|owner|nothing|credit|crowded&chat=new|started&width=388
 */
import { createFileRoute } from "@tanstack/react-router";
import {
  LanesPickerSpecimen,
  PICKER_MACHINES,
  type PickerMachine,
} from "#/design-system/lanes-picker";

export const Route = createFileRoute("/design-system_/lanes-picker")({
  validateSearch: (search: Record<string, unknown>) => ({
    machine:
      (search.machine as string) in PICKER_MACHINES
        ? (search.machine as PickerMachine)
        : "coworker",
    chat: search.chat === "started" ? ("started" as const) : ("new" as const),
    width: Number(search.width) > 0 ? Number(search.width) : undefined,
  }),
  component: LanesPickerRoute,
});

function LanesPickerRoute() {
  const { machine, chat, width } = Route.useSearch();
  return (
    <LanesPickerSpecimen
      key={`${machine}:${chat}`}
      machine={machine}
      started={chat === "started"}
      width={width}
    />
  );
}

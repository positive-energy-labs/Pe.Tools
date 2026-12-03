/**
 * /design-system/lanes-picker — the composer's model picker on sample machines.
 * URL: ?machine=coworker|owner|nothing|credit|crowded&chat=new|started&width=388
 */
import {
  LanesPickerSpecimen,
  PICKER_MACHINES,
  type PickerMachine,
} from "#/design-system/lanes-picker";
import { createFileRoute } from "@tanstack/react-router";

const isMachine = (value: unknown): value is PickerMachine =>
  typeof value === "string" && Object.hasOwn(PICKER_MACHINES, value);

export const Route = createFileRoute("/design-system_/lanes-picker")({
  validateSearch: (search: Record<string, unknown>) => ({
    machine: isMachine(search.machine) ? search.machine : "coworker",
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

/**
 * /crossing?selection=<json>&scene=<sha> opens one dated picture to pin a crossing;
 * /crossing?pin=<id> reopens a pin exactly as saved, naming any retained input that is gone.
 * The address is the selection and the scene digest: the picture asks for nothing live.
 */
import { createFileRoute } from "@tanstack/react-router";
import { spacePinInputSchema } from "@pe/host-contracts/agent";
import { OutcomeLine } from "@pe/ui/write";
import { z } from "zod";
import { Crossing } from "#/scene/crossing/crossing";

const json = (value: unknown) => {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
};
const optional = <S extends z.ZodType>(schema: S, value: unknown) => {
  const parsed = schema.safeParse(value);
  return parsed.success ? (parsed.data as z.output<S>) : undefined;
};

export const Route = createFileRoute("/crossing")({
  validateSearch: (search: Record<string, unknown>) => ({
    pin: optional(z.uuid(), search.pin),
    scene: optional(spacePinInputSchema.shape.scene, search.scene),
    selection: optional(spacePinInputSchema.shape.selection, json(search.selection)),
  }),
  component: CrossingRoute,
});

function CrossingRoute() {
  const { pin, scene, selection } = Route.useSearch();
  if (pin) return <Crossing key={pin} address={{ pin }} />;
  if (scene && selection)
    return <Crossing key={`${scene}:${selection.observationId}`} address={{ scene, selection }} />;
  return (
    <div className="p-2">
      <OutcomeLine
        kind="advisory"
        text="Name a pin (?pin=<id>), or a selection and its scene digest"
      />
    </div>
  );
}

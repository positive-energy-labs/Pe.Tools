/**
 * /crossing?pin=<id> reopens a saved pin via one pin ID, naming any missing/corrupt input;
 * /crossing?ask=<json> asks the host ONE dated `space.query` scene question so the host itself
 * binds picture digest, selection (basis + observationIds), and omissions as one unit — the URL can
 * never pair an arbitrary scene digest with an independent selection (`own-astra-crossing-pair`).
 */
import { createFileRoute } from "@tanstack/react-router";
import { documentBasisSchema, documentKeySchema } from "@pe/host-contracts/agent";
import { OutcomeLine } from "@pe/ui/write";
import { z } from "zod";
import { Crossing } from "#/scene/crossing/crossing";
import type { SpaceAsk } from "#/scene/scene-source";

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

const crossingAskSchema = z.strictObject({
  documentKey: documentKeySchema.optional(),
  observationId: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  observationIds: z
    .array(z.string().regex(/^[0-9a-f]{64}$/))
    .min(1)
    .optional(),
  basis: documentBasisSchema.optional(),
  intent: z.enum(["saved", "analysis"]).optional(),
  question: z.strictObject({
    kind: z.literal("scene"),
    scene: z.unknown(),
  }),
});

export const Route = createFileRoute("/crossing")({
  validateSearch: (search: Record<string, unknown>) => ({
    pin: optional(z.uuid(), search.pin),
    ask: optional(crossingAskSchema, json(search.ask)),
  }),
  component: CrossingRoute,
});

function CrossingRoute() {
  const { pin, ask } = Route.useSearch();
  if (pin) return <Crossing key={pin} address={{ pin }} />;
  if (ask)
    return (
      <Crossing
        key={JSON.stringify(ask)}
        address={{ ask: ask as SpaceAsk & { question: { kind: "scene" } } }}
      />
    );
  return (
    <div className="p-2">
      <OutcomeLine
        kind="advisory"
        text="Name a pin (?pin=<id>), or one host-resolved scene ask (?ask=<json>)"
      />
    </div>
  );
}

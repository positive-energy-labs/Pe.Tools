import { Button, OutcomeLine } from "@pe/ui/write";
import type { Psc1Metadata } from "#/scene/psc1";

/** Shared by every native picture. Only a click may acquire detailed geometry. */
export function DetailedRead({
  metadata,
  pending,
  overview,
  refusal,
  onRead,
}: {
  metadata?: Psc1Metadata | null;
  pending?: boolean;
  overview?: boolean;
  refusal?: string | null;
  onRead: () => void;
}) {
  const cost = metadata?.evidence.geometryCost;
  return (
    <>
      <Button
        kind="quiet"
        label={overview ? "Use overview" : "Read detailed"}
        busy={pending}
        refusal={refusal}
        hint="Detailed reads use at least 5 ft of context. Revit keeps tessellated geometry in memory until the model closes."
        onPress={onRead}
      />
      {pending && (
        <Button
          kind="quiet"
          label="Stop"
          hint="Stop waiting for detail; Revit may finish work already dispatched."
          onPress={onRead}
        />
      )}
      {metadata && (
        <OutcomeLine
          kind="advisory"
          text={`Context ${metadata.effectiveContextPaddingFt} ft${cost ? ` / planned ${cost.plannedCount} / newly tessellated ${cost.newlyTessellatedCount} / document holds ${cost.cumulativeTessellatedCount}` : ""}`}
          detail="Revit keeps tessellated geometry in memory until the model closes."
        />
      )}
    </>
  );
}

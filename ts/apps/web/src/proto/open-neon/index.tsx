import { Surface } from "@pe/ui/pane";
import { VariantSwitcher, type VariantKey } from "./components/switcher.tsx";
import { useOpenNeonWorld } from "./state.ts";
import { VariantATimetable } from "./variants/variant-a-timetable.tsx";
import { VariantBCockpit } from "./variants/variant-b-cockpit.tsx";
import { VariantCPatchBay } from "./variants/variant-c-patchbay.tsx";
import { VariantDCommandLedger } from "./variants/variant-d-command.tsx";

export type { VariantKey };

export function OpenNeonProto(p: { variant: VariantKey; onVariant: (next: VariantKey) => void }) {
  const world = useOpenNeonWorld();

  return (
    <Surface>
      <div
        data-proto-open-neon=""
        className="fixed inset-x-0 top-[var(--rail-h,40px)] bottom-0 z-30 flex flex-col bg-(--recess) pb-10"
      >
        {p.variant === "a" && <VariantATimetable world={world} />}
        {p.variant === "b" && <VariantBCockpit world={world} />}
        {p.variant === "c" && <VariantCPatchBay world={world} />}
        {p.variant === "d" && <VariantDCommandLedger world={world} />}
      </div>
      <VariantSwitcher variant={p.variant} onSelect={p.onVariant} />
    </Surface>
  );
}

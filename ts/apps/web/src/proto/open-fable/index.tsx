/**
 * /proto-open-fable: a cleanroom protoui round for Open / Sessions / Documents (2026-12-13).
 * Four structures over one fixture world and one simulated host. On trial: the mental model
 * (document, session, topology, command) and how the SDK's full flag set is disclosed. Stand-in:
 * all data and every command (fixture only). See REVIT-AX-PROPOSAL.md beside this file.
 */
import "./open-fable.css";
import { DeskProvider } from "./store.tsx";
import { VariantSwitcher, type Variant } from "./switcher.tsx";
import { Timetable } from "./variant-a-timetable.tsx";
import { EngineRoom } from "./variant-b-engines.tsx";
import { Chart } from "./variant-c-chart.tsx";
import { Manifest } from "./variant-d-manifest.tsx";

export const VARIANTS = [
  { id: "a", name: "Timetable" },
  { id: "b", name: "Engine room" },
  { id: "c", name: "Chart" },
  { id: "d", name: "Manifest" },
] as const satisfies readonly Variant[];
export type VariantId = (typeof VARIANTS)[number]["id"];
export const variantOf = (value: unknown): VariantId =>
  VARIANTS.find((v) => v.id === value)?.id ?? "a";

const BODY = { a: Timetable, b: EngineRoom, c: Chart, d: Manifest } as const;

export function OpenFable(p: { variant: VariantId; onVariant: (id: VariantId) => void }) {
  const Body = BODY[p.variant];
  return (
    <DeskProvider>
      <div className="of-root" data-of-variant={p.variant}>
        <Body key={p.variant} />
      </div>
      {import.meta.env.DEV && (
        <VariantSwitcher
          variants={VARIANTS}
          value={p.variant}
          onChange={(id) => p.onVariant(variantOf(id))}
        />
      )}
    </DeskProvider>
  );
}

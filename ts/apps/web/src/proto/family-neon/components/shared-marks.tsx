/**
 * Reusable House-taste marks & armed controls shared across `/proto-family-neon` variants.
 * Uses `@pe/ui/write`, `@pe/ui/tactile`, and `@pe/ui/ground` tokens exclusively.
 */
import { useState } from "react";
import {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverTitle,
  PopoverTrigger,
} from "@pe/ui/tactile";
import { Button, Chip, Switch, Switcher, ValueDiff } from "@pe/ui/write";
import { DISCHARGE_OPTIONS, type FoundryState, type PlanReceipt } from "../state.ts";
import type { ProvenanceKind } from "../types.ts";

/** One mark, one meaning: solid = cited, ƒx = derived, dashed = estimated, alarm = ungrounded. */
export function ProvenanceMark({
  kind,
  label,
  hint,
  onClick,
}: {
  readonly kind: ProvenanceKind;
  readonly label?: string;
  readonly hint?: string;
  readonly onClick?: () => void;
}) {
  const text =
    label ??
    (kind === "cited"
      ? "CITED"
      : kind === "derived"
        ? "ƒx"
        : kind === "estimated"
          ? "EST"
          : "UNGROUNDED");
  const tone =
    kind === "estimated"
      ? "caution"
      : kind === "ungrounded"
        ? "alarm"
        : kind === "cited"
          ? "done"
          : undefined;
  const chip = (
    <Chip tone={tone} dashed={kind === "estimated"} hint={hint}>
      {text}
    </Chip>
  );
  if (!onClick) return chip;
  return (
    <button type="button" onClick={onClick} className="cursor-pointer hover:opacity-85">
      {chip}
    </button>
  );
}

/** Doctrine P2: One armed Plan & Apply button in the route head with top-layer tactile Popover. */
export function ArmedPlanButton({
  state,
  mode = "single",
  onApplied,
}: {
  readonly state: FoundryState;
  readonly mode?: "single" | "fleet-batch";
  readonly onApplied?: (receipt: PlanReceipt) => void;
}) {
  const [open, setOpen] = useState(false);

  if (mode === "fleet-batch") {
    const selected = state.fleetRows.filter((r) => state.selectedFleetIds.has(r.id));
    const readyCount = selected.filter((r) => r.patchPlan.status === "ready").length;
    const refusedCount = selected.filter((r) => r.patchPlan.status === "refused").length;
    const driftCount = selected.filter((r) => r.patchPlan.status === "drift-blocked").length;
    const convergedCount = selected.filter((r) => r.patchPlan.status === "converged").length;

    return (
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger data-control={readyCount > 0 ? "commit" : "framed"} aria-pressed={open}>
          Plan &amp; Apply Batch ({readyCount} ready)
        </PopoverTrigger>
        <PopoverContent side="bottom" align="end" sideOffset={6} className="w-96 p-3">
          <PopoverTitle className="font-strong">
            Dry-Run Batch Plan · {state.activeMigratorPreset}.json
          </PopoverTitle>
          <PopoverDescription className="mt-1 text-ink-2">
            Targets {selected.length} loaded project families · single-transaction safety enabled.
          </PopoverDescription>
          <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 border-y border-line py-2 font-mono text-small">
            <dt className="text-ink-2">Ready to patch</dt>
            <dd className="text-end font-strong">{readyCount}</dd>
            <dt className="text-ink-2">Already converged</dt>
            <dd className="text-end" data-tone="done">
              {convergedCount}
            </dd>
            <dt className="text-ink-2">Drift-blocked (re-plan)</dt>
            <dd className="text-end" data-tone={driftCount > 0 ? "caution" : undefined}>
              {driftCount}
            </dd>
            <dt className="text-ink-2">Refused (held)</dt>
            <dd className="text-end" data-tone={refusedCount > 0 ? "alarm" : undefined}>
              {refusedCount}
            </dd>
          </dl>
          {(refusedCount > 0 || driftCount > 0) && (
            <p className="mt-2 text-small text-ink-2" data-tone="caution">
              Blocked families stay untouched and appear in the convergence residue receipt.
            </p>
          )}
          <div className="mt-3 flex items-center justify-end gap-2">
            <Button kind="quiet" label="Close" onPress={() => setOpen(false)} />
            <Button
              kind="commit"
              label={readyCount > 0 ? `Apply to ${readyCount} Families` : "Verify Convergence"}
              onPress={() => {
                const rcpt = state.applyMigratorBatch(state.activeMigratorPreset);
                onApplied?.(rcpt);
                setOpen(false);
              }}
            />
          </div>
        </PopoverContent>
      </Popover>
    );
  }

  const staged = state.stagedForActiveFamily;
  const drift = state.driftForActiveFamily;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger data-control={staged.length > 0 ? "commit" : "framed"} aria-pressed={open}>
        {staged.length > 0 ? `Plan & Apply (${staged.length} staged)` : "Plan & Build .rfa"}
      </PopoverTrigger>
      <PopoverContent side="bottom" align="end" sideOffset={6} className="w-[420px] p-3">
        <PopoverTitle className="font-strong">Dry-Run Plan · {state.family.shortName}</PopoverTitle>
        <PopoverDescription className="mt-0.5 font-mono text-small text-ink-2">
          Hash {state.currentPlanHash} · {staged.length} staged · {drift.length} drift
        </PopoverDescription>
        <div className="mt-2 max-h-48 overflow-auto border-y border-line py-2">
          {staged.length === 0 ? (
            <p className="text-ink-2">
              Zero staged parameter edits. Applying runs a clean convergence check & `.rfa` build.
            </p>
          ) : (
            <ul className="grid gap-1">
              {staged.map((s) => {
                const orig = state.family.values[s.typeName]?.[s.paramName] ?? "";
                return (
                  <li
                    key={`${s.paramName}-${s.typeName}`}
                    className="flex items-center justify-between gap-2 font-mono text-small"
                  >
                    <span className="min-w-0 truncate">
                      {s.stagedBy === "pea" && (
                        <span data-tone="pea" className="mr-1 font-strong">
                          pea
                        </span>
                      )}
                      {s.paramName} <span className="text-ink-2">({s.typeName})</span>
                    </span>
                    <ValueDiff from={orig} to={s.value} />
                  </li>
                );
              })}
            </ul>
          )}
        </div>
        {drift.length > 0 && (
          <p className="mt-2 text-small" data-tone="alarm">
            {drift.length} cell(s) drifted in Revit since capture — applying overwrites Revit with
            staged Work.
          </p>
        )}
        <div className="mt-3 flex items-center justify-between gap-2">
          {staged.length > 0 ? (
            <Button
              kind="quiet"
              label="Discard Staged"
              onPress={() => {
                state.discardStagedForActiveFamily();
                setOpen(false);
              }}
            />
          ) : (
            <span />
          )}
          <div className="flex items-center gap-2">
            <Button kind="quiet" label="Cancel" onPress={() => setOpen(false)} />
            <Button
              kind="commit"
              label={staged.length > 0 ? "Apply & Verify" : "Build & Verify"}
              onPress={() => {
                const rcpt = state.applySingleFamilyPlan();
                onApplied?.(rcpt);
                setOpen(false);
              }}
            />
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

/** Interactive Toggle Simulator for HCB (Mixing Box / OA Top) and CAP (Discharge K..P). */
export function FamilyToggleControls({ state }: { readonly state: FoundryState }) {
  if (state.activeFamilyId === "magic-aire-hcb") {
    return (
      <div className="flex flex-wrap items-center gap-4">
        <Switch
          label="Mixing Box"
          checked={state.toggles.mixingBox}
          act={(next) => {
            state.setToggles((t) => ({ ...t, mixingBox: next }));
            return { kind: "ok", text: "" };
          }}
        />
        <Switch
          label="Mixing Box OA Top"
          checked={state.toggles.mixingBoxOaTop}
          refusal={!state.toggles.mixingBox ? "Enable Mixing Box first" : null}
          act={(next) => {
            state.setToggles((t) => ({ ...t, mixingBoxOaTop: next }));
            return { kind: "ok", text: "" };
          }}
        />
        {!state.toggles.mixingBox && (
          <Chip
            tone="alarm"
            hint="Revit connectors remain active even when Mixing Box solid is hidden"
          >
            2 OA connectors exposed
          </Chip>
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="caps text-ink-2">Discharge (1–6)</span>
      <Switcher
        label="Discharge arrangement"
        value={String(state.toggles.dischargeOption)}
        options={DISCHARGE_OPTIONS.map((d) => ({
          value: String(d.code),
          label: `${d.code}:${d.letter}`,
          hint: `${d.label} — ${d.note}`,
        }))}
        onChange={(v) =>
          state.setToggles((t) => ({
            ...t,
            dischargeOption: Number(v) as 1 | 2 | 3 | 4 | 5 | 6,
          }))
        }
      />
    </div>
  );
}

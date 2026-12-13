/**
 * Verification & Gut-Check Panel: `family.look` orthographic views, `family.loadTest`
 * project warning findings, and convergence / residue receipts.
 */
import { Section } from "@pe/ui/pane";
import { Chip } from "@pe/ui/write";
import type { FoundryState } from "../state.ts";
import { AnatomySchematic } from "./anatomy-schematic.tsx";
import { FamilyToggleControls } from "./shared-marks.tsx";

export function VerifyPanel({ state }: { readonly state: FoundryState }) {
  const { family, activeType } = state;

  return (
    <div className="grid gap-3">
      <Section
        label="Live Toggle Gut-Check · family.look"
        aside={
          <Chip tone="done">
            {family.lookViews.filter((v) => v.status === "ok").length}/{family.lookViews.length}{" "}
            views clean
          </Chip>
        }
      >
        <div className="mb-2 border border-line bg-(--artifact) p-2">
          <FamilyToggleControls state={state} />
        </div>
        <AnatomySchematic
          family={family}
          activeType={activeType}
          getValue={(p) => state.getEffectiveValue(family.id, p, activeType)}
          toggles={state.toggles}
          selection={state.anatomySelection}
          onSelect={(sel) => {
            state.setAnatomySelection(sel);
            if (sel.relatedParams[0]) state.jumpToParamAndCitation(sel.relatedParams[0]);
          }}
          viewMode="compact"
        />
        <div className="mt-2 divide-y divide-line border border-line bg-(--page)">
          {family.lookViews.map((v) => (
            <div key={v.id} className="flex items-center justify-between gap-2 px-2 py-1">
              <span className="font-strong">{v.label}</span>
              <span className="min-w-0 flex-1 truncate text-ink-2">{v.note}</span>
              <Chip tone={v.status === "ok" ? "done" : "caution"}>
                {v.status === "ok" ? "PASS" : "CHECK"}
              </Chip>
            </div>
          ))}
        </div>
      </Section>

      <Section
        label="Project Load Test · family.loadTest"
        aside={
          <span className="font-mono text-ink-2">{family.loadTestFindings.length} checks</span>
        }
      >
        <div className="divide-y divide-line border border-line bg-(--page)">
          {family.loadTestFindings.map((f) => (
            <div
              key={f.id}
              data-damage={f.severity === "alarm" ? "" : undefined}
              className="grid gap-0.5 px-2 py-1.5"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono font-strong">{f.subject}</span>
                <Chip
                  tone={
                    f.severity === "alarm" ? "alarm" : f.severity === "caution" ? "caution" : "done"
                  }
                >
                  {f.severity.toUpperCase()}
                </Chip>
              </div>
              <p>{f.summary}</p>
              <p className="text-ink-2">{f.detail}</p>
            </div>
          ))}
        </div>
      </Section>

      <Section label="Convergence & Build Receipts">
        <div className="divide-y divide-line border border-line bg-(--page)">
          {state.receipts.map((r) => (
            <div key={r.id} className="grid gap-0.5 px-2 py-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono text-ink-2">
                  {r.timestamp} · {r.planHash}
                </span>
                <Chip tone={r.converged ? "done" : "caution"}>
                  {r.converged ? "CONVERGED" : `${r.refusedCount} HELD`}
                </Chip>
              </div>
              <p>{r.summary}</p>
              {r.residue.length > 0 && (
                <ul className="mt-1 list-disc pl-4 font-mono text-small" data-tone="caution">
                  {r.residue.map((res, i) => (
                    <li key={i}>{res}</li>
                  ))}
                </ul>
              )}
            </div>
          ))}
        </div>
      </Section>
    </div>
  );
}

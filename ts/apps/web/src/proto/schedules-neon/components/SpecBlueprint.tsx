import { useMemo, useState } from "react";
import { JsonEditor, type Problem } from "@pe/ui/editor";
import { Section } from "@pe/ui/pane";
import { Sortable } from "@pe/ui/tactile";
import { Button, Chip } from "@pe/ui/write";
import { FRAGMENT_BY_ID, FRAGMENT_BY_REF } from "../fixtures/schedules-data";
import { SCHEDULE_SPEC_SCHEMA, scheduleSpecOptions } from "../fixtures/spec-schema";
import type { ScheduleDataset, ScheduleSpecDoc } from "../fixtures/types";
import type { ScheduleStore } from "../state/use-schedule-store";

interface SpecBlueprintProps {
  readonly schedule: ScheduleDataset;
  readonly store: ScheduleStore;
  readonly focusedColumnKey?: string | null;
  readonly layout?: "split" | "stacked";
}

export function SpecBlueprint({
  schedule,
  store,
  focusedColumnKey = null,
  layout = "split",
}: SpecBlueprintProps) {
  const jsonText = store.specJsonBySchedule[schedule.id] ?? JSON.stringify(schedule.spec, null, 2);
  const [problems, setProblems] = useState<readonly Problem[]>([]);
  const [expandedFrag, setExpandedFrag] = useState<string | null>(null);

  const parsed = useMemo<ScheduleSpecDoc | null>(() => {
    try {
      return JSON.parse(jsonText) as ScheduleSpecDoc;
    } catch {
      return null;
    }
  }, [jsonText]);

  const includeIds = useMemo<readonly string[]>(() => {
    if (!parsed?.Fields) return schedule.fragments;
    const ids: string[] = [];
    for (const f of parsed.Fields) {
      if (!f.$include) continue;
      const frag = FRAGMENT_BY_REF.get(f.$include);
      const id = frag?.id ?? f.$include.split("/").at(-1) ?? f.$include;
      if (!ids.includes(id)) ids.push(id);
    }
    return ids;
  }, [parsed, schedule.fragments]);

  const inlineFields = useMemo(() => (parsed?.Fields ?? []).filter((f) => !f.$include), [parsed]);

  const hiddenFields = useMemo(() => inlineFields.filter((f) => f.IsHidden), [inlineFields]);

  const focusedCol = focusedColumnKey
    ? schedule.columns.find((c) => c.key === focusedColumnKey)
    : null;

  return (
    <div className={layout === "split" ? "sn-grid-spec" : "flex min-h-0 flex-1 flex-col gap-3"}>
      {/* Left: Composable Fragment Stack + Filters + Diff */}
      <div className="flex min-h-0 flex-col gap-3 overflow-auto pr-1">
        <div className="flex flex-wrap items-center justify-between gap-1.5 border-b border-line pb-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <Chip
              tone={
                schedule.specStatus === "aligned"
                  ? "done"
                  : schedule.specStatus === "drifted"
                    ? "caution"
                    : "alarm"
              }
            >
              {schedule.specStatus}
            </Chip>
            <Chip>{schedule.viewTemplate}</Chip>
            <Chip>{schedule.isItemized ? "Itemized" : "Grouped"}</Chip>
          </div>
          <div className="flex items-center gap-1">
            <Button
              kind="framed"
              label="Capture Revit"
              onPress={() => store.captureFromRevit(schedule.id)}
            />
            <Button
              kind="commit"
              label={schedule.inRevit ? "Reconcile" : "Create in Revit"}
              refusal={problems.length > 0 ? `Fix ${problems.length} schema problem(s)` : null}
              onPress={() => store.reconcileScheduleSpec(schedule.id)}
            />
          </div>
        </div>

        {focusedCol && (
          <div data-ground="artifact" className="rounded-(--radius) p-2">
            <div className="caps text-[10px] text-ink-2">Active Grid Column Owner</div>
            <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
              <span className="font-strong">{focusedCol.label}</span>
              <span className="font-mono text-ink-2">{focusedCol.paramName}</span>
              {focusedCol.fragmentSource ? (
                <Chip tone="done">$include · {focusedCol.fragmentSource}</Chip>
              ) : (
                <Chip>Inline field</Chip>
              )}
            </div>
          </div>
        )}

        {includeIds.length > 0 && (
          <Section
            label="$include fragments (drag to reorder)"
            aside={<span className="font-mono text-ink-2">{includeIds.length}</span>}
          >
            <Sortable
              label="Composed field fragments"
              value={includeIds}
              onValueChange={(next) => store.reorderSpecFragments(schedule.id, next)}
            >
              {(id, index) => {
                const frag = FRAGMENT_BY_ID.get(id);
                const isOwner = focusedCol?.fragmentSource === id;
                const open = expandedFrag === id;
                return (
                  <div className="flex min-w-0 flex-1 flex-col gap-1">
                    <div className="flex items-center justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => setExpandedFrag(open ? null : id)}
                        className="flex min-w-0 items-center gap-1.5 text-left"
                      >
                        <span className="font-mono text-ink-mute">{index + 1}</span>
                        <span className="truncate font-strong">{frag?.label ?? id}</span>
                        {isOwner && <Chip tone="pea">owns col</Chip>}
                      </button>
                      <span className="shrink-0 font-mono text-ink-2">
                        {frag ? `${frag.fields.length} cols` : "ref"}
                      </span>
                    </div>
                    {open && frag && (
                      <div className="grid gap-0.5 border-t border-line pt-1 font-mono text-[11px] text-ink-2">
                        {frag.fields.map((f, i) => (
                          <div key={i} className="flex justify-between gap-2">
                            <span className="truncate">
                              {f.ColumnHeaderOverride ?? f.ParameterName}
                            </span>
                            <span className="truncate text-ink-mute">{f.ParameterName}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              }}
            </Sortable>
          </Section>
        )}

        <Section
          label="Inline & Hidden Fields"
          aside={
            <span className="font-mono text-ink-2">
              {inlineFields.length} ({hiddenFields.length} hidden)
            </span>
          }
        >
          <div className="grid gap-1">
            {inlineFields.slice(0, 12).map((f, idx) => (
              <div
                key={`${f.ParameterName ?? idx}`}
                className="flex items-center justify-between gap-2 rounded-(--radius) border border-line px-2 py-0.5"
              >
                <span className="truncate">
                  {f.ColumnHeaderOverride ?? f.ParameterName}
                  {f.CombinedParameters ? (
                    <span className="ml-1 font-mono text-ink-2">
                      (
                      {f.CombinedParameters.map((c) =>
                        c.ParameterName.replace(/^PE_M_Grd_/, ""),
                      ).join(" × ")}
                      )
                    </span>
                  ) : null}
                </span>
                <span className="flex shrink-0 items-center gap-1">
                  {f.IsHidden && <Chip dashed>hidden</Chip>}
                  {f.CombinedParameters && <Chip>combined</Chip>}
                </span>
              </div>
            ))}
          </div>
        </Section>

        {(parsed?.Filters?.length ?? 0) > 0 && (
          <Section label="Revit Schedule Filters">
            <div className="grid gap-1">
              {parsed!.Filters!.map((flt, i) => (
                <div
                  key={i}
                  className="flex items-center justify-between gap-2 rounded-(--radius) border border-line px-2 py-0.5 font-mono"
                >
                  <span className="truncate">{flt.FieldName}</span>
                  <span className="text-ink-2">
                    {flt.FilterType} &quot;{flt.Value}&quot;
                  </span>
                </div>
              ))}
            </div>
          </Section>
        )}

        {schedule.specDiffs.length > 0 && (
          <Section label="Preflight Diff vs. Open Revit Project">
            <div className="grid gap-1.5">
              {schedule.specDiffs.map((diff, i) => (
                <div
                  key={i}
                  data-ground="artifact"
                  data-damage={diff.severity === "alarm" ? "missing" : undefined}
                  className="rounded-(--radius) p-2"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono font-strong">{diff.field}</span>
                    <Chip tone={diff.severity === "alarm" ? "alarm" : "caution"}>{diff.kind}</Chip>
                  </div>
                  <div className="text-ink-2">{diff.detail}</div>
                </div>
              ))}
            </div>
          </Section>
        )}
      </div>

      {/* Right: Real CodeMirror 6 JsonEditor with C#-style JSON Schema lint & x-options */}
      <div className="flex min-h-60 min-w-0 flex-col rounded-(--radius) border border-line">
        <div
          data-ground="artifact"
          className="flex items-center justify-between gap-2 border-b border-line px-2 py-1"
        >
          <span className="font-mono text-ink-2">{schedule.code}.json · schema-validated</span>
          <span className="flex items-center gap-1.5">
            {problems.length === 0 ? (
              <Chip tone="done">schema valid</Chip>
            ) : (
              <Chip tone="alarm">{problems.length} problem(s)</Chip>
            )}
          </span>
        </div>
        <div className="min-h-0 flex-1 overflow-auto">
          <JsonEditor
            aria-label={`${schedule.name} portable JSON spec`}
            value={jsonText}
            onChange={(text) => store.setSpecJson(schedule.id, text)}
            schema={SCHEDULE_SPEC_SCHEMA}
            options={scheduleSpecOptions}
            onProblems={setProblems}
          />
        </div>
        {problems.length > 0 && (
          <div
            data-tone="alarm"
            data-wash
            className="border-t border-line px-2 py-1 font-mono text-[11px]"
          >
            {problems[0]!.path || "/"}: {problems[0]!.message}
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * Right Execution Timetables & Bottom Inspector:
 * 1. Family Patch Timetable: Families × 6 Steps (`Share | Map | Set | Wire | Clean | Sort`)
 *    with per-step refusals, `≠ disk` marks, Convergence Receipts, and live `families.plan`.
 * 2. Schedule Batch / Spec Timetable: Schedules × 6 Steps (`Template | Fields | Headers | Filters | Sort | Place`)
 *    plus Fragment Coverage dot matrix (`HDR · PERF · ELEC · EFF · PHYS`), live Chadds R25 diff,
 *    and `schedule.capture` for live-only schedules.
 * 3. Fragment Dual-Impact View: consuming Schedules AND consuming Family Patches side by side.
 */
import { useMemo, useState } from "react";
import { Scroll, Table, useCollection, type Column } from "@pe/ui/list";
import { Pane, Section, Split } from "@pe/ui/pane";
import { Button, Chip, Empty, OutcomeLine } from "@pe/ui/write";
import {
  CAPABILITY_FRAGMENTS,
  FAMILY_STEPS,
  FIXTURE_FLEET,
  FIXTURE_FLEET_BY_NAME,
  SCHEDULE_STEPS,
  fixtureReceiptOf,
  lowerToNativeFamilyPatch,
  parsePatchDoc,
  patchesUsingFragment,
  planFamily,
  schedulesUsingFragment,
  shortHash,
  type FamilyPlan,
  type FamilyReceipt,
  type FamilyStepId,
  type FleetFamily,
  type LibraryItem,
  type ObservedSchedule,
  type SchedulePlan,
  type ScheduleStepId,
  type StandardsTexts,
} from "./data.ts";
import { liveEntryToFamilyPlan, type LiveRevitState } from "./live-revit.ts";

const RECEIPT_TONE: Readonly<Record<FamilyReceipt["outcome"], "done" | "caution" | "alarm">> = {
  converged: "done",
  residue: "caution",
  refused: "caution",
  drifted: "alarm",
};

const VERDICT_TONE: Readonly<
  Record<SchedulePlan["verdict"], "done" | "caution" | "alarm" | undefined>
> = {
  matches: "done",
  update: undefined,
  create: undefined,
  blocked: "caution",
  invalid: "alarm",
};

/* ------------------------------------------------------------------ 1. Family Patch Timetable */

export interface FamilyTimetableProps {
  readonly item: LibraryItem;
  readonly patchText: string;
  readonly isLive: boolean;
  readonly live: LiveRevitState;
  readonly adoptParam: string | null;
  readonly pickedFamily: string | null;
  readonly onPickFamily: (name: string | null) => void;
  readonly onOpenFamilyRoute: (familyName: string) => void;
}

export function FamilyPatchTimetable({
  item,
  patchText,
  isLive,
  live,
  adoptParam,
  pickedFamily,
  onPickFamily,
  onOpenFamilyRoute,
}: FamilyTimetableProps) {
  const [step, setStep] = useState<FamilyStepId | null>(adoptParam ? "share" : null);
  const [categoryFilter, setCategoryFilter] = useState<string>("Mechanical Equipment");
  const [selectedLiveNames, setSelectedLiveNames] = useState<ReadonlySet<string>>(() => new Set());
  const [receipts, setReceipts] = useState<{
    basis: string;
    by: ReadonlyMap<string, FamilyReceipt>;
  } | null>(null);

  const patch = useMemo(() => parsePatchDoc(patchText), [patchText]);
  const basis = useMemo(() => shortHash(patchText + (adoptParam ?? "")), [patchText, adoptParam]);
  const ran = !isLive && receipts?.basis === basis ? receipts.by : null;

  const liveCategories = useMemo(() => {
    const cats = new Set<string>();
    for (const f of live.loadedFamilies) cats.add(f.category);
    return ["All Categories", ...[...cats].sort()];
  }, [live.loadedFamilies]);

  const effectiveLiveCategory = liveCategories.includes(categoryFilter)
    ? categoryFilter
    : "All Categories";

  const targetFamilies: readonly FleetFamily[] = useMemo(() => {
    if (isLive) {
      return live.loadedFamilies.filter(
        (f) => effectiveLiveCategory === "All Categories" || f.category === effectiveLiveCategory,
      );
    }
    if (!patch) return [];
    if (patch.select.families.length === 0) return FIXTURE_FLEET;
    return patch.select.families
      .map((n) => FIXTURE_FLEET_BY_NAME.get(n))
      .filter((x): x is FleetFamily => Boolean(x));
  }, [isLive, live.loadedFamilies, effectiveLiveCategory, patch]);

  const plans = useMemo<readonly FamilyPlan[]>(() => {
    if (!patch) return [];
    return targetFamilies.map((fam) => {
      const liveEntry = isLive ? live.planRun.byName.get(fam.name) : undefined;
      if (liveEntry) return liveEntryToFamilyPlan(fam, liveEntry);
      return planFamily(fam, patch, adoptParam);
    });
  }, [targetFamilies, patch, isLive, live.planRun.byName, adoptParam]);

  const defaultBatchNames = useMemo(() => {
    if (selectedLiveNames.size > 0) return [...selectedLiveNames];
    if (pickedFamily && targetFamilies.some((f) => f.name === pickedFamily)) {
      return [pickedFamily];
    }
    return targetFamilies.slice(0, 5).map((f) => f.name);
  }, [selectedLiveNames, pickedFamily, targetFamilies]);

  const toggleLivePick = (name: string) =>
    setSelectedLiveNames((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });

  const table = useCollection<FamilyPlan>({
    nodes: useMemo(() => plans.map((p) => ({ key: p.family.name, item: p })), [plans]),
    text: (p) =>
      `${p.family.name} ${p.family.category} ${p.refusal ? "refused held" : ""} ${p.family.diskDrift ? "drift" : ""}`,
    fields: [
      { id: "family", label: "Family", of: (p) => p.family.name },
      { id: "changes", label: "Δ", of: (p) => String(p.changes), kind: "number" },
    ],
    selection: "one",
    selected: useMemo(() => new Set(pickedFamily ? [pickedFamily] : []), [pickedFamily]),
    onSelect: (keys) => onPickFamily([...keys][0] ?? null),
    onPick: onPickFamily,
  });

  const columns: Column<FamilyPlan>[] = [
    ...(isLive
      ? [
          {
            field: "sel",
            width: "2.25rem",
            cell: (p: FamilyPlan) => (
              <input
                type="checkbox"
                aria-label={`Select ${p.family.name} for live families.plan`}
                checked={selectedLiveNames.has(p.family.name)}
                onChange={() => toggleLivePick(p.family.name)}
                onClick={(e) => e.stopPropagation()}
              />
            ),
          },
        ]
      : []),
    {
      field: "family",
      width: "minmax(15rem, 2.2fr)",
      cell: (p) => (
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="min-w-0 truncate font-strong">{p.family.name}</span>
          {p.family.diskDrift && (
            <span
              className="shrink-0 font-mono"
              data-tone="alarm"
              data-hint={`Loaded copy differs from .rfa on disk (${p.family.diskDrift.param})`}
            >
              ≠ disk
            </span>
          )}
        </span>
      ),
      damage: (p) => (ran?.get(p.family.name)?.outcome === "drifted" ? "drifted from .rfa" : null),
    },
    {
      field: "types",
      width: "3.25rem",
      align: "end",
      cell: (p) => <span className="font-mono text-ink-2">{p.family.typeCount}</span>,
    },
    ...FAMILY_STEPS.map(
      (s): Column<FamilyPlan> => ({
        field: s.label,
        width: "4.6rem",
        cell: (p) => {
          const x = p.steps[s.id];
          const isUnplannedLive = isLive && !p.livePlanHash;
          return (
            <button
              type="button"
              className="r2s-stop font-mono"
              data-tone={x.refusal ? "caution" : undefined}
              data-quiet={(x.changes === 0 && !x.refusal) || isUnplannedLive ? "" : undefined}
              data-on={pickedFamily === p.family.name && step === s.id ? "" : undefined}
              data-hint={x.refusal ?? x.lines[0] ?? s.says}
              onClick={(e) => {
                e.stopPropagation();
                onPickFamily(p.family.name);
                setStep(s.id);
              }}
            >
              {isUnplannedLive && s.id !== "share" ? "—" : x.cell}
            </button>
          );
        },
      }),
    ),
    {
      field: "changes",
      width: "3.5rem",
      align: "end",
      cell: (p) => <span className="font-mono">{p.changes || "—"}</span>,
    },
    {
      field: isLive ? "planHash" : "receipt",
      width: "minmax(7.5rem, 1fr)",
      cell: (p) => {
        if (isLive) {
          if (p.livePlanHash) {
            return (
              <span
                className="font-mono"
                data-tone={p.refusal ? "caution" : "done"}
                data-hint={`Live planHash: ${p.livePlanHash}`}
              >
                {p.refusal ? "refused" : p.livePlanHash.slice(0, 7)}
              </span>
            );
          }
          return <span className="text-ink-mute">unplanned</span>;
        }
        const r = ran?.get(p.family.name);
        return r ? (
          <span data-tone={RECEIPT_TONE[r.outcome]}>{r.outcome}</span>
        ) : (
          <span className="text-ink-mute">not run</span>
        );
      },
    },
  ];

  const eligible = plans.filter((p) => !p.family.held);
  const totalChanges = eligible.reduce((sum, p) => sum + p.changes, 0);
  const refusedCount = plans.filter((p) => p.refusal && !p.family.held).length;
  const heldCount = plans.length - eligible.length;
  const driftCount = plans.filter((p) => p.family.diskDrift).length;
  const sel = plans.find((p) => p.family.name === pickedFamily) ?? plans[0] ?? null;

  const triggerLivePlan = () => {
    if (!patch) return;
    const specJson = lowerToNativeFamilyPatch(patch, defaultBatchNames, adoptParam);
    void live.runFamiliesPlan(specJson, defaultBatchNames);
  };

  return (
    <Split
      id="r2s-family-split"
      axis="column"
      sized={{ side: "end", px: 230, max: 420 }}
      endSide={{ fold: "Inspector", floor: 140 }}
      start={
        <Pane
          id="r2s-family-timetable"
          title={`${item.title} · ${plans.length} families${adoptParam ? ` · Share ${adoptParam}` : ""}`}
          body="flush"
          scroll="clip"
          actions={
            <>
              <span className="font-mono text-ink-2">basis {basis}</span>
              <Chip dashed={!isLive} tone={isLive ? "done" : undefined}>
                {isLive ? `Live · ${live.activeDoc?.title ?? "Revit"}` : "Fixture plan"}
              </Chip>
              {sel && (
                <Button
                  kind="quiet"
                  nav="forward"
                  label="Open in /proto-r2-family ↗"
                  onPress={() => onOpenFamilyRoute(sel.family.name)}
                />
              )}
            </>
          }
        >
          <div className="flex min-h-row shrink-0 flex-wrap items-center gap-2 border-b border-line px-gutter py-1">
            {isLive ? (
              <>
                <select
                  aria-label="Filter live loaded family category"
                  data-control=""
                  value={effectiveLiveCategory}
                  onChange={(e) => setCategoryFilter(e.target.value)}
                >
                  {liveCategories.map((cat) => (
                    <option key={cat} value={cat}>
                      {cat}
                    </option>
                  ))}
                </select>
                <Button
                  kind="commit"
                  label={
                    live.planRun.status === "running"
                      ? "Planning in Revit…"
                      : `Run real dry-run plan (${defaultBatchNames.length})`
                  }
                  busy={live.planRun.status === "running"}
                  refusal={
                    !patch
                      ? "Fix patch JSON first"
                      : defaultBatchNames.length === 0
                        ? "No loaded families in filter"
                        : null
                  }
                  onPress={triggerLivePlan}
                />
                {live.planRun.status === "ready" && (
                  <span className="font-mono" data-tone="done">
                    families.plan · {live.planRun.byName.size} planned @ {live.planRun.ranAt}
                  </span>
                )}
                {live.planRun.error && <OutcomeLine kind="error" text={live.planRun.error} />}
              </>
            ) : (
              <>
                <span>
                  <span className="font-mono font-strong">{totalChanges}</span> changes on{" "}
                  <span className="font-mono">{eligible.length}</span> families
                  {refusedCount > 0 && (
                    <span data-tone="caution"> · {refusedCount} step refusals</span>
                  )}
                  {heldCount > 0 && <span data-tone="caution"> · {heldCount} held</span>}
                  {driftCount > 0 && <span data-tone="alarm"> · {driftCount} ≠ disk</span>}
                </span>
                <Button
                  name="--pe.proto-r2-standards.apply-patch"
                  kind="commit"
                  label="Plan & Apply (Fixture)"
                  refusal={eligible.length > 0 && patch ? null : "No eligible families to patch"}
                  plan={() => ({
                    sentence: `Apply ${item.title} to ${eligible.length} loaded families (${totalChanges} changes) as ${patch?.run.transaction === "single" ? "one undo step" : "one undo step per family"}.`,
                    rows: [
                      `${refusedCount} families keep refused Set/Wire steps as residue while Share/Map/Clean/Sort proceed`,
                      `${heldCount} held families skipped`,
                      `${driftCount} families marked ≠ disk will be caught by basis hash`,
                    ],
                    apply: async () => {
                      await new Promise((r) => setTimeout(r, 450));
                      const by = new Map(plans.map((p) => [p.family.name, fixtureReceiptOf(p)]));
                      setReceipts({ basis, by });
                      const converged = [...by.values()].filter(
                        (r) => r.outcome === "converged",
                      ).length;
                      return {
                        kind: converged === by.size ? "ok" : "advisory",
                        text: `${converged} of ${by.size} converged · receipts recorded`,
                      };
                    },
                  })}
                />
                {ran && (
                  <span className="flex flex-wrap gap-2 font-mono">
                    {(["converged", "residue", "refused", "drifted"] as const).map((k) => {
                      const n = [...ran.values()].filter((r) => r.outcome === k).length;
                      return n > 0 ? (
                        <span key={k} data-tone={RECEIPT_TONE[k]}>
                          {n} {k}
                        </span>
                      ) : null;
                    })}
                  </span>
                )}
              </>
            )}
          </div>

          <Scroll className="min-h-0 flex-1">
            <Table
              of={table}
              label="Family patch railway timetable"
              columns={columns}
              search={{
                label: "Filter families",
                placeholder: "family name, refused, held, drift…",
              }}
              empty={
                <Empty
                  story="scope"
                  exit={
                    isLive
                      ? "Pick another category or refresh live Revit."
                      : "Add family names to select.families in the patch."
                  }
                >
                  {isLive && live.loading
                    ? "Reading loaded families from Revit…"
                    : "No families match this patch."}
                </Empty>
              }
            />
          </Scroll>
        </Pane>
      }
      end={
        <Pane
          id="r2s-family-inspector"
          title={sel ? `${sel.family.name}${step ? ` › ${step}` : ""}` : "Step Inspector"}
          actions={
            sel && (
              <>
                <span className="font-mono text-ink-2">
                  {sel.livePlanHash
                    ? `planHash ${sel.livePlanHash.slice(0, 12)}`
                    : `basis ${sel.basis}`}
                </span>
                {step && (
                  <Button
                    kind="quiet"
                    nav="back"
                    label="all 6 steps"
                    onPress={() => setStep(null)}
                  />
                )}
                <Button
                  kind="quiet"
                  nav="forward"
                  label="/proto-r2-family ↗"
                  onPress={() => onOpenFamilyRoute(sel.family.name)}
                />
              </>
            )
          }
        >
          {sel ? (
            <FamilyStepInspector
              plan={sel}
              step={step}
              receipt={ran?.get(sel.family.name)}
              liveEntry={isLive ? live.planRun.byName.get(sel.family.name) : undefined}
              diagnostics={isLive ? live.planRun.diagnostics : []}
            />
          ) : (
            <Empty story="scope" exit="Click any family row or step cell above.">
              No family selected.
            </Empty>
          )}
        </Pane>
      }
    />
  );
}

function FamilyStepInspector({
  plan,
  step,
  receipt,
  liveEntry,
  diagnostics,
}: {
  plan: FamilyPlan;
  step: FamilyStepId | null;
  receipt?: FamilyReceipt;
  liveEntry?: LiveRevitState["planRun"]["byName"] extends ReadonlyMap<string, infer V> ? V : never;
  diagnostics: LiveRevitState["planRun"]["diagnostics"];
}) {
  const steps = FAMILY_STEPS.filter((s) => !step || s.id === step);
  return (
    <div className="grid gap-2">
      {receipt && (
        <div className="border-b border-line pb-1.5" data-tone={RECEIPT_TONE[receipt.outcome]}>
          <span className="caps font-strong">{receipt.outcome}</span> · {receipt.text}
          {receipt.residue.map((r) => (
            <div key={r} className="font-mono">
              residue: {r}
            </div>
          ))}
        </div>
      )}
      {plan.family.diskDrift && !receipt && (
        <p data-tone="alarm">
          Loaded copy differs from .rfa on disk ({plan.family.diskDrift.param} on{" "}
          {plan.family.diskDrift.type}: disk = {plan.family.diskDrift.disk}). Plan stands on loaded
          copy.
        </p>
      )}
      {liveEntry && (
        <div className="grid gap-1 border-b border-line pb-1.5 font-mono">
          <div>
            <span className="text-ink-2">live families.plan · </span>
            <span>familyId={liveEntry.familyId ?? "null"} · </span>
            <span>planHash={liveEntry.planHash || "none"} · </span>
            <span>
              {liveEntry.changes.length} changes · {liveEntry.refusals.length} refusals
            </span>
          </div>
          {liveEntry.refusals.map((r, i) => (
            <div key={i} data-tone="caution">
              refusal [{r.code}] {r.path}: {r.message}
              {r.suggestion ? ` — ${r.suggestion}` : ""}
            </div>
          ))}
          {liveEntry.warnings.map((w, i) => (
            <div key={i} data-tone="caution">
              [{w.severity}] {w.code}: {w.message}
            </div>
          ))}
        </div>
      )}
      {diagnostics.length > 0 && (
        <div className="grid gap-0.5 border-b border-line pb-1 font-mono" data-tone="caution">
          {diagnostics.map((d, i) => (
            <div key={i}>
              diagnostic [{d.code}] {d.path}: {d.message}
            </div>
          ))}
        </div>
      )}
      {steps.map((s) => {
        const x = plan.steps[s.id];
        return (
          <div key={s.id} className="r2s-plan-step grid gap-x-2 border-b border-line py-1">
            <span className="caps font-strong">{s.label}</span>
            <span className="text-ink-2">{s.says}</span>
            <div className="col-start-2">
              {x.refusal ? (
                <span data-tone="caution">refused: {x.refusal}</span>
              ) : x.lines.length > 0 ? (
                x.lines.map((line) => (
                  <div key={line} className="font-mono">
                    {line}
                  </div>
                ))
              ) : (
                <span className="text-ink-mute">nothing to do</span>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

/* ------------------------------------------------------------------ 2. Schedule Batch / Spec Timetable */

export interface ScheduleTimetableProps {
  readonly item: LibraryItem;
  readonly plans: readonly SchedulePlan[];
  readonly liveOnlySchedules: readonly ObservedSchedule[];
  readonly isLive: boolean;
  readonly live: LiveRevitState;
  readonly pickedSchedule: string | null;
  readonly onPickSchedule: (id: string | null) => void;
  readonly onSelectItem: (id: string) => void;
  readonly onStageAdoptParam: (paramName: string) => void;
  readonly onOpenSheetRoute: (scheduleName: string) => void;
  readonly onCapturedSpec: (name: string, specJson: string) => void;
}

export function ScheduleBatchTimetable({
  item,
  plans,
  liveOnlySchedules,
  isLive,
  live,
  pickedSchedule,
  onPickSchedule,
  onSelectItem,
  onStageAdoptParam,
  onOpenSheetRoute,
  onCapturedSpec,
}: ScheduleTimetableProps) {
  const [fragFilter, setFragFilter] = useState<string | null>(null);
  const [step, setStep] = useState<ScheduleStepId | null>(null);
  const [appliedCount, setAppliedCount] = useState<number | null>(null);
  const [captureStatus, setCaptureStatus] = useState<string | null>(null);

  const visiblePlans = useMemo(
    () => (fragFilter ? plans.filter((p) => p.includes.includes(fragFilter)) : plans),
    [plans, fragFilter],
  );

  const effectivePickedId =
    visiblePlans.find((p) => p.id === pickedSchedule)?.id ??
    (item.kind === "schedule" ? item.id : (visiblePlans[0]?.id ?? null));
  const sel = visiblePlans.find((p) => p.id === effectivePickedId) ?? null;

  const table = useCollection<SchedulePlan>({
    nodes: useMemo(() => visiblePlans.map((p) => ({ key: p.id, item: p })), [visiblePlans]),
    text: (p) =>
      `${p.name} ${p.id} ${p.verdict} ${p.includes.join(" ")} ${p.missingParams.join(" ")}`,
    fields: [
      { id: "schedule", label: "Schedule", of: (p) => p.name },
      { id: "verdict", label: "Verdict", of: (p) => p.verdict },
    ],
    selection: "one",
    selected: useMemo(
      () => new Set(effectivePickedId ? [effectivePickedId] : []),
      [effectivePickedId],
    ),
    onSelect: (keys) => onPickSchedule([...keys][0] ?? null),
    onPick: (key) => {
      onPickSchedule(key);
      if (item.kind === "batch") onSelectItem(key);
    },
  });

  const columns: Column<SchedulePlan>[] = [
    {
      field: "schedule",
      width: "minmax(14rem, 2.2fr)",
      cell: (p) => (
        <span className="flex min-w-0 items-center gap-1.5">
          <span
            className={p.observed ? "min-w-0 truncate font-strong" : "min-w-0 truncate text-ink-2"}
          >
            {p.name}
          </span>
          {!p.observed && <span className="shrink-0 font-mono text-ink-mute">missing</span>}
        </span>
      ),
    },
    {
      field: "frags",
      width: "5.75rem",
      cell: (p) => (
        <span className="inline-flex items-center gap-1.5" aria-label="Included fragments">
          {CAPABILITY_FRAGMENTS.map((frag) => {
            const on = p.includes.includes(frag.id);
            return (
              <span
                key={frag.id}
                className="r2s-dot"
                data-on={on ? "" : undefined}
                data-hint={`${frag.label}: ${on ? "$included" : "not included"}`}
              />
            );
          })}
        </span>
      ),
    },
    ...SCHEDULE_STEPS.map(
      (s): Column<SchedulePlan> => ({
        field: s.label,
        width: "4.6rem",
        cell: (p) => {
          const x = p.steps[s.id];
          return (
            <button
              type="button"
              className="r2s-stop font-mono"
              data-tone={x.refusal ? "caution" : x.cell === "ok" ? "done" : undefined}
              data-quiet={
                x.cell === "·" || x.cell === "ok" || x.cell === "unplaced" ? "" : undefined
              }
              data-on={effectivePickedId === p.id && step === s.id ? "" : undefined}
              data-hint={x.refusal ?? x.lines[0] ?? s.says}
              onClick={(e) => {
                e.stopPropagation();
                onPickSchedule(p.id);
                setStep(s.id);
              }}
            >
              {x.cell}
            </button>
          );
        },
      }),
    ),
    {
      field: "verdict",
      width: "minmax(6.5rem, 1fr)",
      cell: (p) => (
        <span className="font-mono" data-tone={VERDICT_TONE[p.verdict]}>
          {p.verdict === "update"
            ? `update ${p.changeCount}`
            : p.verdict === "blocked"
              ? `blocked (${p.missingParams.length})`
              : p.verdict}
        </span>
      ),
    },
  ];

  const tally = {
    matches: plans.filter((p) => p.verdict === "matches").length,
    update: plans.filter((p) => p.verdict === "update").length,
    create: plans.filter((p) => p.verdict === "create").length,
    blocked: plans.filter((p) => p.verdict === "blocked").length,
  };
  const actionable = plans.filter((p) => p.verdict === "create" || p.verdict === "update");

  const runLiveCapture = async (scheduleId: number) => {
    setCaptureStatus("Capturing via schedule.capture…");
    const res = await live.captureSchedule(scheduleId);
    if ("error" in res) {
      setCaptureStatus(`Capture failed: ${res.error}`);
    } else {
      setCaptureStatus(`Captured “${res.scheduleName}”`);
      onCapturedSpec(res.scheduleName, res.specJson);
    }
  };

  return (
    <Split
      id="r2s-schedule-split"
      axis="column"
      sized={{ side: "end", px: 235, max: 420 }}
      endSide={{ fold: "Schedule diff", floor: 140 }}
      start={
        <Pane
          id="r2s-schedule-timetable"
          title={
            item.kind === "batch"
              ? `Batch Timetable · ${plans.length} firm schedules`
              : `Spec Timetable · ${plans[0]?.name ?? item.title}`
          }
          body="flush"
          scroll="clip"
          actions={
            <>
              <Chip dashed={!isLive} tone={isLive ? "done" : undefined}>
                {isLive
                  ? `Live · ${live.schedules.length} in ${live.activeDoc?.title ?? "Revit"}`
                  : "Fixture project"}
              </Chip>
              {sel && (
                <Button
                  kind="quiet"
                  nav="forward"
                  label="Open in /proto-r2-sheet ↗"
                  onPress={() => onOpenSheetRoute(sel.name)}
                />
              )}
            </>
          }
        >
          {/* Fragment Coverage Filter Bar + Batch Tally */}
          <div className="flex min-h-row shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line px-gutter py-1">
            <div className="flex flex-wrap items-center gap-2 font-mono">
              <span data-tone="done">{tally.matches} matches</span>
              <span>{tally.update} update</span>
              <span>{tally.create} create</span>
              {tally.blocked > 0 && <span data-tone="caution">{tally.blocked} blocked</span>}
              {isLive && liveOnlySchedules.length > 0 && (
                <span className="text-ink-2">· +{liveOnlySchedules.length} live-only in Revit</span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-1">
              <span className="caps mr-1 text-ink-2">Fragments</span>
              {CAPABILITY_FRAGMENTS.map((frag) => {
                const active = fragFilter === frag.id;
                return (
                  <Button
                    key={frag.id}
                    kind="quiet"
                    pressed={active}
                    label={frag.shortCode}
                    hint={`Filter schedules using $include:${frag.label}`}
                    onPress={() => setFragFilter(active ? null : frag.id)}
                  />
                );
              })}
              <Button
                name="--pe.proto-r2-standards.apply-schedules"
                kind="commit"
                label={isLive ? "Dry-run Reconcile" : `Plan & Apply (${actionable.length})`}
                refusal={actionable.length > 0 ? null : "All schedules match or are blocked"}
                plan={() => ({
                  sentence: isLive
                    ? `Preview schedule reconcile for ${actionable.length} schedules against ${live.activeDoc?.title ?? "Revit"} (read-only prototype lane; cell values untouched).`
                    : `Reconcile ${actionable.length} schedule specs in fixture project (${tally.create} create, ${tally.update} update). Cell values are never touched.`,
                  rows: actionable
                    .slice(0, 8)
                    .map((p) => `${p.name} — ${p.verdict} (${p.changeCount}Δ)`),
                  apply: () => {
                    setAppliedCount(actionable.length);
                    return {
                      kind: isLive ? "advisory" : "ok",
                      text: isLive
                        ? `Dry-run sealed for ${actionable.length} schedules (live project untouched)`
                        : `Reconciled ${actionable.length} schedule specs in fixture`,
                    };
                  },
                })}
              />
              {appliedCount !== null && (
                <span className="font-mono" data-tone="done">
                  {appliedCount} reconciled
                </span>
              )}
            </div>
          </div>

          <Scroll className="min-h-0 flex-1">
            <Table
              of={table}
              label="Schedule standards timetable"
              columns={columns}
              search={{
                label: "Filter schedules",
                placeholder: "schedule name, create, update, blocked…",
              }}
              empty={
                <Empty story="filter" exit="Clear fragment filter or search.">
                  No schedules match this filter.
                </Empty>
              }
            />
            {isLive && liveOnlySchedules.length > 0 && item.kind === "batch" && (
              <div className="border-t border-line p-gutter">
                <Section
                  label={`In ${live.activeDoc?.title ?? "Revit"}, not yet in firm library (${liveOnlySchedules.length})`}
                >
                  <ul className="grid gap-1">
                    {liveOnlySchedules.slice(0, 12).map((s) => (
                      <li
                        key={s.scheduleId ?? s.name}
                        className="flex min-w-0 items-center justify-between gap-2 border-b border-line py-0.5"
                      >
                        <span className="min-w-0 flex-1 truncate">
                          <span className="font-strong">{s.name}</span>
                          <span className="ml-1.5 font-mono text-ink-2">
                            {s.categoryName ?? "—"} · {s.visibleRowCount} rows
                            {s.sheetNumbers.length > 0 ? ` · ${s.sheetNumbers.join(", ")}` : ""}
                          </span>
                        </span>
                        {s.scheduleId != null && (
                          <Button
                            kind="quiet"
                            label="Capture spec"
                            onPress={() => void runLiveCapture(s.scheduleId!)}
                          />
                        )}
                      </li>
                    ))}
                  </ul>
                </Section>
              </div>
            )}
          </Scroll>
        </Pane>
      }
      end={
        <Pane
          id="r2s-schedule-inspector"
          title={sel ? `${sel.name}${step ? ` › ${step}` : ""}` : "Schedule Diff"}
          actions={
            sel && (
              <>
                {step && (
                  <Button
                    kind="quiet"
                    nav="back"
                    label="all 6 steps"
                    onPress={() => setStep(null)}
                  />
                )}
                {isLive && sel.observed?.scheduleId != null && (
                  <Button
                    kind="quiet"
                    label="Capture live spec"
                    onPress={() => void runLiveCapture(sel.observed!.scheduleId!)}
                  />
                )}
                <Button
                  kind="quiet"
                  nav="forward"
                  label="/proto-r2-sheet ↗"
                  onPress={() => onOpenSheetRoute(sel.name)}
                />
              </>
            )
          }
        >
          {captureStatus && <OutcomeLine kind="advisory" text={captureStatus} />}
          {sel ? (
            <div className="grid gap-2">
              {sel.missingParams.length > 0 && (
                <div
                  className="flex flex-wrap items-center justify-between gap-2 border-b border-line pb-1.5"
                  data-tone="caution"
                >
                  <span>
                    Blocked by missing shared parameter(s):{" "}
                    <span className="font-mono font-strong">{sel.missingParams.join(", ")}</span>
                  </span>
                  <Button
                    kind="framed"
                    label={`Stage Share patch for ${sel.missingParams[0]} →`}
                    onPress={() => onStageAdoptParam(sel.missingParams[0]!)}
                  />
                </div>
              )}
              {SCHEDULE_STEPS.filter((s) => !step || s.id === step).map((s) => {
                const x = sel.steps[s.id];
                return (
                  <div key={s.id} className="r2s-plan-step grid gap-x-2 border-b border-line py-1">
                    <span className="caps font-strong">{s.label}</span>
                    <span className="text-ink-2">{s.says}</span>
                    <div className="col-start-2">
                      {x.refusal ? (
                        <span data-tone="caution">blocked: {x.refusal}</span>
                      ) : x.lines.length > 0 ? (
                        x.lines.map((line) => (
                          <div key={line} className="font-mono">
                            {line}
                          </div>
                        ))
                      ) : (
                        <span className="text-ink-mute">matches spec</span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <Empty story="scope" exit="Pick a schedule row or step cell above.">
              No schedule selected.
            </Empty>
          )}
        </Pane>
      }
    />
  );
}

/* ------------------------------------------------------------------ 3. Capability Fragment Dual Impact */

export interface FragmentImpactProps {
  readonly item: LibraryItem;
  readonly texts: StandardsTexts;
  readonly library: readonly LibraryItem[];
  readonly schedulePlans: ReadonlyMap<string, SchedulePlan>;
  readonly onSelectItem: (id: string) => void;
}

export function FragmentImpactTimetable({
  item,
  texts,
  library,
  schedulePlans,
  onSelectItem,
}: FragmentImpactProps) {
  const fragId = item.id.replace(/^_fields\//, "");
  const schedIds = useMemo(
    () => schedulesUsingFragment(texts, library, fragId),
    [texts, library, fragId],
  );
  const patchIds = useMemo(
    () => patchesUsingFragment(texts, library, fragId),
    [texts, library, fragId],
  );

  return (
    <Pane
      id="r2s-fragment-impact"
      title={`Capability Contract · ${item.title}`}
      scroll="auto"
      actions={
        <>
          <Chip>{schedIds.length} schedules</Chip>
          <Chip>{patchIds.length} family patches</Chip>
        </>
      }
    >
      <div className="grid content-start gap-4">
        <Section label={`Schedule Specs including $include:${fragId} (${schedIds.length})`}>
          {schedIds.length === 0 ? (
            <p className="text-ink-2">No schedule spec currently includes this fragment.</p>
          ) : (
            <ul className="grid gap-1">
              {schedIds.map((sid) => {
                const plan = schedulePlans.get(sid);
                return (
                  <li
                    key={sid}
                    className="flex min-w-0 items-center justify-between gap-2 border-b border-line py-1"
                  >
                    <span className="min-w-0 flex-1 truncate">
                      <span className="font-strong">{plan?.name ?? sid}</span>
                      <span className="ml-1.5 font-mono text-ink-2">{sid}.json</span>
                    </span>
                    {plan && (
                      <span className="shrink-0 font-mono" data-tone={VERDICT_TONE[plan.verdict]}>
                        {plan.verdict === "update" ? `update ${plan.changeCount}` : plan.verdict}
                      </span>
                    )}
                    <Button
                      kind="quiet"
                      nav="forward"
                      label="open"
                      onPress={() => onSelectItem(sid)}
                    />
                  </li>
                );
              })}
            </ul>
          )}
        </Section>

        <Section label={`Family Migrator Patches producing these parameters (${patchIds.length})`}>
          {patchIds.length === 0 ? (
            <p className="text-ink-2">
              No family patch currently targets this fragment&apos;s parameters.
            </p>
          ) : (
            <ul className="grid gap-1">
              {patchIds.map((pid) => {
                const entry = library.find((x) => x.id === pid);
                return (
                  <li
                    key={pid}
                    className="flex min-w-0 items-center justify-between gap-2 border-b border-line py-1"
                  >
                    <span className="min-w-0 flex-1 truncate">
                      <span className="font-strong">{entry?.title ?? pid}</span>
                      {entry?.subtitle && (
                        <span className="ml-1.5 text-ink-2">{entry.subtitle}</span>
                      )}
                    </span>
                    <Button
                      kind="quiet"
                      nav="forward"
                      label="open patch"
                      onPress={() => onSelectItem(pid)}
                    />
                  </li>
                );
              })}
            </ul>
          )}
        </Section>
      </div>
    </Pane>
  );
}

/**
 * D · Timetable. The project's loaded families as a railway timetable: one row per family, one
 * column per patch station (share → map → set → wire → clean → sort), each cell the dry-run of
 * that step on that family. The patch is the JSON on the left; edit it and the timetable re-plans.
 * A second face of the same rows is the surgical value matrix across families and types.
 *
 * On trial: is the fleet its own route (sibling of the bench, B) with the patch as its subject?
 * Real: family names, filters, formulas and connector wiring from the firm's HP and Fan patches.
 * Stand-ins: each family's captured state and its plan numbers (seeded), the mapping-data include,
 * and the host's apply.
 */
import { useMemo, useRef, useState } from "react";
import { Code, JsonEditor, type Problem } from "@pe/ui/editor";
import {
  Grid,
  gridRefusalOf,
  type GridCellData,
  type GridCellEdit,
  type GridColumn,
  type GridRefusal,
} from "@pe/ui/grid";
import { Scroll, Table, useCollection, type Column } from "@pe/ui/list";
import { Pane, Section, Split, Surface } from "@pe/ui/pane";
import { Button, Chip, Empty, OutcomeLine, Switcher } from "@pe/ui/write";
import {
  FLEET,
  LEGACY_TEXT,
  MAPPING_STAND_IN,
  STEPS,
  SURGICAL_PARAMS,
  fleetByName,
  patchText,
  planFamily,
  receiptOf,
  type FamilyPlan,
  type FleetFamily,
  type Patch,
  type PatchId,
  type Receipt,
  type StepId,
} from "./fleet";
import { useQuery } from "./nav";
import { fleetKey, hostBeat, revOf, useFoundry } from "./store";

const PATCH_SCHEMA = JSON.stringify({
  type: "object",
  required: ["select", "patch", "run"],
  additionalProperties: false,
  properties: {
    select: {
      type: "object",
      required: ["families"],
      additionalProperties: false,
      properties: { families: { type: "array", items: { type: "string" } } },
    },
    patch: {
      type: "object",
      additionalProperties: false,
      required: ["sharedParameters", "map", "set", "connectors", "clean", "sort"],
      properties: {
        sharedParameters: {
          type: "object",
          additionalProperties: false,
          properties: {
            include: { type: "array", items: { type: "string" } },
            includePrefixes: { type: "array", items: { type: "string", pattern: "^PE_" } },
            exclude: { type: "array", items: { type: "string" } },
          },
        },
        map: { type: "array", items: { type: "string", pattern: "^\\$include:" } },
        set: {
          type: "array",
          items: {
            type: "object",
            required: ["parameter"],
            additionalProperties: false,
            oneOf: [{ required: ["formula"] }, { required: ["value"] }],
            properties: {
              parameter: { type: "string", pattern: "^PE_" },
              formula: { type: "string" },
              value: { type: "string" },
            },
          },
        },
        connectors: {
          type: "array",
          items: {
            type: "object",
            required: ["domain", "system", "wire"],
            additionalProperties: false,
            properties: {
              domain: { enum: ["Electrical"] },
              system: { enum: ["PowerBalanced", "PowerUnBalanced"] },
              wire: { type: "object", additionalProperties: { type: "string", pattern: "^PE_" } },
            },
          },
        },
        clean: { type: "boolean" },
        sort: { type: "boolean" },
      },
    },
    run: {
      type: "object",
      additionalProperties: false,
      properties: { transaction: { enum: ["perFamily", "single"] } },
    },
  },
});

const parsePatch = (text: string): Patch | null => {
  try {
    const p = JSON.parse(text) as Patch;
    return Array.isArray(p?.select?.families) &&
      p.patch &&
      Array.isArray(p.patch.set) &&
      Array.isArray(p.patch.map) &&
      Array.isArray(p.patch.connectors) &&
      p.patch.sharedParameters
      ? p
      : null;
  } catch {
    return null;
  }
};

const RECEIPT_TONE: Readonly<Record<Receipt["outcome"], "done" | "caution" | "alarm">> = {
  converged: "done",
  residue: "caution",
  refused: "caution",
  drifted: "alarm",
};

export function VariantTimetable() {
  const [patchId, setPatchId] = useQuery("patch", "HP");
  const [face, setFace] = useQuery("face", "run");
  const id = (patchId === "Fan" ? "Fan" : "HP") satisfies PatchId;
  return (
    <Surface>
      <div className="flex min-h-0 flex-1 flex-col gap-gutter p-gutter">
        <nav
          data-ground="page"
          aria-label="Fleet"
          className="flex h-row shrink-0 items-center gap-2 px-gutter"
        >
          <span className="font-strong">Eagle Mountain MEP.rvt</span>
          <span className="text-ink-2">{FLEET.length} loaded families in two patches</span>
          <span className="ml-auto flex items-center gap-2">
            <Switcher
              label="Patch"
              value={id}
              onChange={(v) => setPatchId(v)}
              options={[
                { value: "HP", label: "HP · 42", hint: "heat pumps: Mitsubishi, CellarCool" },
                { value: "Fan", label: "Fan · 12", hint: "exhaust and inline fans" },
              ]}
            />
            <Switcher
              label="Face"
              value={face === "values" ? "values" : "run"}
              onChange={(v) => setFace(v)}
              options={[
                {
                  value: "run",
                  label: "patch run",
                  hint: "what the patch would do to each family, step by step",
                },
                {
                  value: "values",
                  label: "values",
                  hint: "edit project values across families and types",
                },
              ]}
            />
          </span>
        </nav>
        {face === "values" ? <Values key={id} patchId={id} /> : <Run key={id} patchId={id} />}
      </div>
    </Surface>
  );
}

function Run({ patchId }: { patchId: PatchId }) {
  const [text, setText] = useState(() => patchText(patchId));
  const [problems, setProblems] = useState<readonly Problem[]>([]);
  const last = useRef<Patch>(parsePatch(patchText(patchId))!);
  const parsed = parsePatch(text);
  if (parsed) last.current = parsed;
  const patch = last.current;
  const basis = revOf(JSON.stringify(patch));
  const [receipts, setReceipts] = useState<{
    basis: string;
    by: ReadonlyMap<string, Receipt>;
  } | null>(null);
  const ran = receipts?.basis === basis ? receipts.by : null;
  const [, setVariant] = useQuery("variant", "a");
  const [, setScope] = useQuery("scope", "project");

  const plans = useMemo(
    () =>
      patch.select.families
        .map((n) => fleetByName.get(n))
        .filter((x) => !!x)
        .map((x) => planFamily(x, patch)),
    [patch],
  );
  const unknown = patch.select.families.filter((n) => !fleetByName.has(n));
  // The picked family is a place (it survives reload and links), so it lives in the URL.
  const [pickedKey, setPickedKey] = useQuery("family", "");
  const picked = pickedKey || null;
  const setPicked = (name: string | null) => setPickedKey(name ?? "");
  const [step, setStep] = useState<StepId | null>(null);
  const table = useCollection<FamilyPlan>({
    nodes: plans.map((p) => ({ key: p.family.name, item: p })),
    text: (p) =>
      `${p.family.name} ${p.refusal ? "refused held" : ""} ${p.family.diskDrift ? "drift" : ""}`,
    fields: [
      { id: "family", label: "Family", of: (p: FamilyPlan) => p.family.name },
      { id: "changes", label: "Changes", of: (p: FamilyPlan) => String(p.changes), kind: "number" },
    ],
    selection: "one",
    selected: new Set(picked ? [picked] : []),
    onSelect: (keys) => setPicked([...keys][0] ?? null),
    onPick: setPicked,
  });
  const columns: Column<FamilyPlan>[] = [
    {
      field: "family",
      width: "minmax(16rem, 2fr)",
      cell: (p) => p.family.name,
      damage: (p) =>
        ran?.get(p.family.name)?.outcome === "drifted" ? "changed since the plan" : null,
    },
    {
      field: "types",
      width: "3.5rem",
      align: "end",
      cell: (p) => <span className="font-mono">{p.family.types.length}</span>,
    },
    ...STEPS.map(
      (s): Column<FamilyPlan> => ({
        field: s.label,
        width: "4.75rem",
        cell: (p) => {
          const x = p.steps[s.id];
          return (
            <button
              type="button"
              className="pf-stop font-mono"
              data-tone={x.refusal ? "caution" : undefined}
              data-quiet={x.changes === 0 && !x.refusal ? "" : undefined}
              data-on={picked === p.family.name && step === s.id ? "" : undefined}
              data-hint={x.refusal ?? x.lines[0]}
              onClick={(e) => (e.stopPropagation(), setPicked(p.family.name), setStep(s.id))}
            >
              {x.cell}
            </button>
          );
        },
      }),
    ),
    {
      field: "changes",
      width: "4.5rem",
      align: "end",
      cell: (p) => <span className="font-mono">{p.changes || "—"}</span>,
    },
    {
      field: "receipt",
      width: "minmax(9rem, 1fr)",
      cell: (p) => {
        const r = ran?.get(p.family.name);
        return r ? (
          <span data-tone={RECEIPT_TONE[r.outcome]}>{r.outcome}</span>
        ) : (
          <span className="text-ink-mute">not run</span>
        );
      },
    },
  ];
  const go = plans.filter((p) => !p.family.held);
  const total = go.reduce((n, p) => n + p.changes, 0);
  const tally =
    ran &&
    [...ran.values()].reduce<Partial<Record<Receipt["outcome"], number>>>(
      (t, r) => ({ ...t, [r.outcome]: (t[r.outcome] ?? 0) + 1 }),
      {},
    );
  const sel = plans.find((p) => p.family.name === picked);

  return (
    <Split
      id="pf-fleet"
      axis="row"
      sized={{ side: "start", px: 400, max: 560 }}
      startSide={{ fold: "Patch", floor: 300 }}
      start={
        <Pane
          title={`Patch · ${patchId}`}
          actions={
            <span data-tone={parsed ? undefined : "caution"}>
              {parsed
                ? problems.length
                  ? `${problems.length} schema problems`
                  : "valid"
                : "not valid: the timetable shows the last valid patch"}
            </span>
          }
        >
          <div className="pf-one-col grid min-w-0 gap-gutter">
            <div data-ground="artifact" className="min-w-0 p-1">
              <JsonEditor
                aria-label="Patch JSON"
                className="pf-patch-editor min-h-40 overflow-auto"
                value={text}
                schema={PATCH_SCHEMA}
                onChange={setText}
                onProblems={setProblems}
              />
            </div>
            {problems.map((p) => (
              <p key={`${p.path}:${p.message}`} className="font-mono">
                <span data-tone="alarm">{p.path || "/"}</span> {p.message}
              </p>
            ))}
            <Section
              label="Includes"
              aside={
                <Chip
                  dashed
                  hint="the include files were not in the samples; this expansion is a stand-in"
                >
                  stand-in expansion
                </Chip>
              }
            >
              <p className="font-mono text-ink-2">@global/_mapping-data/mech-equip-mapping-data</p>
              <ul className="pf-one-col grid">
                {MAPPING_STAND_IN.map((m) => (
                  <li
                    key={m.to}
                    className="flex min-h-row items-baseline gap-2 border-b border-line"
                  >
                    <span className="shrink-0 font-mono">{m.to}</span>
                    <span>←</span>
                    <span className="min-w-0 flex-1 truncate text-ink-2">{m.from.join(" · ")}</span>
                  </li>
                ))}
              </ul>
            </Section>
            <details>
              <summary className="cursor-pointer text-ink-2">
                Translated from the firm's CmdFFMigrator file
              </summary>
              <Code code={LEGACY_TEXT[patchId]} lang="json" />
            </details>
          </div>
        </Pane>
      }
      end={
        <Split
          id="pf-fleet-diff"
          axis="column"
          sized={{ side: "end", px: 230, max: 420 }}
          endSide={{ fold: "Family plan", floor: 140 }}
          start={
            <Pane
              title={`Dry run · ${plans.length} families`}
              body="flush"
              scroll="clip"
              actions={
                <>
                  <span className="text-ink-2">
                    basis <span className="font-mono">{basis}</span>
                  </span>
                  <Chip
                    dashed
                    hint="per-family numbers are seeded; no loaded-family capture was in the samples"
                  >
                    fixture plan
                  </Chip>
                </>
              }
            >
              <div className="pf-situation flex min-h-row shrink-0 flex-wrap items-center gap-2 border-b border-line px-gutter">
                <span>
                  <span className="font-mono">{total}</span> changes on{" "}
                  <span className="font-mono">{go.length}</span> families
                  {plans.length - go.length > 0 && (
                    <span data-tone="caution"> · {plans.length - go.length} held</span>
                  )}
                  {unknown.length > 0 && (
                    <span data-tone="caution"> · {unknown.length} not loaded</span>
                  )}
                </span>
                <Button
                  name="--pe.proto-family.apply-patch"
                  kind="commit"
                  label="Apply patch"
                  refusal={go.length ? null : "no family to patch"}
                  plan={() => ({
                    sentence: `Apply patch ${patchId} to ${go.length} loaded families (${total} changes), ${patch.run.transaction === "single" ? "as one undo step" : "one undo step per family"}.`,
                    rows: [
                      `${plans.filter((p) => p.refusal && !p.family.held).length} families will keep refused steps as residue`,
                      `${plans.length - go.length} held families are skipped`,
                      `each family is re-planned after the write; an empty second plan is convergence`,
                    ],
                    apply: async () => {
                      await hostBeat(1100);
                      const by = new Map(plans.map((p) => [p.family.name, receiptOf(p)]));
                      setReceipts({ basis, by });
                      const n = [...by.values()].filter((r) => r.outcome === "converged").length;
                      return {
                        kind: n === by.size ? "ok" : "advisory",
                        text: `${n} of ${by.size} converged (stand-in host)`,
                      };
                    },
                  })}
                />
                {tally && (
                  <span className="flex gap-2">
                    {(Object.keys(RECEIPT_TONE) as Receipt["outcome"][]).map((k) =>
                      tally[k] ? (
                        <span key={k} data-tone={RECEIPT_TONE[k]}>
                          <span className="font-mono">{tally[k]}</span> {k}
                        </span>
                      ) : null,
                    )}
                  </span>
                )}
              </div>
              <Scroll className="min-h-0 flex-1">
                <Table
                  of={table}
                  label="Families by patch step"
                  columns={columns}
                  search={{ label: "Search families", placeholder: "family, held, drift" }}
                  empty={
                    <Empty story="scope" exit="add family names under select.families">
                      The patch selects no loaded family.
                    </Empty>
                  }
                />
              </Scroll>
            </Pane>
          }
          end={
            <Pane
              title={sel ? sel.family.name : "Family plan"}
              actions={
                sel && (
                  <>
                    <span className="text-ink-2">
                      basis <span className="font-mono">{sel.basis}</span>
                    </span>
                    <Button
                      kind="quiet"
                      nav="forward"
                      label="values"
                      hint="open this family's values (variant A)"
                      onPress={() => (setVariant("a"), setTimeout(() => setScope(sel.family.name)))}
                    />
                  </>
                )
              }
            >
              {sel ? (
                <PlanDiff
                  plan={sel}
                  step={step}
                  receipt={ran?.get(sel.family.name)}
                  onStep={setStep}
                />
              ) : (
                <Empty story="scope" exit="pick a family row or a station cell">
                  No family picked.
                </Empty>
              )}
            </Pane>
          }
        />
      }
    />
  );
}

function PlanDiff(p: {
  plan: FamilyPlan;
  step: StepId | null;
  receipt?: Receipt;
  onStep: (s: StepId | null) => void;
}) {
  const steps = STEPS.filter((s) => !p.step || s.id === p.step);
  return (
    <div className="grid gap-2">
      {p.receipt && (
        <p data-tone={RECEIPT_TONE[p.receipt.outcome]}>
          <span className="caps">{p.receipt.outcome}</span> · {p.receipt.text}
          {p.receipt.residue.map((r) => (
            <span key={r} className="block">
              left undone: {r}
            </span>
          ))}
        </p>
      )}
      {p.plan.family.diskDrift && !p.receipt && (
        <p data-tone="alarm">
          The loaded copy differs from its .rfa on disk; the plan stands on the loaded copy.
        </p>
      )}
      {p.step && (
        <Button kind="quiet" nav="back" label="all steps" onPress={() => p.onStep(null)} />
      )}
      {steps.map((s) => {
        const x = p.plan.steps[s.id];
        return (
          <div key={s.id} className="pf-plan-step grid gap-x-2 border-b border-line py-1">
            <span className="caps">{s.label}</span>
            <span className="text-ink-2">{s.says}</span>
            <span className="col-start-2">
              {x.refusal ? (
                <span data-tone="caution">refused: {x.refusal}</span>
              ) : x.lines.length ? (
                x.lines.map((l) => (
                  <span key={l} className="block font-mono">
                    {l}
                  </span>
                ))
              ) : (
                <span className="text-ink-mute">nothing to do</span>
              )}
            </span>
          </div>
        );
      })}
    </div>
  );
}

type Line = {
  readonly id: string;
  readonly family: FleetFamily;
  readonly type: string;
  readonly first: boolean;
};

/** The surgical face: one row per family type, one column per firm parameter, project values. */
function Values({ patchId }: { patchId: PatchId }) {
  const f = useFoundry();
  const rows: Line[] = useMemo(
    () =>
      FLEET.filter((x) => x.patch === patchId).flatMap((family) =>
        family.types.map((t, i) => ({
          id: `${family.name}\u0000${t.name}`,
          family,
          type: t.name,
          first: i === 0,
        })),
      ),
    [patchId],
  );
  const [refusal, setRefusal] = useState<GridRefusal | null>(null);
  const [outcome, setOutcome] = useState<Parameters<typeof OutcomeLine>[0]>({
    kind: "advisory",
    text: "",
  });
  const n = useRef(0);
  const columns: GridColumn<Line>[] = [
    { key: "@family", label: "Family", width: 300, pinned: true, editable: false },
    { key: "@type", label: "Type", width: 96, editable: false },
    ...SURGICAL_PARAMS.map((p) => ({
      key: p,
      label: p.replace(/^PE_[A-Z]_+/, ""),
      width: p.includes("Capacity") ? 150 : 112,
    })),
  ];
  const getCell = (row: Line, col: GridColumn<Line>): GridCellData => {
    if (col.key === "@family")
      return {
        value: row.first ? row.family.name : "",
        hint: row.family.held ?? undefined,
        editable: false,
      };
    if (col.key === "@type") return { value: row.type, editable: false };
    const staged = f.fleetStaged.get(fleetKey(row.family.name, row.type, col.key));
    const base = row.family.types.find((t) => t.name === row.type)!.values[col.key] ?? "";
    const d = row.family.diskDrift;
    return {
      value: staged?.value ?? base,
      stagedBy: staged?.by,
      editable: !row.family.held,
      hint: row.family.held
        ? `held: ${row.family.held}`
        : row.family.legacy[col.key]
          ? `resolved from “${row.family.legacy[col.key]}”`
          : "no value in the loaded family",
      drift:
        d && d.param === col.key && d.type === row.type
          ? { value: d.disk, holder: ".rfa on disk" }
          : null,
    };
  };
  const onCommit = async (edits: readonly GridCellEdit[]) => {
    setOutcome({ kind: "busy", text: `staging ${edits.length}` });
    await hostBeat(250);
    const refused: Omit<GridRefusal, "id">[] = [];
    for (const e of edits) {
      const [family, type] = e.rowId.split("\u0000") as [string, string];
      const numeric = !/Model|Tag/.test(e.columnKey);
      if (numeric && e.value && !/^-?\d*\.?\d+/.test(e.value))
        refused.push({
          rowId: e.rowId,
          columnKey: e.columnKey,
          text: e.value,
          reason: `${e.columnKey} needs a number`,
        });
      else f.stageFleet(fleetKey(family, type, e.columnKey), e.value, "human");
    }
    const r = gridRefusalOf(refused);
    setRefusal(r && { ...r, id: ++n.current });
    setOutcome(
      r
        ? { kind: "refused", text: r.reason }
        : { kind: "ok", text: `${edits.length} staged; the project is unchanged` },
    );
  };
  const mine = [...f.fleetStaged.keys()].filter(
    (k) => fleetByName.get(k.split("\u0000")[0]!)?.patch === patchId,
  );
  return (
    <Pane
      title={`Project values · ${rows.length} types in ${new Set(rows.map((r) => r.family.name)).size} families`}
      body="flush"
      scroll="clip"
      actions={
        <Chip
          dashed
          hint="values are seeded; a real read resolves each loaded family in the project, which can differ from its .rfa"
        >
          fixture values
        </Chip>
      }
    >
      <div className="pf-situation flex min-h-row shrink-0 flex-wrap items-center gap-2 border-b border-line px-gutter">
        <span className={mine.length ? "font-strong" : ""}>{mine.length} staged</span>
        <Button
          name="--pe.proto-family.write-fleet"
          kind="commit"
          label="Write to families"
          refusal={mine.length ? null : "nothing staged"}
          plan={() => ({
            sentence: `Write ${mine.length} values into ${new Set(mine.map((k) => k.split("\u0000")[0])).size} loaded families and reload them into the project.`,
            rows: mine.slice(0, 8).map((k) => {
              const [family, type, param] = k.split("\u0000");
              return `${family} · ${type} · ${param} → ${f.fleetStaged.get(k)!.value || "blank"}`;
            }),
            apply: async () => {
              await hostBeat(800);
              mine.forEach((k) => f.stageFleet(k, null, "human"));
              return {
                kind: "advisory",
                text: `stand-in host: ${mine.length} would be written; staged cleared`,
              };
            },
          })}
        />
        <OutcomeLine {...outcome} />
      </div>
      <Grid
        ariaLabel="Project values across loaded families"
        columns={columns}
        rows={rows}
        getRowId={(r) => r.id}
        getCell={getCell}
        isRowLocked={(r) => !!r.family.held}
        onCommit={onCommit}
        refusal={refusal}
        height="100%"
      />
    </Pane>
  );
}

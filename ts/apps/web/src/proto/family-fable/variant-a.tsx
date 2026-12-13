/**
 * A · Ledger. One route, one grid, a scope that zooms: the project's loaded families, then one
 * family's parameters × types. Anatomy is reached through the cell: its row marks say what the
 * parameter drives, and the evidence pane shows where the value came from.
 *
 * On trial: can ONE table carry both the fleet and the single family, with the scope as the only
 * thing that changes? Stand-in: the host (commits settle after a beat; the fleet's captured values
 * are seeded, see `fleet.ts`).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Code } from "@pe/ui/editor";
import {
  Grid,
  gridRefusalOf,
  type GridActiveCell,
  type GridBand,
  type GridCellData,
  type GridCellEdit,
  type GridColumn,
  type GridRefusal,
} from "@pe/ui/grid";
import { Pane, Section, Split, Surface } from "@pe/ui/pane";
import { Button, Chip, Empty, Input, OutcomeLine, Switcher, useKeys } from "@pe/ui/write";
import {
  FLEET,
  SURGICAL_PARAMS,
  fleetByName,
  modernize,
  planFamily,
  LEGACY,
  type FleetFamily,
} from "./fleet";
import { SPECS, connectorName, groupOf, type ParamDef, type SpecId, type Use } from "./model";
import { useQuery } from "./nav";
import { CutSheet, ProvKey, ProvMark } from "./parts";
import { PAGE_TITLE } from "./provenance";
import { fleetKey, hostBeat, useFoundry } from "./store";

/** Synthetic: one cell where the open family in Revit has moved under the staged table. */
const REVIT_DRIFT: Readonly<Record<string, string>> = {
  "HCB 16\u0000Clearance Side Depth": "30in",
};

const LENGTH = /^-?\d*\.?\d+\s*(in|ft|"|')?$/;
export function accept(name: string, def: ParamDef | undefined, text: string) {
  const t = text.trim();
  if (!def) return { refusal: `${name} is not a parameter of this family` };
  if (def.formula)
    return { refusal: `${name} is formula-driven; edit its formula, not a type value` };
  if (t === "") return { value: "" };
  const length = def.dataType === "Length" || def.sharedSpecId?.includes(":length");
  if (length)
    return LENGTH.test(t)
      ? { value: /[a-z"']$/.test(t) ? t : `${t}in` }
      : { refusal: `${name} is a length; write it like 12.5in` };
  const text_ = def.dataType === "Text" || def.sharedSpecId?.includes("string");
  if (!text_ && !/^-?\d*\.?\d+/.test(t)) return { refusal: `${name} needs a number` };
  return { value: t };
}

const ROLE: Readonly<Record<Use["kind"], [mark: string, word: string]>> = {
  connector: ["⌁", "sizes a connector"],
  dimension: ["↔", "labels a dimension"],
  form: ["◩", "shows or hides geometry"],
  nested: ["▣", "sizes a nested family"],
  formula: ["→ƒ", "feeds a formula"],
};

type Row = { readonly id: string; readonly family?: FleetFamily; readonly spec?: SpecId };
type Filter = "all" | "drives" | "formula" | "gaps" | "staged";

export function VariantLedger() {
  const f = useFoundry();
  const [scope, setScope] = useQuery("scope", "project");
  const zoomOut = () => setScope("project");
  useKeys([{ chord: "Escape", label: "Zoom out to the project", run: zoomOut }]);
  const fleet = fleetByName.get(scope);
  const specId = scope === "hcb" || scope === "cap" ? scope : null;
  useEffect(() => {
    if (specId && f.specId !== specId) f.setSpecId(specId);
  });
  return (
    <Surface>
      <div className="flex min-h-0 flex-1 flex-col gap-gutter p-gutter">
        <nav
          data-ground="page"
          className="pf-crumb flex h-row items-center gap-1 px-gutter"
          aria-label="Scope"
        >
          <Button
            kind="quiet"
            label="Eagle Mountain MEP.rvt"
            pressed={scope === "project"}
            onPress={zoomOut}
          />
          <span className="text-ink-2">{FLEET.length + 2} loaded families</span>
          {scope !== "project" && (
            <>
              <span className="text-ink-mute">›</span>
              <span className="font-strong">
                {fleet?.name ?? SPECS[specId ?? "hcb"].family.name}
              </span>
              <span className="ml-auto text-ink-2">Esc zooms out</span>
            </>
          )}
        </nav>
        {scope === "project" ? (
          <ProjectLedger onZoom={setScope} />
        ) : fleet ? (
          <LoadedLedger family={fleet} />
        ) : specId && f.specId === specId ? (
          <FamilyLedger />
        ) : null}
      </div>
    </Surface>
  );
}

function ProjectLedger({ onZoom }: { onZoom: (scope: string) => void }) {
  const plans = useMemo(
    () => new Map(FLEET.map((x) => [x.name, planFamily(x, modernize(LEGACY[x.patch]))])),
    [],
  );
  const rows: Row[] = useMemo(
    () => [
      { id: "hcb", spec: "hcb" },
      { id: "cap", spec: "cap" },
      ...FLEET.map((family) => ({ id: family.name, family })),
    ],
    [],
  );
  const [active, setActive] = useState<string | null>(null);
  const columns: GridColumn<Row>[] = [
    { key: "name", label: "Family", width: 300, pinned: true, editable: false },
    { key: "source", label: "Held as", width: 110, editable: false },
    { key: "types", label: "Types", width: 60, kind: "number", editable: false },
    { key: "placed", label: "Placed", width: 64, kind: "number", editable: false },
    { key: "params", label: "Params", width: 68, kind: "number", editable: false },
    { key: "firm", label: "Firm params", width: 150, editable: false },
    { key: "power", label: "Power conn.", width: 96, editable: false },
    { key: "patch", label: "Patch", width: 64, editable: false },
    { key: "plan", label: "Dry run", width: 330, editable: false },
  ];
  const getCell = (row: Row, col: GridColumn<Row>): GridCellData => {
    if (row.spec) {
      const s = SPECS[row.spec];
      const v: Record<string, string> = {
        name: s.family.name,
        source: "spec + .rfa",
        types: String(Object.keys(s.types).length),
        placed: row.spec === "hcb" ? "6" : "13",
        params: String(Object.keys(s.parameters).length),
        firm: "all",
        power: "wired",
        patch: "—",
        plan: "built from spec",
      };
      return {
        value: v[col.key]!,
        trail:
          col.key === "name" ? (
            <Button
              kind="quiet"
              label={`Open ${s.family.name}`}
              iconOnly
              icon="→"
              onPress={() => onZoom(row.spec!)}
            />
          ) : undefined,
      };
    }
    const x = row.family!;
    const plan = plans.get(x.name)!;
    const have = SURGICAL_PARAMS.filter((p) => x.legacy[p] || p === "PE_G___TagInstance").length;
    const v: Record<string, string> = {
      name: x.name,
      source: "loaded only",
      types: String(x.types.length),
      placed: String(x.placed),
      params: String(x.paramCount),
      firm: `0 of ${SURGICAL_PARAMS.length} · ${have} mappable`,
      power: x.hasElectricalConnector ? "fixed values" : "none",
      patch: x.patch,
      plan: plan.refusal ?? `${plan.changes} changes`,
    };
    return {
      value: v[col.key]!,
      hint: col.key === "plan" && plan.refusal ? plan.refusal : undefined,
      drift:
        col.key === "name" && x.diskDrift
          ? { value: "differs", holder: ".rfa on disk", label: "≠ disk" }
          : null,
      trail:
        col.key === "name" ? (
          <Button
            kind="quiet"
            label={`Open ${x.name}`}
            iconOnly
            icon="→"
            onPress={() => onZoom(x.name)}
          />
        ) : col.key === "plan" && plan.refusal ? (
          <Chip tone="caution">held</Chip>
        ) : undefined,
    };
  };
  return (
    <Pane
      title="Loaded families"
      body="flush"
      scroll="clip"
      actions={
        <>
          <span className="text-ink-2">→ or the button opens a family</span>
          <Button
            label="Open"
            refusal={active ? null : "pick a row first"}
            onPress={() => active && onZoom(active)}
          />
        </>
      }
    >
      <Grid
        ariaLabel="Loaded families in the project"
        columns={columns}
        rows={rows}
        getRowId={(r) => r.id}
        getCell={getCell}
        onActiveRowChange={setActive}
        height="100%"
      />
    </Pane>
  );
}

/** One loaded family that has no spec yet: its project values for the firm parameters. */
function LoadedLedger({ family }: { family: FleetFamily }) {
  const f = useFoundry();
  const rows = SURGICAL_PARAMS.map((id) => ({ id }));
  const columns: GridColumn<{ id: string }>[] = [
    { key: "@name", label: "Firm parameter", width: 250, pinned: true, editable: false },
    { key: "@from", label: "Maps from", width: 190, editable: false },
    ...family.types.map((t) => ({ key: t.name, label: t.name, width: 120 })),
  ];
  const getCell = (row: { id: string }, col: GridColumn<{ id: string }>): GridCellData => {
    if (col.key === "@name") return { value: row.id };
    if (col.key === "@from")
      return {
        value: family.legacy[row.id] ?? "",
        hint: family.legacy[row.id]
          ? "legacy parameter the firm mapping matches (stand-in mapping data)"
          : "nothing to map from",
      };
    const staged = f.fleetStaged.get(fleetKey(family.name, col.key, row.id));
    const base = family.types.find((t) => t.name === col.key)!.values[row.id] ?? "";
    const drift =
      family.diskDrift?.param === row.id && family.diskDrift.type === col.key
        ? family.diskDrift.disk
        : null;
    return {
      value: staged?.value ?? base,
      stagedBy: staged?.by,
      drift: drift ? { value: drift, holder: ".rfa on disk" } : null,
    };
  };
  const onCommit = async (edits: readonly GridCellEdit[]) => {
    await hostBeat(250);
    for (const e of edits)
      f.stageFleet(fleetKey(family.name, e.columnKey, e.rowId), e.value, "human");
  };
  return (
    <Split
      axis="row"
      sized={{ side: "end", px: 360 }}
      start={
        <Pane
          title="Project values"
          body="flush"
          scroll="clip"
          actions={
            <Chip
              dashed
              hint="seeded from the family name; no loaded-family capture was in the samples"
            >
              fixture values
            </Chip>
          }
        >
          <Grid
            ariaLabel={`${family.name} project values`}
            columns={columns}
            rows={rows}
            getRowId={(r) => r.id}
            getCell={getCell}
            onCommit={onCommit}
            height="100%"
          />
        </Pane>
      }
      end={
        <Pane title="This family">
          <div className="grid gap-gutter">
            <Section label="State">
              <p>
                Loaded in the project, no spec yet.{" "}
                <span className="font-mono">{family.types.length}</span> types,{" "}
                <span className="font-mono">{family.placed}</span> placed.
              </p>
              {family.diskDrift && (
                <p data-tone="alarm">
                  The loaded copy differs from its .rfa on disk: {family.diskDrift.param} on{" "}
                  {family.diskDrift.type} is{" "}
                  <span className="font-mono">{family.diskDrift.disk}</span> there.
                </p>
              )}
              {family.held && <p data-tone="caution">Held: {family.held}.</p>}
            </Section>
            <Section label="Next">
              <p className="text-ink-2">
                Patch {family.patch} covers it. Capture it to a spec to see connectors, geometry and
                toggles.
              </p>
            </Section>
          </div>
        </Pane>
      }
    />
  );
}

function FamilyLedger() {
  const f = useFoundry();
  const { spec } = f;
  const [filter, setFilter] = useState<Filter>("all");
  const [flip, setFlip] = useQuery("flip", "params");
  const [query, setQuery] = useState("");
  const [active, setActive] = useState<{ param: string; type: string } | null>(null);
  const [refusal, setRefusal] = useState<GridRefusal | null>(null);
  const [outcome, setOutcome] = useState<Parameters<typeof OutcomeLine>[0]>({
    kind: "advisory",
    text: "",
  });
  const [jump, setJump] = useState(0);
  const stagedParams = useMemo(
    () => new Set([...f.staged.keys()].map((k) => k.split("\u0000")[1]!)),
    [f.staged],
  );

  const params = useMemo(() => {
    const q = query.toLowerCase();
    return Object.keys(spec.parameters).filter((name) => {
      const def = spec.parameters[name]!;
      if (q && !`${name} ${groupOf(name, def)}`.toLowerCase().includes(q)) return false;
      if (filter === "drives") return (f.uses.get(name) ?? []).some((u) => u.kind !== "formula");
      if (filter === "formula") return !!def.formula;
      if (filter === "staged") return stagedParams.has(name);
      if (filter === "gaps")
        return (
          !def.formula &&
          f.types.some((t) => {
            const e = f.evidence(name, t);
            const held = f.types.some((x) => name in spec.types[x]!);
            return (
              held && (e.kind === "estimated" || e.kind === "ungrounded" || e.agrees === false)
            );
          })
        );
      return true;
    });
  }, [spec, filter, query, f, stagedParams]);

  const transposed = flip === "types";
  type Line = { id: string };
  const rows: Line[] = (transposed ? f.types : params).map((id) => ({ id }));
  const columns: GridColumn<Line>[] = transposed
    ? [
        { key: "@name", label: "Type", width: 200, pinned: true, editable: false },
        ...params.map((p) => ({ key: p, label: p, width: 132 })),
      ]
    : [
        { key: "@name", label: "Parameter", width: 260, pinned: true, editable: false },
        { key: "@role", label: "Drives", width: 84, editable: false },
        ...f.types.map((t) => ({ key: t, label: t, width: t.length > 10 ? 190 : 104 })),
      ];
  const bands: GridBand[] = useMemo(() => {
    if (!transposed) return [];
    const out: GridBand[] = [];
    params.forEach((p, i) => {
      const g = groupOf(p, spec.parameters[p]!);
      const last = out.at(-1);
      if (last?.key.startsWith(`${g}@`) && last.to === i)
        out[out.length - 1] = { ...last, to: i + 1 };
      else
        out.push({
          key: `${g}@${i}`,
          from: i + 1,
          to: i + 1,
          node: <span className="caps text-ink-2">{g}</span>,
        });
    });
    return out;
  }, [transposed, params, spec]);

  const pt = (row: Line, col: GridColumn<Line>) =>
    transposed ? { param: col.key, type: row.id } : { param: row.id, type: col.key };

  const getCell = useCallback(
    (row: Line, col: GridColumn<Line>): GridCellData => {
      if (col.key === "@name") {
        if (transposed) return { value: row.id };
        const def = spec.parameters[row.id]!;
        return {
          value: row.id,
          hint: [
            def.shared ? "firm shared parameter" : "family parameter",
            def.isInstance ? "instance" : "type",
            def.tooltip,
          ]
            .filter(Boolean)
            .join(" · "),
          trail: (
            <span className="pf-kind text-ink-mute">
              {def.shared ? "◆" : ""}
              {def.isInstance ? "i" : ""}
              {def.formula ? "ƒ" : ""}
            </span>
          ),
        };
      }
      if (col.key === "@role") {
        const kinds = [...new Set((f.uses.get(row.id) ?? []).map((u) => u.kind))];
        return {
          value: kinds.map((k) => ROLE[k][0]).join(" "),
          hint: kinds.map((k) => ROLE[k][1]).join(", ") || undefined,
        };
      }
      const { param, type } = pt(row, col);
      const def = spec.parameters[param]!;
      const staged = f.staged.get(`${type}\u0000${param}`);
      const e = f.evidence(param, type);
      const value = f.text(param, type);
      const drift = f.specId === "hcb" ? REVIT_DRIFT[`${type}\u0000${param}`] : undefined;
      const calm =
        e.kind === "cited"
          ? e.agrees !== false
          : e.kind === "formula" || e.kind === "firm" || e.kind === "derived";
      const idle =
        def.dataType === "YesNo" || (!value && !f.types.some((t) => param in spec.types[t]!));
      return {
        value,
        stagedBy: staged?.by,
        editable: !def.formula && def.dataType !== "YesNo",
        drift: drift && drift !== value ? { value: drift } : null,
        hint: def.formula
          ? `ƒ ${def.formula}`
          : def.dataType === "YesNo"
            ? "instance toggle: set per placed instance"
            : e.basis,
        trail: calm || idle ? undefined : <ProvMark e={e} quiet />,
      };
    },
    [f, spec, transposed],
  );

  const refusalId = useRef(0);
  const onCommit = async (edits: readonly GridCellEdit[]) => {
    setOutcome({
      kind: "busy",
      text: `staging ${edits.length} ${edits.length === 1 ? "value" : "values"}`,
    });
    await hostBeat(300);
    const refused: Omit<GridRefusal, "id">[] = [];
    let ok = 0;
    for (const e of edits) {
      const { param, type } = transposed
        ? { param: e.columnKey, type: e.rowId }
        : { param: e.rowId, type: e.columnKey };
      const a = accept(param, spec.parameters[param], e.value);
      if ("refusal" in a)
        refused.push({ rowId: e.rowId, columnKey: e.columnKey, text: e.value, reason: a.refusal! });
      else {
        f.stage(type, param, a.value, "human");
        ok++;
      }
    }
    const r = gridRefusalOf(refused);
    setRefusal(r && { ...r, id: ++refusalId.current });
    setOutcome(
      r
        ? { kind: "refused", text: r.reason }
        : { kind: "ok", text: `${ok} staged; nothing is in Revit yet` },
    );
  };

  // The grid re-announces its active cell whenever its cells are re-read, so only a real move counts.
  const onActive = (a: GridActiveCell<Line> | null) => {
    const next = !a
      ? null
      : a.column.key.startsWith("@")
        ? transposed
          ? null
          : { param: a.rowId, type: f.type }
        : pt(a.row, a.column);
    setActive((was) => (was?.param === next?.param && was?.type === next?.type ? was : next));
    if (next && next.type !== f.type) f.setType(next.type);
  };

  const human = [...f.staged.values()].filter((s) => s.by === "human").length;
  const pea = f.staged.size - human;
  return (
    <Split
      id="pf-ledger"
      axis="row"
      sized={{ side: "end", px: 420, max: 640 }}
      endSide={{ fold: "Evidence", floor: 300 }}
      start={
        <Pane
          title={`${Object.keys(spec.parameters).length} parameters × ${f.types.length} types`}
          body="flush"
          scroll="clip"
          actions={
            <>
              <Input
                aria-label="Search parameters"
                placeholder="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              <Switcher
                label="Rows shown"
                value={filter}
                onChange={setFilter}
                options={[
                  { value: "all", label: "all" },
                  {
                    value: "drives",
                    label: "drives",
                    hint: "parameters that size a connector, a dimension, geometry or a nested family",
                  },
                  { value: "formula", label: "ƒ", hint: "formula-driven" },
                  {
                    value: "gaps",
                    label: "gaps",
                    hint: "estimated, no source, or the sheet differs",
                  },
                  { value: "staged", label: `staged ${f.staged.size}` },
                ]}
              />
              <Switcher
                label="Rows are"
                value={transposed ? "types" : "params"}
                onChange={(v) => setFlip(v)}
                options={[
                  { value: "params", label: "params ↓" },
                  { value: "types", label: "types ↓" },
                ]}
              />
            </>
          }
        >
          <div className="pf-situation flex min-h-row flex-wrap items-center gap-2 border-b border-line px-gutter">
            <span>
              <span className={f.staged.size ? "font-strong" : ""}>{f.staged.size} staged</span>
              {pea > 0 && (
                <>
                  {" "}
                  · <span data-tone="pea">{pea} by pea</span>
                </>
              )}
            </span>
            <Button
              name="--pe.proto-family.write"
              kind="commit"
              label="Write to family"
              refusal={f.staged.size ? null : "nothing staged"}
              plan={() => ({
                sentence: `Write ${f.staged.size} staged ${f.staged.size === 1 ? "value" : "values"} to ${spec.family.name}, then re-read it.`,
                rows: [...f.staged].slice(0, 8).map(([k, s]) => {
                  const [type, param] = k.split("\u0000");
                  return (
                    <span key={k}>
                      <span className="font-mono">{type}</span> · {param}:{" "}
                      {spec.types[type!]?.[param!] ?? "blank"} →{" "}
                      <span className="font-mono" data-tone={s.by === "pea" ? "pea" : undefined}>
                        {s.value || "blank"}
                      </span>
                    </span>
                  );
                }),
                apply: async () => {
                  await hostBeat(700);
                  const n = f.write();
                  return { kind: "ok", text: `${n} written (stand-in host); plan is empty again` };
                },
              })}
            />
            <Button
              kind="quiet"
              label="Discard staged"
              refusal={f.staged.size ? null : "nothing staged"}
              onPress={f.discard}
            />
            <OutcomeLine {...outcome} />
          </div>
          {rows.length && (transposed ? params.length : true) ? (
            <Grid
              ariaLabel="Parameters by type"
              columns={columns}
              rows={rows}
              bands={bands}
              getRowId={(r) => r.id}
              getCell={getCell}
              onCommit={onCommit}
              refusal={refusal}
              onActiveCellChange={onActive}
              headerHeight={28}
              height="100%"
            />
          ) : (
            <Empty story="filter" exit="choose “all”, or clear the search">
              No parameter matches this filter.
            </Empty>
          )}
        </Pane>
      }
      end={
        <Pane
          title="Evidence"
          id="pf-evidence"
          actions={<span className="text-ink-2">{active ? `${active.type}` : "no cell"}</span>}
        >
          {active ? (
            <Evidence
              param={active.param}
              type={active.type}
              jump={jump}
              onJump={() => setJump((n) => n + 1)}
            />
          ) : (
            <Empty story="scope" exit="pick a cell in the table">
              Nothing selected.
            </Empty>
          )}
        </Pane>
      }
    />
  );
}

/** The fixed home of one cell's story (I4): value, source, the sheet region, and what it drives. */
export function Evidence(p: { param: string; type: string; jump: number; onJump: () => void }) {
  const f = useFoundry();
  const [, setVariant] = useQuery("variant", "a");
  const def = f.spec.parameters[p.param];
  if (!def) return null;
  const e = f.evidence(p.param, p.type);
  const uses = f.uses.get(p.param) ?? [];
  const value = f.text(p.param, p.type);
  const open = (sel: NonNullable<ReturnType<typeof useFoundry>["sel"]>) => (
    f.setSel(sel),
    setVariant("b")
  );
  return (
    <div className="grid gap-gutter">
      <div>
        <p className="font-strong">{p.param}</p>
        <p className="flex flex-wrap items-baseline gap-2">
          <span className="font-mono text-title">{value || "blank"}</span>
          <ProvMark e={e} />
          {e.sheet && e.agrees === false && (
            <span data-tone="alarm">
              sheet prints <span className="font-mono">{e.sheet}</span>
            </span>
          )}
        </p>
        <p className="text-ink-2">{e.kind === "formula" ? "computed from its formula" : e.basis}</p>
      </div>
      {def.formula && <Code code={def.formula} lang="plaintext" />}
      {e.page !== undefined && f.specId === "hcb" && (
        <Section
          label={`p.${e.page} · ${PAGE_TITLE[e.page] ?? "cut sheet"}`}
          aside={e.region && <Button kind="quiet" label="Show on sheet" onPress={p.onJump} />}
        >
          <div className="pf-sheet-well" data-scroll>
            <CutSheet page={e.page} spot={[e.region, e.callout].filter((r) => !!r)} jump={p.jump} />
          </div>
        </Section>
      )}
      <Section label="Drives" aside={<span>{uses.length || "nothing"}</span>}>
        <ul className="grid">
          {uses.map((u) => (
            <li
              key={`${u.kind}:${u.id}:${u.role}`}
              className="flex min-h-row items-center gap-2 border-b border-line"
            >
              <span className="w-6 text-center font-mono text-ink-2">{ROLE[u.kind][0]}</span>
              <span className="min-w-0 flex-1 truncate">
                {u.kind === "connector"
                  ? `${connectorName(u.id, f.spec.connectors[u.id]!)} · ${u.role}`
                  : u.kind === "formula"
                    ? u.id
                    : `${u.id} · ${u.role}`}
              </span>
              {u.kind !== "dimension" && (
                <Button
                  kind="quiet"
                  nav="forward"
                  label="bench"
                  hint="open this on the bench (variant B)"
                  onPress={() =>
                    open({
                      kind:
                        u.kind === "formula"
                          ? "param"
                          : (u.kind as "connector" | "form" | "nested"),
                      id: u.id,
                    })
                  }
                />
              )}
            </li>
          ))}
        </ul>
      </Section>
      <ProvKey />
    </div>
  );
}

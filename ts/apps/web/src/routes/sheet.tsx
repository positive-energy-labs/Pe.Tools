import { useEffect, useRef, useState } from "react";
import { createFileRoute, redirect } from "@tanstack/react-router";
import * as A from "@pe/host-contracts/agent";
import { decode } from "@pe/host-contracts/agent/subject-ref";
import { HOST_RPC_DOCUMENT_KEY_HEADER } from "@pe/host-contracts/operation-types";
import * as G from "@pe/ui/grid";
import { Pane, Split } from "@pe/ui/pane";
import { Button, Empty, Input, press } from "@pe/ui/write";
import { peClient } from "#/host/pe-client";
import { cellWords } from "#/work/cell-words";
import { parameterValuesWorkSpec, useParameterWork } from "#/work/parameter-work";
import { formatParameterValue, scheduleCell, ReviewList, unreviewedNote } from "@pe/ui/parameters";
import { RecordedDecisions } from "#/work/recorded-decisions";
import { WorkRoute, type WorkSurface, type WorkView } from "#/work/work-route";

const PTR = "/designFriction";
const FIRM_TGT = { at: "setting", tier: "firm", owner: "ducts", path: ["designFriction"] } as const;
const works = (showFirm: boolean) => ({
  settings: {
    route: "settings" as const,
    schema: A.settingsRouteState.schema,
    restoreLabel: "Restore Settings",
    bind: () =>
      showFirm ? { file: { home: "firm" as const, path: "Settings/ducts.json" } } : null,
  },
});
type Snap = ReturnType<typeof A.scheduleGridSnapshotSchema.parse>;
type GridRow = { kind: "s"; id: string; row: Snap["rows"][number] } | { kind: "f"; id: string };
type Cat = { scheduleId: number; name: string };
const EMPTY = { cat: [] as Cat[], snap: null as Snap | null, err: null as string | null };
const readSched = async (key: string, target: A.ExecutionTarget, input = {}) => {
  const doc = target.kind === "document" ? encodeURIComponent(target.key) : null;
  const headers = doc ? { [HOST_RPC_DOCUMENT_KEY_HEADER]: doc } : undefined;
  const r = await peClient.response(A.scheduleReadingRoute, { body: { key, input } }, { headers });
  const j = await r.json();
  if (!r.ok) throw Error(j?.error?.message ?? j?.error ?? "Read failed");
  return j;
};
export const Route = createFileRoute("/sheet")({
  beforeLoad: () => {
    throw redirect({ to: "/schedules", search: true, replace: true });
  },
  component: SheetRoute,
});

const sheetWork = parameterValuesWorkSpec("Restore Sheet");

export function SheetRoute() {
  const [showFirm, show] = useState(false);
  return (
    <WorkRoute
      route="schedules"
      work={sheetWork}
      works={works(showFirm)}
      screen={(s) => useSheetScreen(s, showFirm, () => show(!showFirm))}
    />
  );
}

function useSheetScreen(
  s: WorkSurface<"schedules", typeof A.parameterValuesDocSchema, ReturnType<typeof works>>,
  showFirm: boolean,
  toggle: () => void,
): WorkView {
  const { page, patch, target, document } = s.place;
  const gridRef = useRef<G.GridHandle>(null);
  const [st, setSt] = useState(EMPTY);
  const [filter, setFilter] = useState("");

  const [tick, setTick] = useState(0);
  const [activeRow, setActiveRow] = useState<string | null>(null);
  const pick = (xs: readonly Cat[]) =>
    xs.find((c) => c.name === page.schedule || `${c.scheduleId}` === page.schedule) ?? xs[0];
  const bump = () => setTick((n) => n + 1);
  useEffect(() => {
    if (!target) return setSt(EMPTY);
    let live = true;
    const load = async () => {
      const cat = (await readSched("schedule.grid.catalog", target)).schedules as Cat[];
      const c = pick(cat);
      const r =
        c && (await readSched("schedule.grid.snapshot", target, { scheduleId: c.scheduleId }));
      if (live)
        setSt({ cat, snap: r ? A.scheduleGridSnapshotSchema.parse(r.snapshot) : null, err: null });
    };
    void load().catch((e: unknown) => live && setSt((v) => ({ ...v, err: String(e) })));
    return () => void (live = false);
  }, [target, page.schedule, tick]);
  const { cat, snap } = st;
  const cols: G.GridColumn<GridRow>[] = (snap?.columns ?? []).map((c, i) => ({
    key: `${c.columnNumber}`,
    label: c.headerText || c.fieldName,
    width: i ? 132 : 156,
    pinned: !i,
  }));
  const data = (snap?.rows ?? []).filter((r) => r.kind === "Data");
  const terms = filter.split(",").flatMap((p) => (p.trim() ? [p.trim().toLowerCase()] : []));
  const visible = terms.length
    ? data.filter((r) => terms.some((t) => r.values.join(" ").toLowerCase().includes(t)))
    : data;
  const sw = s.works.settings;
  const firm = showFirm ? sw.doc?.fields?.[PTR] : null;
  const firmEdit = firm?.edit;
  const firmScope = { fields: { [PTR]: firm } };
  const setCol = `${data[0]?.bindings.find((b) => b.isEditable)?.columnNumber ?? cols[1]?.key ?? ""}`;
  const rows: GridRow[] = [
    ...visible.map((row) => ({ kind: "s" as const, id: `row:${row.rowNumber}`, row })),
    ...(showFirm ? [{ kind: "f" as const, id: `setting:${PTR}` }] : []),
  ];
  const table = useParameterWork<GridRow>(
    s.work,
    s,
    {
      rows,
      columns: cols,
      getRowId: (r) => r.id,
      bind: (r, c, i) => {
        if (r.kind === "s") return scheduleCell(r.row, c, i);
        if (!i) return { value: "Firm · Design friction", editable: false };
        if (c.key !== setCol) return { value: "", editable: false };
        const raw = sw.doc?.basis?.rawContent;
        const value = firmEdit
          ? firmEdit.delete
            ? ""
            : formatParameterValue(firmEdit.value)
          : raw
            ? String(JSON.parse(raw).designFriction ?? "")
            : "";
        return { value, stagedBy: firmEdit?.by, target: FIRM_TGT };
      },
    },
    "--pe.schedules.write",
    bump,
    showFirm
      ? {
          refusal: unreviewedNote(firmScope, " in Firm settings"),
          settings:
            firmEdit && sw.key && sw.revision !== undefined
              ? { work: { key: sw.key, revision: sw.revision }, fields: [PTR] }
              : undefined,
          row: firmEdit ? `Firm ${PTR}: ${formatParameterValue(firmEdit.value)}` : "",
        }
      : undefined,
  );
  const anchorOf = (key: A.DecisionKey): A.CellAnchor | null => {
    const ref = decode(key.subject);
    const uid = ref.ok && ref.value.keyKind === "UniqueId" ? ref.value.key : key.subject;
    const list = rows.toSorted((a, b) => Number(b.id === activeRow) - Number(a.id === activeRow));
    for (const r of list) {
      if (r.kind !== "s") continue;
      const hit = r.row.bindings.filter((x) => x.targets.some((t) => t.uniqueId === uid));
      const b =
        hit.find((x) => x.parameterName === key.cell || `${x.parameterId}` === key.cell) ?? hit[0];
      if (b) return { rowId: r.id, columnKey: `${b.columnNumber}` };
    }
    return null;
  };
  const err = s.notice ?? st.err ?? s.work.error ?? sw.error;
  const empty = !target ? "No document" : !snap ? "No schedule" : rows.length ? null : "No matches";
  const start = (
    <Pane id="sheet" title="Sheet">
      <div className="flex min-h-0 flex-1 flex-col gap-gutter p-gutter">
        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="Schedule"
            value={pick(cat) ? `${pick(cat)!.scheduleId}` : ""}
            onChange={(e) => void patch({ schedule: e.target.value })}
          >
            {cat.map(({ scheduleId: id, name }) => (
              <option key={id} value={`${id}`}>
                {name}
              </option>
            ))}
          </select>
          <Input
            aria-label="Filter rows"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
          <Button kind="quiet" label="Firm setting" pressed={showFirm} onPress={toggle} />
          <span className="font-mono text-small text-ink-2">{`${visible.length}/${data.length}`}</span>
        </div>
        {empty ? (
          <Empty story={snap ? "filter" : "scope"} exit="Change filter">
            {empty}
          </Empty>
        ) : (
          <G.Grid
            ref={gridRef}
            ariaLabel={snap!.scheduleName}
            className="min-h-0 flex-1"
            {...table.grid}
            onUndo={() => void press("--pe.work.undo", "human")}
            onActiveRowChange={setActiveRow}
            rowAttrs={(r) => ({ "data-row-kind": r.kind === "f" ? "setting" : "schedule" })}
          />
        )}
      </div>
    </Pane>
  );
  const end = (
    <Pane id="evidence" title="Review & evidence" scroll="auto">
      {table.review}
      {firm?.suggestion && (
        <ReviewList
          work={sw}
          scope={firmScope}
          words={cellWords("settings")}
          current={() => undefined}
          readOnly={s.readOnly}
          onOutcome={s.onWorkOutcome}
        />
      )}
      {target && document && (
        <RecordedDecisions
          key={document}
          target={target}
          cellAnchorOf={anchorOf}
          onReturnToCell={(c) => void gridRef.current?.restoreSelection(c)}
        />
      )}
    </Pane>
  );
  return {
    words: table.words,
    status: { says: err, blocked: Boolean(err) },
    verbs: table.verbs,
    panes: <Split id="s" axis="row" sized={{ side: "end", px: 340 }} start={start} end={end} />,
  };
}

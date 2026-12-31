import { useEffect, useMemo, useRef, useState } from "react";
import { createFileRoute, redirect } from "@tanstack/react-router";
import * as A from "@pe/host-contracts/agent";
import { decode } from "@pe/host-contracts/agent/subject-ref";
import { HOST_RPC_DOCUMENT_KEY_HEADER } from "@pe/host-contracts/operation-types";
import * as G from "@pe/ui/grid";
import { Pane, Split } from "@pe/ui/pane";
import { Button, Empty, Input, press } from "@pe/ui/write";
import { peClient } from "#/host/pe-client";
import { feed } from "#/work/feed";
import { parameterValuesWorkSpec, useParameterWork } from "#/work/parameter-work";
import { scheduleCell } from "@pe/ui/parameters";
import { RecordedDecisions } from "#/work/recorded-decisions";
import { WorkRoute, type WorkSurface, type WorkView } from "#/work/work-route";

type Snap = ReturnType<typeof A.scheduleGridSnapshotSchema.parse>;
type GridRow = { id: string; row: Snap["rows"][number] };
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
  return <WorkRoute route="schedules" work={sheetWork} screen={useSheetScreen} />;
}

function useSheetScreen(s: WorkSurface<"schedules", typeof A.parameterValuesDocSchema>): WorkView {
  const { page, patch, target, document } = s.place;
  const gridRef = useRef<G.GridHandle>(null);
  const [st, setSt] = useState(EMPTY);
  const [filter, setFilter] = useState("");
  const [tick, setTick] = useState(0);
  const [stale, setStale] = useState(false);
  const [loading, setLoading] = useState(false);
  const [activeRow, setActiveRow] = useState<string | null>(null);
  const loadedSeqRef = useRef<number>(-1);
  const pick = (xs: readonly Cat[]) =>
    xs.find((c) => c.name === page.schedule || `${c.scheduleId}` === page.schedule) ?? xs[0];
  const bump = () => setTick((n) => n + 1);
  useEffect(() => {
    if (!target) {
      setSt(EMPTY);
      setStale(false);
      return;
    }
    let live = true;
    setLoading(true);
    const load = async () => {
      const seqBefore = feed.seq ?? 0;
      const cat = (await readSched("schedule.grid.catalog", target)).schedules as Cat[];
      const c = pick(cat);
      const r =
        c && (await readSched("schedule.grid.snapshot", target, { scheduleId: c.scheduleId }));
      if (live) {
        loadedSeqRef.current = Math.max(seqBefore, feed.seq ?? 0);
        setStale(false);
        setLoading(false);
        setSt({ cat, snap: r ? A.scheduleGridSnapshotSchema.parse(r.snapshot) : null, err: null });
      }
    };
    void load().catch((e: unknown) => {
      if (live) {
        setLoading(false);
        setSt((v) => ({ ...v, err: String(e) }));
      }
    });
    return () => void (live = false);
  }, [target, page.schedule, tick]);

  useEffect(() => {
    if (!document) return;
    const deps = [A.feedDep.document(document), A.feedDep.receipts(document)];
    return feed.subscribe({
      fact: (fact) => {
        if (loadedSeqRef.current >= 0 && A.staleUnder({ seq: loadedSeqRef.current, deps }, fact))
          setStale(true);
      },
      gap: () => {
        if (loadedSeqRef.current >= 0) setStale(true);
      },
    });
  }, [document]);

  const { cat, snap } = st;
  const data = useMemo(() => (snap?.rows ?? []).filter((r) => r.kind === "Data"), [snap]);
  const cols: G.GridColumn<GridRow>[] = useMemo(
    () =>
      (snap?.columns ?? []).map((c, i) => {
        const sample = data
          .map((r) => r.bindings.find((b) => b.columnNumber === c.columnNumber))
          .find(Boolean);
        const numeric = sample?.storageType === "Double" || sample?.storageType === "Integer";
        const unit = sample?.displayUnit?.symbol || sample?.displayUnit?.label || undefined;
        const base = c.headerText || c.fieldName;
        const marks = [c.isCalculated && "· ƒ", c.isCombinedParameter && "· comb"].filter(Boolean);
        return {
          key: `${c.columnNumber}`,
          label: [base, ...marks].join(" "),
          unit,
          kind: numeric ? "number" : "text",
          width: i ? (numeric ? 140 : 152) : 156,
          pinned: !i,
        };
      }),
    [snap, data],
  );
  const names = useMemo(() => {
    const map = new Map<string, string>();
    for (const r of data) {
      const rowName = r.values[0]?.trim() || `Row ${r.rowNumber}`;
      for (const b of r.bindings) {
        for (const t of b.targets) {
          if (!t.uniqueId || map.has(t.uniqueId)) continue;
          map.set(t.uniqueId, t.scope === "type" ? t.elementLabel || rowName : rowName);
        }
      }
    }
    return map;
  }, [data]);
  const terms = filter.split(",").flatMap((p) => (p.trim() ? [p.trim().toLowerCase()] : []));
  const visible = terms.length
    ? data.filter((r) => terms.some((t) => r.values.join(" ").toLowerCase().includes(t)))
    : data;
  const rows: GridRow[] = visible.map((row) => ({ id: `row:${row.rowNumber}`, row }));
  const table = useParameterWork<GridRow>(
    s.work,
    s,
    {
      rows,
      columns: cols,
      getRowId: (r) => r.id,
      nameOf: (id) => names.get(id) ?? null,
      bind: (r, c, i) => scheduleCell(r.row, c, i),
    },
    "--pe.schedules.write",
    bump,
  );
  const anchorOf = (key: A.DecisionKey): A.CellAnchor | null => {
    const ref = decode(key.subject);
    const uid = ref.ok && ref.value.keyKind === "UniqueId" ? ref.value.key : key.subject;
    const list = rows.toSorted((a, b) => Number(b.id === activeRow) - Number(a.id === activeRow));
    for (const r of list) {
      const hit = r.row.bindings.filter((x) => x.targets.some((t) => t.uniqueId === uid));
      const b =
        hit.find((x) => x.parameterName === key.cell || `${x.parameterId}` === key.cell) ?? hit[0];
      if (b) return { rowId: r.id, columnKey: `${b.columnNumber}` };
    }
    return null;
  };
  const err = s.notice ?? st.err ?? s.work.error;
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
          <Button
            kind="quiet"
            label="Refresh"
            busy={loading}
            data-stale={stale ? "" : undefined}
            data-tone={stale ? "caution" : undefined}
            hint={stale ? "Revit changed since this schedule was read" : "Read schedule again"}
            onPress={bump}
          >
            {stale ? "Refresh · stale" : "Refresh"}
          </Button>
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
            rowAttrs={() => ({ "data-row-kind": "schedule" })}
          />
        )}
      </div>
    </Pane>
  );
  const end = (
    <Pane id="evidence" title="Review & evidence" scroll="auto">
      {table.review}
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
    stale,
    words: table.words,
    status: { says: err, blocked: Boolean(err) },
    verbs: table.verbs,
    panes: <Split id="s" axis="row" sized={{ side: "end", px: 340 }} start={start} end={end} />,
  };
}

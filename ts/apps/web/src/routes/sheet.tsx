import { useEffect, useMemo, useRef, useState } from "react";
import { createFileRoute, redirect } from "@tanstack/react-router";
import * as A from "@pe/host-contracts/agent";
import { canonicalTargetKey } from "@pe/host-contracts/agent/canonical-target";
import { commandTable } from "@pe/host-contracts/agent/command-axes";
import { decode } from "@pe/host-contracts/agent/subject-ref";
import { HOST_RPC_DOCUMENT_KEY_HEADER } from "@pe/host-contracts/operation-types";
import * as G from "@pe/ui/grid";
import { Pane, Split } from "@pe/ui/pane";
import { Button, Empty, Input, press } from "@pe/ui/write";
import { peClient } from "#/host/pe-client";
import { feed } from "#/work/feed";
import { parameterValuesWorkSpec, useParameterWork } from "#/work/parameter-work";
import type { CommandOutcome } from "#/work/use-command";
import { formatParameterValue, scheduleCell } from "@pe/ui/parameters";
import { RecordedDecisions } from "#/work/recorded-decisions";
import { WorkRoute, type WorkSurface, type WorkView } from "#/work/work-route";

type Snap = ReturnType<typeof A.scheduleGridSnapshotSchema.parse>;
type GridRow = { id: string; row: Snap["rows"][number] };
type Cat = { scheduleId: number; name: string };
type Reach = {
  name: string;
  affectedCount: number | null;
  scheduleRows: number;
  visibleRows: number;
};
const targetKeyOf = (t?: { uniqueId?: string; parameterId?: number; scope?: string | null }) =>
  t?.uniqueId && Number.isInteger(t.parameterId) && (t.scope === "type" || t.scope === "instance")
    ? canonicalTargetKey({
        ownerKind: t.scope === "type" ? "element-type" : "element",
        stableTargetId: t.uniqueId,
        parameterId: t.parameterId!,
        scope: t.scope,
      })
    : null;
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
  const [activeCell, setActiveCell] = useState<G.GridActiveCell<GridRow> | null>(null);
  const [appliedHold, setAppliedHold] = useState<Record<string, string> | null>(null);
  const dirtyMarkRef = useRef(0);
  const loadedMarkRef = useRef(-1);
  const applyRef = useRef({ seq: 0, done: 0, timer: 0, deadline: 0 });
  const pick = (xs: readonly Cat[]) =>
    xs.find((c) => c.name === page.schedule || `${c.scheduleId}` === page.schedule) ?? xs[0];
  const refresh = () => setTick((n) => n + 1);
  const quiet = (arm?: number) => {
    const a = applyRef.current;
    clearTimeout(a.timer);
    if (arm !== undefined) a.deadline = arm;
    const ms = Math.max(0, Math.min(300, a.deadline - Date.now()));
    a.timer = a.deadline ? window.setTimeout(() => (quiet(0), refresh()), ms) : 0;
  };
  const onApplyStart = () => {
    const next: Record<string, string> = {};
    for (const [k, { edit, observed }] of Object.entries(s.work.doc?.targets ?? {}))
      if (edit)
        next[k] = edit.delete ? "" : formatParameterValue(edit.value, observed?.displayUnit);
    if (Object.keys(next).length) ((applyRef.current.seq += 1), setAppliedHold(next));
  };
  const onApplied = (o?: CommandOutcome) =>
    o?.kind === "done"
      ? ((applyRef.current.done = applyRef.current.seq), quiet(Date.now() + 1200), refresh())
      : setAppliedHold(null);
  useEffect(() => {
    if (!target)
      return (
        (loadedMarkRef.current = -1), quiet(0), setAppliedHold(null), setSt(EMPTY), setStale(false)
      );
    let live = true;
    const doneAtStart = applyRef.current.done;
    setLoading(true);
    const load = async (attempt: 0 | 1): Promise<void> => {
      const markBefore = dirtyMarkRef.current;
      const cat = (await readSched("schedule.grid.catalog", target)).schedules as Cat[];
      const c = pick(cat);
      const r =
        c && (await readSched("schedule.grid.snapshot", target, { scheduleId: c.scheduleId }));
      if (!live) return;
      loadedMarkRef.current = markBefore;
      setSt({ cat, snap: r ? A.scheduleGridSnapshotSchema.parse(r.snapshot) : null, err: null });
      if (doneAtStart > 0 && doneAtStart === applyRef.current.seq) setAppliedHold(null);
      if (dirtyMarkRef.current > markBefore)
        return attempt === 0 ? load(1) : (setStale(true), setLoading(false));
      setStale(false);
      setLoading(false);
    };
    void load(0).catch((e: unknown) => {
      if (!live) return;
      if (doneAtStart > 0 && doneAtStart === applyRef.current.seq && !applyRef.current.deadline)
        (setAppliedHold(null), setStale(true));
      setLoading(false);
      setSt((v) => ({ ...v, err: String(e) }));
    });
    return () => void (live = false);
  }, [target, page.schedule, tick]);

  useEffect(() => {
    loadedMarkRef.current = -1;
    quiet(0);
    if (!document) return;
    const deps = [A.feedDep.document(document), A.feedDep.receipts(document)];
    const mark = () => {
      dirtyMarkRef.current += 1;
      if (loadedMarkRef.current >= 0 && dirtyMarkRef.current > loadedMarkRef.current)
        setStale(true);
      if (applyRef.current.deadline) quiet();
    };
    const relevant = (f: A.FeedFact) => {
      if (!A.staleUnder({ seq: 0, deps }, f)) return false;
      if (f.event.kind !== "command") return true;
      if (f.event.state !== "succeeded") return false;
      const row = (commandTable as Readonly<Record<string, { effect: string }>>)[f.event.key];
      return row?.effect !== "Read";
    };
    const stop = feed.subscribe({ fact: (f) => void (relevant(f) && mark()), gap: mark });
    return () => (quiet(0), stop());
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
        const marks = [
          sample?.isTypeParameter && "(Type)",
          c.isCalculated && "· ƒ",
          c.isCombinedParameter && "· comb",
        ].filter(Boolean);
        return {
          key: `${c.columnNumber}`,
          label: [c.headerText || c.fieldName, ...marks].join(" "),
          unit,
          kind: numeric ? "number" : "text",
          width: i ? (numeric ? 140 : 152) : 156,
          pinned: !i,
        };
      }),
    [snap, data],
  );
  const terms = filter.split(",").flatMap((p) => (p.trim() ? [p.trim().toLowerCase()] : []));
  const visible = useMemo(
    () =>
      terms.length
        ? data.filter((r) => terms.some((t) => r.values.join(" ").toLowerCase().includes(t)))
        : data,
    [data, filter],
  );
  const typeReach = useMemo(() => {
    const map = new Map<string, Reach>();
    for (const t of snap?.types ?? [])
      if (t.uniqueId)
        map.set(t.uniqueId, {
          name: t.name || t.uniqueId,
          affectedCount: t.affectedCount ?? null,
          scheduleRows: 0,
          visibleRows: 0,
        });
    for (const [list, field] of [
      [data, "scheduleRows"],
      [visible, "visibleRows"],
    ] as const) {
      for (const r of list) {
        const seen = new Set<string>();
        for (const b of r.bindings) {
          const t = b.targets.length === 1 ? b.targets[0] : undefined;
          if (!t?.uniqueId || t.scope !== "type" || seen.has(t.uniqueId)) continue;
          seen.add(t.uniqueId);
          const cur = map.get(t.uniqueId) ?? {
            name: t.elementLabel || t.uniqueId,
            affectedCount: null,
            scheduleRows: 0,
            visibleRows: 0,
          };
          cur[field] += 1;
          map.set(t.uniqueId, cur);
        }
      }
    }
    return map;
  }, [snap, data, visible]);
  const names = useMemo(() => {
    const map = new Map<string, string>([...typeReach].map(([uid, info]) => [uid, info.name]));
    for (const r of data) {
      const rowName = r.values[0]?.trim() || `Row ${r.rowNumber}`;
      for (const b of r.bindings)
        for (const t of b.targets)
          if (t.uniqueId && !map.has(t.uniqueId))
            map.set(t.uniqueId, t.scope === "type" ? t.elementLabel || rowName : rowName);
    }
    return map;
  }, [data, typeReach]);
  const reachNote = (uid: string, param: string) => {
    const info = typeReach.get(uid);
    if (!info) return null;
    if (info.affectedCount != null) {
      const hidden = Math.max(0, info.affectedCount - info.visibleRows);
      return `Type parameter · ${param} on ${info.name}: changes all ${info.affectedCount} placed instances (${info.visibleRows} shown${hidden > 0 ? `, ${hidden} filtered out` : ""})`;
    }
    return `Type parameter · ${param} on ${info.name}: affects ${info.scheduleRows} schedule rows (total placed unknown)`;
  };
  const rows: GridRow[] = visible.map((row) => ({ id: `row:${row.rowNumber}`, row }));
  const table = useParameterWork<GridRow>(
    s.work,
    s,
    {
      rows,
      columns: cols,
      getRowId: (r) => r.id,
      nameOf: (id) => names.get(id) ?? null,
      bind: (r, c, i) => {
        const cell = scheduleCell(r.row, c, i);
        const obs = cell.observed;
        const k = targetKeyOf(obs);
        const heldVal = k && !s.work.doc?.targets[k]?.edit ? appliedHold?.[k] : undefined;
        if (heldVal !== undefined)
          return {
            ...cell,
            value: heldVal,
            pending: true,
            lockReason: `Applied (${heldVal || "blank"}) — reading back from Revit…`,
          };
        const lockReason =
          cell.lockReason ?? (!s.work.doc ? "Reading Parameter Values Work…" : undefined);
        const hint =
          obs?.scope === "type" && obs.uniqueId
            ? (reachNote(obs.uniqueId, obs.parameterName || c.label) ?? undefined)
            : undefined;
        return { ...cell, lockReason, ...(hint ? { hint } : {}) };
      },
    },
    "--pe.schedules.write",
    onApplied,
    onApplyStart,
  );
  const typeNotices = useMemo(() => {
    const notes: string[] = [];
    const seen = new Set<string>();
    const add = (uid: string, param: string) => {
      const k = `${uid}\0${param}`;
      const line = !seen.has(k) && reachNote(uid, param);
      if (line) {
        seen.add(k);
        notes.push(line);
      }
    };
    if (activeCell) {
      const b = activeCell.row.row.bindings.find(
        (x) => `${x.columnNumber}` === activeCell.column.key,
      );
      const t = b?.isEditable && b.targets.length === 1 ? b.targets[0] : undefined;
      if (t?.scope === "type" && t.uniqueId)
        add(t.uniqueId, t.parameterName || b?.parameterName || activeCell.column.label);
    }
    const held = s.work.doc?.targets ?? {};
    for (const r of visible)
      for (const b of r.bindings) {
        const t = b.targets.length === 1 ? b.targets[0] : undefined;
        const k = t?.scope === "type" ? targetKeyOf(t) : null;
        const e = k ? held[k] : undefined;
        if (e?.edit || e?.suggestion)
          add(t!.uniqueId!, t!.parameterName || b.parameterName || "Type parameter");
      }
    return notes;
  }, [activeCell, visible, s.work.doc, typeReach]);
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
            onPress={refresh}
          >
            {stale ? "Refresh · stale" : "Refresh"}
          </Button>
          <span className="font-mono text-small text-ink-2">{`${visible.length}/${data.length}`}</span>
        </div>
        {typeNotices.length > 0 ? (
          <div data-type-reach className="flex flex-col gap-0.5 text-small text-ink-2">
            {typeNotices.map((line) => (
              <span key={line}>{line}</span>
            ))}
          </div>
        ) : null}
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
            onActiveCellChange={setActiveCell}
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

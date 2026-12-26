import { useEffect, useRef, useState } from "react";
import { createFileRoute, redirect } from "@tanstack/react-router";
import * as A from "@pe/host-contracts/agent";
import { handle } from "@pe/host-contracts/agent/handle";
import { decode } from "@pe/host-contracts/agent/subject-ref";
import { HOST_RPC_DOCUMENT_KEY_HEADER } from "@pe/host-contracts/operation-types";
import * as G from "@pe/ui/grid";
import { Pane, Split } from "@pe/ui/pane";
import { Button, Empty, Input, press } from "@pe/ui/write";
import { peClient } from "#/host/pe-client";
import { cellWords } from "#/work/cell-words";
import { ReviewedCommandButton } from "#/work/command-button";
import {
  formatParameterValue,
  parameterValuesWorkSpec,
  parameterWrite,
  WorkPutBack,
  type ParameterPlan,
} from "#/work/parameter-work";
import { RecordedDecisions } from "#/work/recorded-decisions";
import { ReviewList, unreviewedNote } from "#/work/review-list";
import { useGridStaging } from "#/work/sheet";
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
type Target = Snap["rows"][number]["bindings"][number]["targets"][number];
type GridRow = { kind: "s"; id: string; row: Snap["rows"][number] } | { kind: "f"; id: string };
type Cat = { scheduleId: number; name: string };
const EMPTY = { cat: [] as Cat[], snap: null as Snap | null, err: null as string | null };
const canon = (t?: Target): A.CanonicalTarget | null => {
  if (!t?.uniqueId || (t.scope !== "type" && t.scope !== "instance")) return null;
  const ownerKind = t.scope === "type" ? "element-type" : "element";
  return { ownerKind, stableTargetId: t.uniqueId, parameterId: t.parameterId, scope: t.scope };
};
const valOf = (
  e: { value?: unknown; delete?: true } | null | undefined,
  base: string,
  du?: Parameters<typeof formatParameterValue>[1],
) => (e?.delete ? "" : e ? formatParameterValue(e.value, du) : base);
const readSched = async (key: string, target: A.ExecutionTarget, input = {}) => {
  const doc = target.kind === "document" ? encodeURIComponent(target.key) : null;
  const headers = doc ? { [HOST_RPC_DOCUMENT_KEY_HEADER]: doc } : undefined;
  const r = await peClient.response(A.scheduleReadingRoute, { body: { key, input } }, { headers });
  const j = await r.json();
  if (!r.ok) throw Error(j?.error?.message ?? j?.error ?? "Read failed");
  return j;
};
const lockOf = (b: Snap["rows"][number]["bindings"][number] | undefined, ro: string | null) => {
  if (ro || !b) return ro ?? "No binding";
  const t = b.targets.length === 1 ? b.targets[0] : undefined;
  if (!b.isEditable || b.blocker !== "None")
    return b.blockerReason ?? t?.readOnlyReason ?? b.blocker;
  if (!t || !canon(t)) return b.hasMixedValues ? "Mixed values" : "No owner";
  return t.isReadOnly || t.readOnlyReason ? (t.readOnlyReason ?? "Read-only") : null;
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
  const staging = useGridStaging(s.onWorkOutcome, s.say);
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
  const targets = s.work.doc?.targets ?? {};
  const visibleKeys = [
    ...new Set(
      visible.flatMap((r) =>
        r.bindings.flatMap((b) => {
          const c =
            cols.some((col) => col.key === String(b.columnNumber)) && b.targets.length === 1
              ? canon(b.targets[0])
              : null;
          const k = c ? A.canonicalTargetKey(c) : "";
          return k && targets[k] ? [k] : [];
        }),
      ),
    ),
  ];
  const visTargets = visibleKeys.filter((k) => targets[k]?.edit);
  const scope = { targets: Object.fromEntries(visibleKeys.map((k) => [k, targets[k]])) };
  const excluded =
    Object.values(targets).filter((e) => e.edit != null || e.suggestion).length -
    visibleKeys.filter((k) => targets[k]?.edit || targets[k]?.suggestion).length;
  const words = cellWords(A.PARAMETER_VALUES_ROUTE);
  const cellOf = (row: GridRow, col: string): [G.GridCellData, A.CellWrite["target"]?, Target?] => {
    if (row.kind === "f") {
      if (col === cols[0]?.key) return [{ value: "Firm · Design friction", editable: false }];
      if (col !== setCol) return [{ value: "", editable: false }];
      const raw = sw.doc?.basis?.rawContent;
      const value = valOf(firmEdit, raw ? `${JSON.parse(raw).designFriction ?? ""}` : "");
      const ro = s.readOnly ?? undefined;
      return [{ value, stagedBy: firmEdit?.by, editable: !ro, lockReason: ro }, FIRM_TGT];
    }
    const n = Number(col);
    const b = row.row.bindings.find((x) => x.columnNumber === n);
    const t = b?.targets.length === 1 ? b.targets[0] : undefined;
    const c = canon(t);
    const edit = c ? targets[A.canonicalTargetKey(c)]?.edit : undefined;
    const lock = lockOf(b, s.readOnly);
    const idx = snap?.columns.findIndex((x) => x.columnNumber === n) ?? -1;
    const value = valOf(
      edit,
      b?.displayValue ?? row.row.values[idx] ?? "",
      b?.displayUnit ?? t?.displayUnit,
    );
    const tgt = !lock && c ? ({ at: "parameter", canonical: c } as const) : undefined;
    return [{ value, stagedBy: edit?.by, editable: !lock, lockReason: lock ?? undefined }, tgt, t];
  };

  const onCommit = async (edits: readonly G.GridCellEdit[]) => {
    const sent = edits.flatMap((edit) => {
      const row = rows.find((r) => r.id === edit.rowId);
      const [, tgt, obs] = row ? cellOf(row, edit.columnKey) : [];
      return tgt ? [{ edit, write: parameterWrite(tgt, edit, obs) }] : [];
    });
    await staging.stage(s.work, sent, `Edit ${sent.length}`);
  };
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
  const presentPlan = (raw: unknown) => {
    const { writes: ws = [], before: bs = [], types: ts = [] } = raw as ParameterPlan;
    const n = (ts ?? []).reduce((a, t) => a + (t.affectedCount ?? 0), 0);
    const head = `${ws.length} ${ws.length === 1 ? "write" : "writes"}${n ? ` affecting ${n} placed elements` : ""}`;
    return {
      sentence: [unreviewedNote(scope), head, excluded > 0 && `${excluded} unrelated excluded`]
        .filter(Boolean)
        .join(" · "),
      rows: [
        ...ws.map(
          (w, i) =>
            `${w.parameter}: ${bs[i]?.displayValue ?? bs[i]?.rawValue ?? "unset"} → ${
              w.clear
                ? "cleared"
                : w.unit
                  ? formatParameterValue(
                      { value: String(w.value), unit: w.unit },
                      bs[i]?.displayUnit,
                    )
                  : `${w.value ?? ""}`
            }`,
        ),
        ...(ts ?? []).map(
          (t) => `${t.name ?? t.uniqueId} (type): affects ${t.affectedCount ?? "?"} placed`,
        ),
        ...(firmEdit ? [`Firm ${PTR}: ${formatParameterValue(firmEdit.value)}`] : []),
      ],
    };
  };
  const err = s.notice ?? st.err ?? s.work.error ?? sw.error;
  const empty = !target ? "No document" : !snap ? "No schedule" : rows.length ? null : "No matches";
  const cur = ([, k]: readonly string[]) => (k ? targets[k]?.observed?.displayValue : undefined);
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
            columns={cols}
            rows={rows}
            getRowId={(r) => r.id}
            getCell={(r, c) => cellOf(r, c.key)[0]}
            onCommit={onCommit}
            onUndo={() => void press("--pe.work.undo", "human")}
            onRefusal={staging.onRefusal}
            onActiveRowChange={setActiveRow}
            refusal={staging.refusal}
            rowAttrs={(r) => ({ "data-row-kind": r.kind === "f" ? "setting" : "schedule" })}
          />
        )}
      </div>
    </Pane>
  );
  const end = (
    <Pane id="evidence" title="Review & evidence" scroll="auto">
      <ReviewList
        work={s.work}
        scope={scope}
        words={words}
        current={cur}
        readOnly={s.readOnly}
        onOutcome={s.onWorkOutcome}
      />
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
    words,
    status: { says: err, blocked: Boolean(err) },
    verbs: [
      <ReviewedCommandButton
        key="w"
        name="--pe.schedules.write"
        command={handle("sheet.apply")}
        label="Write to Revit"
        target={target}
        work={s.work}
        refusal={
          s.writeRefusal ??
          unreviewedNote(scope) ??
          unreviewedNote(firmScope, " in Firm settings") ??
          (!visTargets.length ? "Nothing staged in view" : null)
        }
        prepare={async () => ({
          work: { key: s.work.key, revision: s.work.revision },
          targets: visTargets,
          ...(firmEdit && sw.key && sw.revision !== undefined
            ? { settings: { work: { key: sw.key, revision: sw.revision }, fields: [PTR] } }
            : {}),
        })}
        present={presentPlan}
        onDone={bump}
      />,
      <WorkPutBack
        key="p"
        work={s.work}
        target={target}
        readOnly={s.readOnly}
        empty="No written values."
        typeReach="Type: all placed."
        onDone={bump}
      />,
    ],
    panes: <Split id="s" axis="row" sized={{ side: "end", px: 340 }} start={start} end={end} />,
  };
}

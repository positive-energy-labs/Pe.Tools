import { useEffect, useRef, useState } from "react";
import { createFileRoute, redirect } from "@tanstack/react-router";
import * as A from "@pe/host-contracts/agent";
import { handle } from "@pe/host-contracts/agent/handle";
import { decode } from "@pe/host-contracts/agent/subject-ref";
import { HOST_RPC_DOCUMENT_KEY_HEADER } from "@pe/host-contracts/operation-types";
import type { Written, WrittenCell } from "@pe/host-contracts/put-back";
import * as G from "@pe/ui/grid";
import { Pane, Split } from "@pe/ui/pane";
import { Button, Empty, Input, press } from "@pe/ui/write";
import { PutBack } from "@pe/web-kernel/put-back";
import { peClient } from "#/host/pe-client";
import { cellWords } from "#/work/cell-words";
import { ReviewedCommandButton } from "#/work/command-button";
import { RecordedDecisions } from "#/work/recorded-decisions";
import { ReviewList, unreviewedNote } from "#/work/review-list";
import { stageGridEdits } from "#/work/sheet";
import { sendOnce, useCommand } from "#/work/use-command";
import { WorkRoute, type WorkSurface, type WorkView } from "#/work/work-route";

const PTR = "/designFriction";
const FIRM_TGT = { at: "setting", tier: "firm", owner: "ducts", path: ["designFriction"] } as const;
const works = {
  settings: {
    route: "settings" as const,
    schema: A.settingsRouteState.schema,
    restoreLabel: "Restore Settings",
    bind: () => ({ file: { home: "firm" as const, path: "Settings/ducts.json" } }),
  },
};
type Snap = ReturnType<typeof A.scheduleGridSnapshotSchema.parse>;
type Target = Snap["rows"][number]["bindings"][number]["targets"][number];
type GridRow = { kind: "s"; id: string; row: Snap["rows"][number] } | { kind: "f"; id: string };
type Cat = { scheduleId: number; name: string };
type Plan = {
  writes?: { parameter: string; value: unknown; clear?: boolean }[];
  before?: Target[];
  types?: { uniqueId: string; name?: string | null; affectedCount?: number | null }[] | null;
};
const EMPTY = { cat: [] as Cat[], snap: null as Snap | null, err: null as string | null };
const UNIT_RE = /^autodesk\.unit\.unit:([^-]+)-[\d.]+$/;
const canon = (t?: Target): A.CanonicalTarget | null => {
  if (!t?.uniqueId || (t.scope !== "type" && t.scope !== "instance")) return null;
  const ownerKind = t.scope === "type" ? "element-type" : "element";
  return { ownerKind, stableTargetId: t.uniqueId, parameterId: t.parameterId, scope: t.scope };
};
const show = (v: unknown): string => {
  if (typeof v === "string") return v;
  const o = v && typeof v === "object" ? (v as Record<string, unknown>) : null;
  if (typeof o?.display === "string") return o.display;
  if (typeof o?.value !== "string") return v === undefined ? "" : JSON.stringify(v);
  return typeof o.unit === "string" ? `${o.value} ${o.unit.replace(UNIT_RE, "$1")}` : o.value;
};
const valOf = (e: { value?: unknown; delete?: true } | null | undefined, base: string) =>
  e?.delete ? "" : e ? show(e.value) : base;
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
  if (!b.isEditable || b.blocker !== "None") return t?.readOnlyReason ?? b.blocker;
  if (!t || !canon(t)) return b.hasMixedValues ? "Mixed values" : "No owner";
  return t.isReadOnly || t.readOnlyReason ? (t.readOnlyReason ?? "Read-only") : null;
};

export const Route = createFileRoute("/sheet")({
  beforeLoad: ({ location: l }) => {
    throw redirect({ to: "/schedules", search: l.search as never, replace: true });
  },
  component: SheetRoute,
});

export function SheetRoute() {
  const work = {
    route: A.PARAMETER_VALUES_ROUTE,
    schema: A.parameterValuesDocSchema,
    restoreLabel: "Restore Sheet",
    bind: (_p: unknown, d: A.DocumentKey | null) => (d ? A.parameterValuesWork(d) : null),
  };
  return <WorkRoute route="schedules" work={work} works={works} screen={useSheetScreen} />;
}

function useSheetScreen(
  s: WorkSurface<"schedules", typeof A.parameterValuesDocSchema, typeof works>,
): WorkView {
  const { page, patch, target, document } = s.place;
  const gridRef = useRef<G.GridHandle>(null);
  const cmd = useCommand();
  const [st, setSt] = useState(EMPTY);
  const [filter, setFilter] = useState("");
  const [showFirm, setShowFirm] = useState(false);
  const [tick, setTick] = useState(0);
  const [refusal, setRefusal] = useState<G.GridRefusal | null>(null);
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
  const firmEdit = sw.doc?.fields?.[PTR]?.edit ?? null;
  const firmOn = showFirm || firmEdit !== null;
  const setCol = `${data[0]?.bindings.find((b) => b.isEditable)?.columnNumber ?? cols[1]?.key ?? ""}`;
  const rows: GridRow[] = [
    ...visible.map((row) => ({ kind: "s" as const, id: `row:${row.rowNumber}`, row })),
    ...(firmOn ? [{ kind: "f" as const, id: `setting:${PTR}` }] : []),
  ];
  const targets = s.work.doc?.targets ?? {};
  const visKeys = new Set<string>();
  for (const r of visible)
    for (const b of r.bindings) {
      const c = b.targets.length === 1 ? canon(b.targets[0]) : null;
      const k = c ? A.canonicalTargetKey(c) : "";
      if (k && targets[k]?.edit) visKeys.add(k);
    }
  const visTargets = [...visKeys];
  const excluded = Object.values(targets).filter((e) => e.edit != null).length - visTargets.length;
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
    const value = valOf(edit, b?.displayValue ?? row.row.values[idx] ?? "");
    const tgt = !lock && c ? ({ at: "parameter", canonical: c } as const) : undefined;
    return [{ value, stagedBy: edit?.by, editable: !lock, lockReason: lock ?? undefined }, tgt, t];
  };

  const onCommit = async (edits: readonly G.GridCellEdit[]) => {
    const sent = edits.flatMap((edit) => {
      const row = rows.find((r) => r.id === edit.rowId);
      const [, tgt, obs] = row ? cellOf(row, edit.columnKey) : [];
      if (!tgt) return [];
      const x = tgt.at === "parameter" && obs ? { observed: obs } : {};
      const w: A.CellWrite =
        edit.intent === "drop-draft"
          ? { target: tgt, drop: true }
          : edit.intent === "clear"
            ? { target: tgt, clear: true, ...x }
            : { target: tgt, text: edit.value, ...x };
      return [{ edit, write: w }];
    });
    if (!sent.length) return;
    setRefusal(
      G.gridRefusalOf(await stageGridEdits(s.work, sent, `Edit ${sent.length}`, s.onWorkOutcome)),
    );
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
    const { writes: ws = [], before: bs = [], types: ts = [] } = raw as Plan;
    const n = (ts ?? []).reduce((a, t) => a + (t.affectedCount ?? 0), 0);
    const head = `${ws.length} ${ws.length === 1 ? "write" : "writes"}${n ? ` affecting ${n} placed elements` : ""}`;
    const excl = excluded > 0 && `${excluded} unrelated excluded`;
    const sentence = [unreviewedNote(s.work.doc), head, excl].filter(Boolean).join(" · ");
    const diff = (w: NonNullable<Plan["writes"]>[number], i: number) =>
      `${w.parameter}: ${bs[i]?.displayValue ?? bs[i]?.rawValue ?? "unset"} → ${w.clear ? "cleared" : `${w.value ?? ""}`}`;
    const reach = (t: NonNullable<Plan["types"]>[number]) =>
      `${t.name ?? t.uniqueId} (type): affects ${t.affectedCount ?? "?"} placed`;
    const firm = firmEdit ? [`Firm ${PTR}: ${show(firmEdit.value)}`] : [];
    return { sentence, rows: [...ws.map(diff), ...(ts ?? []).map(reach), ...firm] };
  };
  const runPutBack = async ({ receipt, value }: Written<WrittenCell>) => {
    const { uniqueId, parameterId } = value.wrote;
    const rung = { value: { values: [{ receipt, uniqueId, parameterId }] } };
    const pb = (s.work.doc?.putBack ?? {}) as never;
    const stg = await s.work.apply(A.cellPatches([], "putBack", pb, { kind: "set", rung }), {
      label: "Put back",
    });
    if (!stg.ok) return { kind: "error" as const, text: stg.error };
    const pl = await cmd.plan(handle("sheet.put-back"), target!, {
      work: { key: s.work.key, revision: stg.revision },
    });
    const o = pl.kind === "done" ? await cmd.apply() : pl;
    bump();
    if (o.kind !== "done")
      return o.kind === "failed"
        ? { kind: "refused" as const, text: o.error }
        : { kind: "advisory" as const, text: "Still running." };
    const ans = (o.result as { results?: { putBack: boolean; reason?: string | null }[] })
      .results?.[0];
    const back = value.was.displayValue ?? value.was.rawValue ?? "prior";
    return !ans || ans.putBack
      ? { kind: "ok" as const, text: `Put back to ${back}.` }
      : { kind: "refused" as const, text: ans.reason ?? "Value changed in Revit." };
  };
  const err = s.notice ?? st.err ?? s.work.error ?? sw.error;
  const empty = !target ? "No document" : !snap ? "No schedule" : rows.length ? null : "No matches";
  const cur = ([, k]: readonly string[]) => (k ? targets[k]?.observed?.displayValue : undefined);
  const prep = async () => ({
    work: { key: s.work.key, revision: s.work.revision },
    targets: visTargets,
    ...(firmEdit && sw.key && sw.revision !== undefined
      ? { settings: { work: { key: sw.key, revision: sw.revision }, fields: [PTR] } }
      : {}),
  });
  const listW = async () => {
    const o = await sendOnce("sheet.written", target!, {});
    if (o.kind !== "done") throw Error(o.kind === "failed" ? o.error : "Read timed out");
    return (o.result as { values: Written<WrittenCell>[] }).values;
  };
  const writeBtn = (
    <ReviewedCommandButton
      key="w"
      name="--pe.schedules.write"
      command={handle("sheet.apply")}
      label="Write to Revit"
      target={target}
      work={s.work}
      refusal={s.writeRefusal ?? (!visTargets.length ? "Nothing staged in view" : null)}
      prepare={prep}
      present={presentPlan}
      onDone={bump}
    />
  );
  const reachW = ({ wrote: w }: WrittenCell) => (w.scope === "type" ? "Type: all placed." : null);
  const putBtn = target && !s.readOnly && (
    <PutBack key="p" empty="No written values." reach={reachW} list={listW} putBack={runPutBack} />
  );
  const onF = (e: React.ChangeEvent<HTMLInputElement>) => setFilter(e.target.value);
  const flipF = () => setShowFirm((v) => !v);
  const onSel = (e: React.ChangeEvent<HTMLSelectElement>) =>
    void patch({ schedule: e.target.value });
  const schedVal = pick(cat) ? `${pick(cat)!.scheduleId}` : "";
  const start = (
    <Pane id="sheet" title="Sheet">
      <div className="flex min-h-0 flex-1 flex-col gap-gutter p-gutter">
        <div className="flex flex-wrap items-center gap-2">
          <select aria-label="Schedule" value={schedVal} onChange={onSel}>
            {cat.map(({ scheduleId: id, name }) => (
              <option key={id} value={`${id}`}>
                {name}
              </option>
            ))}
          </select>
          <Input aria-label="Filter rows" value={filter} onChange={onF} />
          <Button kind="quiet" label="Firm setting" pressed={firmOn} onPress={flipF} />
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
            onRefusal={(n) => (setRefusal(n), s.say(n.reason))}
            onActiveRowChange={setActiveRow}
            refusal={refusal}
            rowAttrs={(r) => ({ "data-row-kind": r.kind === "f" ? "setting" : "schedule" })}
          />
        )}
      </div>
    </Pane>
  );
  const { work, readOnly, onWorkOutcome: onOutcome } = s;
  const onReturnToCell = (c: A.CellAnchor) => void gridRef.current?.restoreSelection(c);
  const end = (
    <Pane id="evidence" title="Review & evidence" scroll="auto">
      <ReviewList {...{ work, words, current: cur, readOnly, onOutcome }} />
      {target && document && (
        <RecordedDecisions key={document} {...{ target, cellAnchorOf: anchorOf, onReturnToCell }} />
      )}
    </Pane>
  );
  return {
    words,
    status: { says: err, blocked: Boolean(err) },
    verbs: putBtn ? [writeBtn, putBtn] : [writeBtn],
    panes: <Split id="s" axis="row" sized={{ side: "end", px: 340 }} start={start} end={end} />,
  };
}

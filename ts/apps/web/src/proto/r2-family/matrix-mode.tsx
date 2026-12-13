/**
 * Mode 2: Matrix (Neon A).
 * Full all-types `@pe/ui/grid` spreadsheet (`78 × 8` for HCB, `86 × 13` for CAP, or real captured
 * Revit params × types in Live mode) with `fx` formula, `⚡` connector-wired, `inst` instance,
 * and `CITED / DERIVED / ESTIMATED / UNGROUNDED` provenance markers + click-to-jump to Proof Sheet.
 */
import { useMemo, useState } from "react";
import { Grid, type GridColumn, type GridRefusal } from "@pe/ui/grid";
import { Pane } from "@pe/ui/pane";
import { Chip, Empty } from "@pe/ui/write";
import { ProvKey, ProvMark, acceptParamEdit } from "./marks";
import { cellKey, roleOf, type ParamRole } from "./model";
import { useStudio } from "./store";

const ROLE_FILTERS: readonly { readonly id: "all" | ParamRole; readonly label: string }[] = [
  { id: "all", label: "All" },
  { id: "dimensions", label: "Dims" },
  { id: "connectors", label: "Conn" },
  { id: "electrical", label: "Elec" },
  { id: "toggles", label: "Toggles" },
  { id: "clearances", label: "Clear" },
  { id: "mechanical", label: "Mech" },
  { id: "identity", label: "ID" },
];

export function MatrixMode() {
  const s = useStudio();
  const { spec } = s;
  const [search, setSearch] = useState("");
  const [roleFilter, setRoleFilter] = useState<"all" | ParamRole>("all");
  const [refusal, setRefusal] = useState<GridRefusal | null>(null);

  const allParams = useMemo(() => Object.keys(spec.parameters), [spec.parameters]);

  const visibleParams = useMemo(() => {
    const q = search.trim().toLowerCase();
    return allParams.filter((name) => {
      const def = spec.parameters[name]!;
      const uses = s.uses.get(name) ?? [];
      if (roleFilter !== "all" && roleOf(name, def, uses) !== roleFilter) return false;
      if (!q) return true;
      const ev = s.evidence(name);
      return (
        name.toLowerCase().includes(q) ||
        (def.tooltip?.toLowerCase().includes(q) ?? false) ||
        (def.formula?.toLowerCase().includes(q) ?? false) ||
        ev.basis.toLowerCase().includes(q)
      );
    });
  }, [allParams, roleFilter, s, search, spec.parameters]);

  const provenanceCounts = useMemo(() => {
    let cited = 0;
    let derived = 0;
    let estimated = 0;
    let ungrounded = 0;
    for (const p of allParams) {
      const k = s.evidence(p).kind;
      if (k === "cited") cited++;
      else if (k === "derived") derived++;
      else if (k === "estimated") estimated++;
      else ungrounded++;
    }
    return { cited, derived, estimated, ungrounded };
  }, [allParams, s]);

  const columns = useMemo<readonly GridColumn<string>[]>(
    () => [
      {
        key: "__param",
        label: `Parameter (${visibleParams.length} / ${allParams.length})`,
        width: 248,
        pinned: true,
        editable: false,
      },
      {
        key: "__prov",
        label: "Provenance",
        width: 118,
        pinned: true,
        editable: false,
      },
      ...s.types.map((t) => ({
        key: t,
        label: t,
        width: t.length > 14 ? 148 : 102,
        kind: "number" as const,
        editable: true,
      })),
    ],
    [allParams.length, s.types, visibleParams.length],
  );

  const landed = useMemo(
    () => (s.matrixJump ? { rowId: s.matrixJump.param, columnKey: s.matrixJump.type } : null),
    [s.matrixJump],
  );

  const activeParam =
    s.selectedParam && s.selectedParam in spec.parameters
      ? s.selectedParam
      : (visibleParams[0] ?? null);
  const activeDef = activeParam ? spec.parameters[activeParam] : undefined;
  const activeUses = activeParam ? (s.uses.get(activeParam) ?? []) : [];
  const activeEv = activeParam ? s.evidence(activeParam) : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col p-gutter">
      <Pane
        id="r2f-matrix-pane"
        title={`${spec.family.name} · ${allParams.length} params × ${s.types.length} types`}
        body="flush"
        scroll="clip"
        actions={
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="inline-flex items-center gap-1 font-mono text-small">
              <Chip tone="done">{provenanceCounts.cited} cited</Chip>
              <Chip>{provenanceCounts.derived} fx</Chip>
              <Chip dashed tone="caution">
                {provenanceCounts.estimated} est
              </Chip>
              <Chip tone={provenanceCounts.ungrounded ? "alarm" : undefined}>
                {provenanceCounts.ungrounded} ungrounded
              </Chip>
            </span>
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter params…"
              aria-label="Filter family parameters"
              data-control
              className="w-40"
            />
            <div className="flex items-center gap-0.5">
              {ROLE_FILTERS.map((rf) => (
                <button
                  key={rf.id}
                  type="button"
                  aria-pressed={roleFilter === rf.id}
                  onClick={() => setRoleFilter(rf.id)}
                  className="r2f-pill-btn"
                >
                  {rf.label}
                </button>
              ))}
            </div>
          </div>
        }
      >
        <div className="min-h-0 flex-1">
          <Grid
            columns={columns}
            rows={visibleParams}
            getRowId={(r) => r}
            landed={landed}
            refusal={refusal}
            height="100%"
            ariaLabel={`${spec.family.name} all-types parameter matrix`}
            onActiveCellChange={(cell) => {
              if (!cell) return;
              s.setSelectedParam(cell.row);
              if (cell.column.key !== "__param" && cell.column.key !== "__prov") {
                s.setActiveType(cell.column.key);
              }
            }}
            onCommit={(edits) => {
              setRefusal(null);
              for (const edit of edits) {
                const def = spec.parameters[edit.rowId];
                const check = acceptParamEdit(edit.rowId, def, edit.value);
                if ("refusal" in check) {
                  setRefusal({
                    id: Date.now(),
                    rowId: edit.rowId,
                    columnKey: edit.columnKey,
                    text: edit.value,
                    reason: check.refusal,
                  });
                  return;
                }
                s.stage(edit.columnKey, edit.rowId, check.value, "human");
              }
            }}
            getCell={(param, col) => {
              const def = spec.parameters[param];
              const uses = s.uses.get(param) ?? [];
              const connUses = uses.filter((u) => u.kind === "connector");
              if (col.key === "__param") {
                return {
                  value: param,
                  editable: false,
                  hint: [
                    def?.shared
                      ? `Shared (${def.sharedGuid?.slice(0, 8) ?? "GUID"})`
                      : "Family param",
                    def?.isInstance ? "Instance" : "Type",
                    def?.formula ? `fx: ${def.formula}` : null,
                    def?.tooltip,
                  ]
                    .filter(Boolean)
                    .join(" · "),
                  trail: (
                    <span className="inline-flex items-center gap-0.5">
                      {def?.formula && <Chip>fx</Chip>}
                      {def?.isInstance && <Chip>inst</Chip>}
                      {connUses.length > 0 && (
                        <Chip
                          tone="pea"
                          hint={`Wired to connectors: ${connUses.map((u) => `${u.id} (${u.role})`).join(", ")}`}
                        >
                          ⚡{connUses.length}
                        </Chip>
                      )}
                    </span>
                  ),
                };
              }
              if (col.key === "__prov") {
                const ev = s.evidence(param, s.activeType);
                return {
                  value: "",
                  editable: false,
                  trail: (
                    <ProvMark
                      e={ev}
                      onClick={
                        ev.page
                          ? () =>
                              s.jumpToProof({
                                page: ev.page,
                                tableId: ev.table,
                                letter: ev.letter,
                                param,
                              })
                          : undefined
                      }
                    />
                  ),
                };
              }
              const stagedEdit = s.staged.get(cellKey(col.key, param));
              const ev = s.evidence(param, col.key);
              return {
                value: s.text(param, col.key),
                stagedBy: stagedEdit?.by,
                editable: !def?.formula,
                hint: def?.formula ? `Formula: ${def.formula}` : ev.basis,
              };
            }}
            empty={
              <Empty story="filter" exit="Clear the search filter or switch role back to All.">
                No parameters match “{search || roleFilter}”.
              </Empty>
            }
          />
        </div>

        {/* Fixed bottom formula & provenance bar */}
        <footer
          data-ground="recess"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-line px-gutter py-1 text-small"
        >
          {activeParam && activeDef ? (
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
              <span className="font-mono font-strong">{activeParam}</span>
              <span className="font-mono text-ink-2">[{s.activeType}]</span>
              {activeDef.formula && (
                <span className="truncate font-mono text-ink-2">fx = {activeDef.formula}</span>
              )}
              {activeUses.length > 0 && (
                <span className="font-mono text-ink-2">
                  →{" "}
                  {activeUses
                    .map((u) => `${u.kind}:${u.id}`)
                    .slice(0, 3)
                    .join(", ")}
                </span>
              )}
              {activeEv && <span className="truncate text-ink-2">· {activeEv.basis}</span>}
            </div>
          ) : (
            <span className="text-ink-2">
              Select any cell to inspect formula, connector wiring, and provenance.
            </span>
          )}
          <ProvKey />
        </footer>
      </Pane>
    </div>
  );
}

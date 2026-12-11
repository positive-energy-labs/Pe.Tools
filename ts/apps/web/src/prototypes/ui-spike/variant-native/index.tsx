/**
 * Variant B: owned Chromium 158+ platform. `popover="auto"` with CSS anchor positioning, nested
 * popovers, `@starting-style` + `transition-behavior: allow-discrete` for entry and exit, a
 * `<dialog closedby="any">` drawer, and hand-built slider, menu and reorder. No UI library.
 */
import "./native.css";
import { useMemo, useRef, useState } from "react";
import {
  COLUMNS,
  COL_INDEX,
  FAMILIES,
  filterRows,
  INITIAL_RULES,
  PINNED,
  SYSTEMS,
  useWorkState,
  work,
  type Family,
  type Filter,
  type System,
} from "../shared-work";
import { SpikeFrame, type Variant } from "../shell";
import { CascadingMenu, Picker, RangeSlider, ReorderList } from "./controls";
import { NativeGrid } from "./grid";

export default function VariantNative({ onVariant }: { onVariant: (v: Variant) => void }) {
  const s = useWorkState();
  const [filter, setFilter] = useState<Filter>({ system: null, family: null });
  const rows = useMemo(() => filterRows(s.rows, filter), [s.rows, filter]);
  return (
    <SpikeFrame
      variant="native"
      onVariant={onVariant}
      controls={<Controls filter={filter} onFilter={setFilter} />}
      settings={<SettingsPane />}
      grid={<NativeGrid rows={rows} />}
    />
  );
}

/* ----------------------------------------------------------- controls */

const PICK_OPTIONS = [
  ...SYSTEMS.map((sys) => ({ value: `system:${sys}`, label: sys, group: "Systems" })),
  ...FAMILIES.map((fam) => ({ value: `family:${fam}`, label: fam, group: "Families" })),
];

function Controls({ filter, onFilter }: { filter: Filter; onFilter: (f: Filter) => void }) {
  const value = filter.system
    ? `system:${filter.system}`
    : filter.family
      ? `family:${filter.family}`
      : null;
  return (
    <>
      <Picker
        id="nat-pick"
        options={PICK_OPTIONS}
        value={value}
        placeholder="Filter system or family…"
        onChange={(next) => {
          const [kind, name] = (next ?? "").split(":");
          onFilter({
            system: kind === "system" ? (name as System) : null,
            family: kind === "family" ? (name as Family) : null,
          });
        }}
      />
      <TuneDrawer />
      <WriteToRevit />
    </>
  );
}

/* ----------------------------------------- settings pane + nested popover */

function SettingsPane() {
  const s = useWorkState();
  const [priority, setPriority] = useState("High");
  return (
    <>
      <div className="spike-pane-head">
        <h2>Rules</h2>
        <span className="spike-empty">Scroll this pane while the popover is open.</span>
      </div>
      <div className="spike-pane-scroll" data-settings-scroll>
        <p>
          <b>{INITIAL_RULES.length} rules</b> check every staged value before Synchronize. A rule
          that fails holds its cell with an alarm; nothing is written until a person releases the
          act.
        </p>
        <button
          type="button"
          className="spike-btn nat-anchor-cfg"
          popoverTarget="nat-cfg"
          data-configure
        >
          Configure Rules
        </button>
        <div
          id="nat-cfg"
          popover="auto"
          role="dialog"
          aria-labelledby="nat-cfg-title"
          className="nat-pop nat-pop-dialog nat-pop-cfg"
          data-configure-pop
        >
          <h3 id="nat-cfg-title" className="spike-pop-title">
            Configure rules
          </h3>
          <p className="spike-pop-desc">Priority decides which rule's alarm shows first.</p>
          <div className="spike-select-row">
            <span>Priority</span>
            <button
              type="button"
              className="spike-btn nat-anchor-priority"
              popoverTarget="nat-priority"
              aria-haspopup="listbox"
              data-priority-trigger
            >
              {priority} <span aria-hidden>▾</span>
            </button>
            <div
              id="nat-priority"
              popover="auto"
              role="listbox"
              aria-label="Priority"
              className="nat-pop nat-pop-list nat-pop-priority"
              data-priority-pop
            >
              <ul className="spike-list">
                {["High", "Normal", "Low"].map((p) => (
                  <li
                    key={p}
                    role="option"
                    aria-selected={p === priority}
                    tabIndex={0}
                    className="spike-option"
                    onClick={(e) => (
                      setPriority(p),
                      e.currentTarget.closest<HTMLElement>("[popover]")?.hidePopover()
                    )}
                    onKeyDown={(e) =>
                      e.key === "Enter" &&
                      (setPriority(p),
                      e.currentTarget.closest<HTMLElement>("[popover]")?.hidePopover())
                    }
                  >
                    {p}
                  </li>
                ))}
              </ul>
            </div>
          </div>
          <p className="spike-pop-desc">Applies to pinned subjects:</p>
          <div className="spike-chips">
            {PINNED.slice(0, 6).map((i) => {
              const row = s.rows[i]!;
              return (
                <button
                  key={row.id}
                  type="button"
                  className="spike-chip"
                  data-subject={row.id}
                  data-chip={row.id}
                >
                  {row.cells[0]!.work}
                </button>
              );
            })}
          </div>
          <div className="spike-row-actions">
            <button
              type="button"
              className="spike-btn"
              popoverTarget="nat-cfg"
              popoverTargetAction="hide"
            >
              Done
            </button>
          </div>
        </div>
        {INITIAL_RULES.map((rule, i) => (
          <p key={rule.id}>
            <b>Rule {i + 1}.</b> {rule.text}. Values outside the band stay staged with an alarm
            until the person edits them or releases Synchronize; Pea may propose a fix but never
            writes past the hold.
          </p>
        ))}
        <p>
          <b>Drift.</b> When Revit moves under a staged edit, the cell shows what Revit has beside
          what Work holds. Work keeps the person's value; the alarm clears when they choose.
        </p>
      </div>
    </>
  );
}

/* ---------------------------------------------------------------- drawer */

function TuneDrawer() {
  const dialog = useRef<HTMLDialogElement>(null);
  const [band, setBand] = useState<[number, number]>([600, 1400]);
  const [committed, setCommitted] = useState<[number, number]>([600, 1400]);
  const [order, setOrder] = useState(INITIAL_RULES.map((r) => r.id));
  const [assigned, setAssigned] = useState<string | null>(null);
  return (
    <>
      <button
        type="button"
        className="spike-btn"
        data-drawer-trigger
        onClick={() => dialog.current?.showModal()}
      >
        Tune rules
      </button>
      {/* `closedby` is newer than React's typings; set once on mount. Escape and an outside press close it. */}
      <dialog
        ref={(el) => {
          dialog.current = el;
          el?.setAttribute("closedby", "any");
        }}
        className="nat-drawer"
        aria-labelledby="nat-drawer-title"
        data-drawer
      >
        <h2 id="nat-drawer-title" className="spike-pop-title">
          Tune rules
        </h2>
        <p className="spike-pop-desc">Velocity band, system assignment, rule priority.</p>

        <section className="spike-drawer-section">
          <h3>Velocity band (fpm)</h3>
          <div className="spike-range-read">
            <span>
              live <b>{band[0]}</b>–<b>{band[1]}</b>
            </span>
            <span>
              committed {committed[0]}–{committed[1]}
            </span>
          </div>
          <RangeSlider
            value={band}
            min={200}
            max={2400}
            step={25}
            onChange={setBand}
            onCommit={setCommitted}
            label="Velocity band"
          />
        </section>

        <section className="spike-drawer-section">
          <h3>Actions</h3>
          <CascadingMenu
            id="nat-actions"
            onAction={setAssigned}
            entries={[
              { value: "recheck", label: "Re-check all rules" },
              { value: "clear-alarms", label: "Clear alarms" },
              {
                value: "assign",
                label: "Assign system",
                children: (["Supply", "Return", "Exhaust"] as const).map((sys) => ({
                  value: `assign:${sys}`,
                  label: sys,
                })),
              },
            ]}
          >
            Action menu ▾
          </CascadingMenu>
          {assigned ? <p className="spike-pop-desc">Last action: {assigned}</p> : null}
        </section>

        <section className="spike-drawer-section">
          <h3>Rule priority (drag, or Space + arrows)</h3>
          <ReorderList
            order={order}
            onOrder={setOrder}
            label="Rule priority"
            render={(id, rank) => (
              <>
                <span className="spike-grip" aria-hidden>
                  ⋮⋮
                </span>
                <span>{INITIAL_RULES.find((r) => r.id === id)!.text}</span>
                <span className="spike-rank">{rank}</span>
              </>
            )}
          />
        </section>

        <div className="spike-row-actions nat-drawer-foot">
          <button type="button" className="spike-btn" onClick={() => dialog.current?.close()}>
            Close
          </button>
        </div>
      </dialog>
    </>
  );
}

/* --------------------------------------------- reviewed command popover */

function WriteToRevit() {
  const s = useWorkState();
  const patches = work.stagedPatches();
  return (
    <>
      {/* `popover="manual"`: Escape and outside presses leave a reviewed command armed; Cancel disarms. */}
      <button
        type="button"
        className="spike-btn nat-anchor-write"
        data-commit
        popoverTarget="nat-write"
        data-write-trigger
      >
        Write to Revit{patches.length ? ` (${patches.length})` : ""}
      </button>
      <div
        id="nat-write"
        popover="manual"
        role="dialog"
        aria-labelledby="nat-write-title"
        className="nat-pop nat-pop-dialog nat-pop-write"
        data-write-pop
      >
        <h3 id="nat-write-title" className="spike-pop-title">
          Write {patches.length} staged value{patches.length === 1 ? "" : "s"}
        </h3>
        <p className="spike-pop-desc">
          Review, then Synchronize. Escape keeps this armed; Cancel disarms.
        </p>
        <div className="spike-preview">
          <table>
            <tbody>
              {patches.length === 0 ? (
                <tr>
                  <td>Nothing staged.</td>
                </tr>
              ) : (
                patches.slice(0, 40).map((p) => {
                  const row = work.row(p.rowId);
                  return (
                    <tr key={`${p.rowId}:${p.col}`}>
                      <td>{row.cells[0]!.work}</td>
                      <td>{COLUMNS[COL_INDEX[p.col]]!.label}</td>
                      <td>{row.cells[COL_INDEX[p.col]]!.revit}</td>
                      <td data-by={p.by}>→ {p.value}</td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
        {s.held ? (
          <p className="spike-pop-desc" role="alert" data-tone="alarm">
            Held: {s.held.reason}
          </p>
        ) : null}
        <div className="spike-row-actions">
          <button
            type="button"
            className="spike-btn"
            data-commit
            onClick={() => work.synchronize()}
            data-sync
          >
            Synchronize
          </button>
          <button
            type="button"
            className="spike-btn"
            popoverTarget="nat-write"
            popoverTargetAction="hide"
          >
            Cancel
          </button>
        </div>
      </div>
    </>
  );
}

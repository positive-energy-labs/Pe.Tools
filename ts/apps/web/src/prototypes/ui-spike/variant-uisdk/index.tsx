/**
 * Variant A: Vercel UI SDK. One readable facade over `@ui-sdk/react` parts, styled from their
 * `data-*` state. On trial: popup feel (entry and exit through data-starting/ending-style),
 * nesting inside a scrolling pane, anchor tracking during fast scroll, drawer physics, slider,
 * cascading menu, drag reorder, and the SDK-behavior grid in `grid-primitive.ts`.
 */
import "@ui-sdk/core/layer.css";
import "./uisdk.css";
import { useMemo, useState } from "react";
import {
  Combobox,
  ComboboxClear,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxGroup,
  ComboboxGroupLabel,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxTrigger,
} from "@ui-sdk/react/combobox";
import {
  Popover,
  PopoverClose,
  PopoverContent,
  PopoverDescription,
  PopoverTitle,
  PopoverTrigger,
} from "@ui-sdk/react/popover";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectItemText,
  SelectList,
  SelectTrigger,
  SelectValue,
} from "@ui-sdk/react/select";
import {
  Drawer,
  DrawerBackdrop,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerTitle,
  DrawerTrigger,
} from "@ui-sdk/react/drawer";
import {
  Slider,
  SliderControl,
  SliderIndicator,
  SliderThumb,
  SliderTrack,
} from "@ui-sdk/react/slider";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuSub,
  MenuSubContent,
  MenuSubTrigger,
  MenuTrigger,
} from "@ui-sdk/react/menu";
import { createParts } from "@ui-sdk/react/primitive";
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
import { UiSdkGrid } from "./grid";
import { rules } from "./rules-primitive";

const Rules = createParts(rules, { root: "ul", item: "li" });

export default function VariantUiSdk({ onVariant }: { onVariant: (v: Variant) => void }) {
  const s = useWorkState();
  const [filter, setFilter] = useState<Filter>({ system: null, family: null });
  const rows = useMemo(() => filterRows(s.rows, filter), [s.rows, filter]);
  return (
    <SpikeFrame
      variant="uisdk"
      onVariant={onVariant}
      controls={<Controls filter={filter} onFilter={setFilter} />}
      settings={<SettingsPane />}
      grid={<UiSdkGrid rows={rows} />}
    />
  );
}

/* ----------------------------------------------------------- controls */

function Controls({ filter, onFilter }: { filter: Filter; onFilter: (f: Filter) => void }) {
  const value = filter.system
    ? `system:${filter.system}`
    : filter.family
      ? `family:${filter.family}`
      : null;
  return (
    <>
      <Combobox
        value={value}
        onValueChange={(next: string | null) => {
          const [kind, name] = (next ?? "").split(":");
          onFilter({
            system: kind === "system" ? (name as System) : null,
            family: kind === "family" ? (name as Family) : null,
          });
        }}
        autoHighlight
      >
        <div className="spike-field uisdk-combo-field">
          <ComboboxInput placeholder="Filter system or family…" aria-label="Filter rows" />
          <ComboboxClear className="uisdk-icon-btn" aria-label="Clear filter">
            ×
          </ComboboxClear>
          <ComboboxTrigger className="uisdk-icon-btn" aria-label="Show filters">
            ▾
          </ComboboxTrigger>
        </div>
        <ComboboxContent className="uisdk-pop uisdk-pop-list" sideOffset={6} align="start">
          <ComboboxEmpty className="spike-empty uisdk-empty">
            No system or family matches.
          </ComboboxEmpty>
          <ComboboxList className="spike-list">
            <ComboboxGroup>
              <ComboboxGroupLabel className="spike-group-label">Systems</ComboboxGroupLabel>
              {SYSTEMS.map((sys) => (
                <ComboboxItem
                  key={sys}
                  value={`system:${sys}`}
                  label={sys}
                  className="spike-option"
                >
                  {sys}
                  <small>system</small>
                </ComboboxItem>
              ))}
            </ComboboxGroup>
            <ComboboxGroup>
              <ComboboxGroupLabel className="spike-group-label">Families</ComboboxGroupLabel>
              {FAMILIES.map((fam) => (
                <ComboboxItem
                  key={fam}
                  value={`family:${fam}`}
                  label={fam}
                  className="spike-option"
                >
                  {fam}
                  <small>family</small>
                </ComboboxItem>
              ))}
            </ComboboxGroup>
          </ComboboxList>
        </ComboboxContent>
      </Combobox>
      <TuneDrawer />
      <WriteToRevit />
    </>
  );
}

/* --------------------------------------------- settings pane + nested popover */

function SettingsPane() {
  const s = useWorkState();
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
        <Popover>
          <PopoverTrigger className="spike-btn" data-configure>
            Configure Rules
          </PopoverTrigger>
          <PopoverContent
            className="uisdk-pop uisdk-pop-dialog"
            side="bottom"
            align="start"
            sideOffset={6}
            data-configure-pop
          >
            <PopoverTitle className="spike-pop-title">Configure rules</PopoverTitle>
            <PopoverDescription className="spike-pop-desc">
              Priority decides which rule's alarm shows first.
            </PopoverDescription>
            <div className="spike-select-row">
              <span>Priority</span>
              <Select defaultValue="high">
                <SelectTrigger className="spike-btn" data-priority-trigger>
                  <SelectValue />
                  <span aria-hidden> ▾</span>
                </SelectTrigger>
                <SelectContent
                  className="uisdk-pop uisdk-pop-list"
                  sideOffset={4}
                  data-priority-pop
                >
                  <SelectList className="spike-list">
                    {["high", "normal", "low"].map((p) => (
                      <SelectItem key={p} value={p} className="spike-option">
                        <SelectItemText>{p[0]!.toUpperCase() + p.slice(1)}</SelectItemText>
                      </SelectItem>
                    ))}
                  </SelectList>
                </SelectContent>
              </Select>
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
              <PopoverClose className="spike-btn">Done</PopoverClose>
            </div>
          </PopoverContent>
        </Popover>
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
  const [band, setBand] = useState<number[]>([600, 1400]);
  const [committed, setCommitted] = useState<number[]>([600, 1400]);
  const [order, setOrder] = useState(INITIAL_RULES.map((r) => r.id));
  const [assigned, setAssigned] = useState<string | null>(null);
  return (
    <Drawer side="right" modal>
      <DrawerTrigger className="spike-btn" data-drawer-trigger>
        Tune rules
      </DrawerTrigger>
      <DrawerBackdrop className="uisdk-backdrop" />
      <DrawerContent className="uisdk-drawer" data-drawer>
        <DrawerTitle className="spike-pop-title">Tune rules</DrawerTitle>
        <DrawerDescription className="spike-pop-desc">
          Velocity band, system assignment, rule priority.
        </DrawerDescription>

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
          <Slider
            value={band}
            min={200}
            max={2400}
            step={25}
            minStepsBetweenThumbs={4}
            onValueChange={(v) => setBand(v as number[])}
            onValueCommit={(v) => setCommitted(v as number[])}
            className="uisdk-slider"
            aria-label="Velocity band"
          >
            <SliderControl className="uisdk-slider-control">
              <SliderTrack className="uisdk-slider-track">
                <SliderIndicator className="uisdk-slider-indicator" />
                <SliderThumb
                  index={0}
                  aria-label="Minimum velocity"
                  className="uisdk-slider-thumb"
                />
                <SliderThumb
                  index={1}
                  aria-label="Maximum velocity"
                  className="uisdk-slider-thumb"
                />
              </SliderTrack>
            </SliderControl>
          </Slider>
        </section>

        <section className="spike-drawer-section">
          <h3>Actions</h3>
          <Menu onAction={(value) => setAssigned(value)}>
            <MenuTrigger className="spike-btn" data-actions-menu>
              Action menu ▾
            </MenuTrigger>
            <MenuContent className="uisdk-pop uisdk-menu" sideOffset={4} align="start">
              <MenuItem value="recheck" className="uisdk-menu-item">
                Re-check all rules
              </MenuItem>
              <MenuItem value="clear-alarms" className="uisdk-menu-item">
                Clear alarms
              </MenuItem>
              <MenuSeparator className="uisdk-menu-sep" />
              <MenuSub>
                <MenuSubTrigger className="uisdk-menu-item" data-assign-sub>
                  Assign system <span aria-hidden>›</span>
                </MenuSubTrigger>
                <MenuSubContent className="uisdk-pop uisdk-menu" sideOffset={2}>
                  {(["Supply", "Return", "Exhaust"] as const).map((sys) => (
                    <MenuItem key={sys} value={`assign:${sys}`} className="uisdk-menu-item">
                      {sys}
                    </MenuItem>
                  ))}
                </MenuSubContent>
              </MenuSub>
            </MenuContent>
          </Menu>
          {assigned ? <p className="spike-pop-desc">Last action: {assigned}</p> : null}
        </section>

        <section className="spike-drawer-section">
          <h3>Rule priority (drag, or Space + arrows)</h3>
          <Rules.Root
            value={order}
            onValueChange={setOrder}
            className="spike-rules"
            aria-label="Rule priority"
          >
            {({ order: shown }) =>
              shown.map((id, i) => {
                const rule = INITIAL_RULES.find((r) => r.id === id)!;
                return (
                  <Rules.Item key={id} value={id} className="spike-rule uisdk-rule">
                    <span className="spike-grip" aria-hidden>
                      ⋮⋮
                    </span>
                    <span>{rule.text}</span>
                    <span className="spike-rank">{i + 1}</span>
                  </Rules.Item>
                );
              })
            }
          </Rules.Root>
        </section>

        <div className="spike-row-actions uisdk-drawer-foot">
          <DrawerClose className="spike-btn">Close</DrawerClose>
        </div>
      </DrawerContent>
    </Drawer>
  );
}

/* --------------------------------------------- reviewed command popover */

function WriteToRevit() {
  const s = useWorkState();
  const patches = work.stagedPatches();
  return (
    <Popover
      onOpenChange={(open, details) => {
        // A reviewed command stays armed on Escape; only Cancel, Synchronize or a press outside disarm it.
        if (!open && details.reason === "escape-key") details.cancel();
      }}
    >
      <PopoverTrigger className="spike-btn" data-commit data-write-trigger>
        Write to Revit{patches.length ? ` (${patches.length})` : ""}
      </PopoverTrigger>
      <PopoverContent
        className="uisdk-pop uisdk-pop-dialog"
        side="bottom"
        align="end"
        sideOffset={6}
        data-write-pop
      >
        <PopoverTitle className="spike-pop-title">
          Write {patches.length} staged value{patches.length === 1 ? "" : "s"}
        </PopoverTitle>
        <PopoverDescription className="spike-pop-desc">
          Review, then Synchronize. Escape keeps this armed; Cancel disarms.
        </PopoverDescription>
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
          <PopoverClose className="spike-btn">Cancel</PopoverClose>
        </div>
      </PopoverContent>
    </Popover>
  );
}

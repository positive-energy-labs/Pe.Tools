/**
 * Round 2 Synthesis Plane 4: Machine (/proto-r2-open)
 * "Timetable + Year-Latitude Chart + Holdings Cockpit"
 *
 * Single-instance full-stage mount below the shell rail:
 * - Top Engine Strip (every live/fixture Revit engine -> click opens slide-over Cockpit Drawer),
 *   `Timetable | Year Chart` Switcher, `Live Machine | Fixture` toggle, `+ Start Revit…`,
 *   `Receipts`, and `← Gallery` link to `/proto-gallery`.
 * - Timetable View (Fable A + Neon A/C) & Year Chart View (Fable C + Neon C Signal Chain) sharing
 *   one unified 5-state Facet Planner and one live/fixture Desk store.
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Surface } from "@pe/ui/pane";
import { Button, Switcher } from "@pe/ui/write";
import { CockpitDrawer } from "./cockpit-drawer.tsx";
import { sessionLabel } from "./model.ts";
import { Health, LastReceipt, Plate, ReceiptPopover, StartRevitPopover } from "./parts.tsx";
import "./r2-open.css";
import { DeskProvider, useAsks, useDesk } from "./store.tsx";
import { TimetableView } from "./timetable-view.tsx";
import { YearChartView } from "./year-chart-view.tsx";

export type OpenView = "timetable" | "chart";

export interface R2OpenProps {
  readonly view: OpenView;
  readonly initialMode?: "live" | "fixture";
  readonly initialEngine?: string;
  readonly onView: (next: OpenView) => void;
}

/**
 * Unregistered prototype routes mount twice inside R4Frame (once visible in Pea's dock slot and
 * once inert in the tools pane). Probe DOM ancestry so only the active copy mounts, taking full
 * window geometry cleanly below the top shell rail.
 */
export function ProtoR2Open(props: R2OpenProps) {
  const probe = useRef<HTMLDivElement>(null);
  const [top, setTop] = useState<number | null>(null);

  useLayoutEffect(() => {
    const el = probe.current;
    if (!el || el.closest("[inert]")) return;
    setTop(el.closest("[data-r4-desk]")?.getBoundingClientRect().top ?? 0);
  }, []);

  return (
    <div ref={probe} className="contents">
      {top !== null && (
        <div className="r2o-stage" style={{ insetBlockStart: top }}>
          <Surface>
            <DeskProvider initialMode={props.initialMode}>
              <MachineStage {...props} />
            </DeskProvider>
          </Surface>
        </div>
      )}
    </div>
  );
}

function MachineStage({ view, initialEngine, onView }: R2OpenProps) {
  const desk = useDesk();
  const { world, mode, setMode, census } = desk;
  const asks = useAsks();

  const [selectedSourceKey, setSelectedSourceKey] = useState<string>("harbor-mep");
  const [cockpitSessionKey, setCockpitSessionKey] = useState<string | null>(initialEngine ?? null);

  // If the user switches mode and the open cockpit engine isn't in the new world, close it cleanly.
  useEffect(() => {
    if (cockpitSessionKey && !world.sessions.some((s) => s.key === cockpitSessionKey)) {
      setCockpitSessionKey(null);
    }
  }, [world.sessions, cockpitSessionKey]);

  const alertCount = world.sessions.filter(
    (s) => s.dialogs.length > 0 || s.health === "boot-blocked",
  ).length;

  return (
    <div className="r2o-root" data-r2o-view={view} data-r2o-mode={mode}>
      {/* Top Bar + Dedicated Full-Width Engine Strip */}
      <header className="r2o-header-wrap">
        <div className="r2o-head">
          <div className="r2o-head-left">
            <a href="/proto-gallery" data-control="quiet" className="r2o-link-btn">
              ← Gallery
            </a>
            <span className="text-title font-strong">Machine</span>
            <Switcher
              label="Data source"
              value={mode}
              onChange={setMode}
              options={[
                {
                  value: "live",
                  label: census.hasLiveData
                    ? `Live Machine (${census.world.sessions.length})`
                    : "Live Machine",
                },
                { value: "fixture", label: "Fixture" },
              ]}
            />
            {mode === "fixture" && (
              <span
                className="r2o-fixture caps text-small text-ink-2"
                data-hint="Recorded workstation moment. Switch to Live Machine to read real Host census & Revit recents."
              >
                fixture
              </span>
            )}
          </div>

          <div className="r2o-head-right">
            {alertCount > 0 && (
              <button
                type="button"
                data-damage=""
                className="r2o-alert-pill font-mono text-small"
                onClick={() => {
                  const blocked = world.sessions.find(
                    (s) => s.dialogs.length > 0 || s.health === "boot-blocked",
                  );
                  if (blocked) setCockpitSessionKey(blocked.key);
                }}
              >
                {alertCount} blocked
              </button>
            )}
            <Switcher
              label="View"
              value={view}
              onChange={onView}
              options={[
                { value: "timetable", label: "Timetable" },
                { value: "chart", label: "Year Chart" },
              ]}
            />
            <StartRevitPopover />
            <ReceiptPopover />
            {mode === "fixture" && (
              <Button
                kind="quiet"
                label="Reset"
                hint="Restore recorded fixture workstation"
                onPress={() => desk.restore()}
              />
            )}
          </div>
        </div>

        {/* Dedicated Running Revit Engines Strip — zero horizontal clipping across all 5 engines */}
        <div className="r2o-engines" role="region" aria-label="Running Revit engines">
          <span className="caps shrink-0 text-small text-ink-2">engines</span>
          {world.sessions.length === 0 ? (
            <span className="font-mono text-small text-ink-2">no Revit running</span>
          ) : (
            world.sessions.map((s) => {
              const bad = s.dialogs.length > 0 || s.health === "boot-blocked";
              const open = cockpitSessionKey === s.key;
              return (
                <button
                  key={s.key}
                  type="button"
                  className="r2o-engine-btn"
                  aria-pressed={open}
                  data-damage={bad ? "" : undefined}
                  onClick={() => setCockpitSessionKey(s.key)}
                  data-hint={`Inspect ${sessionLabel(s)} in Holdings Cockpit`}
                >
                  <Plate year={s.year} />
                  <span className="font-strong">{sessionLabel(s)}</span>
                  <span className="text-small text-ink-2">
                    <Health s={s} compact />
                  </span>
                  {s.custody === "foreign" && (
                    <span data-tone="caution" className="text-small">
                      foreign
                    </span>
                  )}
                </button>
              );
            })
          )}
        </div>
      </header>

      {/* Main Workspace: Timetable or Year-Latitude Chart */}
      <div className="flex min-h-0 flex-1 flex-col">
        {view === "timetable" ? (
          <TimetableView
            selectedSourceKey={selectedSourceKey}
            onSelectSourceKey={setSelectedSourceKey}
            askOfSource={asks.of}
            onAsk={asks.put}
            onDropAsk={asks.drop}
            onOpenCockpit={setCockpitSessionKey}
          />
        ) : (
          <YearChartView
            selectedSourceKey={selectedSourceKey}
            onSelectSourceKey={setSelectedSourceKey}
            askOfSource={asks.of}
            onAsk={asks.put}
            onDropAsk={asks.drop}
            onOpenCockpit={setCockpitSessionKey}
          />
        )}
      </div>

      {/* Fixed Bottom Receipt Status Line */}
      <LastReceipt />

      {/* Slide-over Engine & Holdings Cockpit */}
      <CockpitDrawer sessionKey={cockpitSessionKey} onClose={() => setCockpitSessionKey(null)} />
    </div>
  );
}

import { useEffect } from "react";
import { Button, Switcher } from "@pe/ui/write";
import { ArrowLeft, ArrowUpRight, DraftingCompass, RotateCcw } from "lucide-react";
import { BalanceView } from "./BalanceView";
import { PROJECT_LIST } from "./fixtures";
import { IssueView } from "./IssueView";
import { ReconcileView } from "./ReconcileView";
import { SelectView } from "./SelectView";
import { R2MansProvider, useR2Mans } from "./store";
import type { ProjectId, ViewId } from "./types";
import "./r2-mans.css";

const VIEW_TABS: Array<{ id: ViewId; label: string }> = [
  { id: "select", label: "Select" },
  { id: "balance", label: "Balance" },
  { id: "reconcile", label: "Reconcile" },
  { id: "issue", label: "Check & Issue" },
];

function InnerShell() {
  const wb = useR2Mans();
  const { conditions } = wb.fixture;
  const alarmCount = wb.evaluated.filter((e) => e.status === "alarm").length;
  const diffCount = wb.diffs.length;
  const proposalCount = wb.zoningProposals.length;
  const areaBlocked =
    wb.fixture.areaResolution.required && wb.fixture.areaResolution.resolvedChoice === null;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      const target = e.target as HTMLElement | null;
      if (target && target.closest("input,textarea,select,[contenteditable],[role=slider]")) return;
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        const idx = VIEW_TABS.findIndex((t) => t.id === wb.view);
        if (idx < 0) return;
        const nextIdx =
          e.key === "ArrowRight"
            ? (idx + 1) % VIEW_TABS.length
            : (idx - 1 + VIEW_TABS.length) % VIEW_TABS.length;
        wb.setView(VIEW_TABS[nextIdx]!.id);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [wb]);

  return (
    <div
      className="r2m-stage"
      data-proto-r2-mans-root="true"
      data-ground="recess"
      data-view={wb.view}
      data-project={wb.projectId}
    >
      {/* TOP INSTRUMENT BAR */}
      <header className="r2m-topbar" data-ground="page">
        <div className="r2m-top-left">
          <a href="/proto-gallery-2" className="r2m-nav-link">
            <ArrowLeft size={13} />
            <span>Gallery</span>
          </a>

          <span className="r2m-sep" aria-hidden="true" />

          <div className="r2m-brand">
            <DraftingCompass size={16} />
            <span className="r2m-brand-name">Sizing</span>
            <span className="r2m-muted r2m-mono r2m-tiny">Select ⇄ Balance</span>
          </div>

          <nav className="r2m-view-tabs" aria-label="Sizing views">
            {VIEW_TABS.map((tab) => {
              const badge =
                tab.id === "select" && alarmCount > 0
                  ? `${alarmCount}`
                  : tab.id === "balance" && proposalCount > 0
                    ? `${proposalCount}`
                    : tab.id === "reconcile" && diffCount > 0
                      ? `${diffCount}`
                      : tab.id === "issue" && areaBlocked
                        ? "!"
                        : null;
              const badgeTone =
                tab.id === "issue" && areaBlocked
                  ? "alarm"
                  : tab.id === "select" && alarmCount > 0
                    ? "alarm"
                    : tab.id === "reconcile" && diffCount > 0
                      ? "caution"
                      : "pea";
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={wb.view === tab.id}
                  data-view-tab={tab.id}
                  className="r2m-tab-btn"
                  onClick={() => wb.setView(tab.id)}
                >
                  <span>{tab.label}</span>
                  {badge && (
                    <span className="r2m-tab-badge r2m-mono" data-tone={badgeTone}>
                      {badge}
                    </span>
                  )}
                </button>
              );
            })}
          </nav>
        </div>

        <div className="r2m-top-right">
          <Switcher<ProjectId>
            label="Active project"
            value={wb.projectId}
            onChange={wb.switchProject}
            options={PROJECT_LIST.map((p) => ({ value: p.id, label: p.label }))}
          />

          <span
            className="r2m-fixture-pill"
            title={`${conditions.station} (${conditions.coolOdtDb}°/${conditions.heatOdtDb}°F) · Published RHVAC/DSB excerpts with allocated remainder & simulated Revit terminals`}
          >
            Fixture · Chadds/Osuri excerpts
          </span>

          <a href="/proto-r2-space" className="r2m-nav-link">
            <span>Corridors</span>
            <ArrowUpRight size={13} />
          </a>

          <Button
            kind="quiet"
            icon={<RotateCcw size={12} />}
            label="Reset"
            onPress={wb.resetProject}
          />
        </div>
      </header>

      {/* ACTIVE VIEW STAGE */}
      <div className="r2m-body">
        {wb.view === "select" && <SelectView />}
        {wb.view === "balance" && <BalanceView />}
        {wb.view === "reconcile" && <ReconcileView />}
        {wb.view === "issue" && <IssueView />}
      </div>
    </div>
  );
}

export function R2MansShell({
  view,
  onSelectView,
  initialProject,
}: {
  view: ViewId;
  onSelectView: (v: ViewId) => void;
  initialProject?: ProjectId;
}) {
  return (
    <R2MansProvider view={view} setView={onSelectView} initialProject={initialProject}>
      <InnerShell />
    </R2MansProvider>
  );
}

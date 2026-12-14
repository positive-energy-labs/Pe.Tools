/**
 * Variant D — The Spatial Observatory (Bold 4th Concept).
 * Fuses Live Revit 3D View Template / Category Visibility Matrix + Quad-Projection
 * Drafting Table (3D Perspective + XY Plan + XZ Section + Live Template/Evidence Lens)
 * + Live Draggable Corridor Steering + Time-Scrubbed Revision & Delta Tape (Rev 145 -> 149).
 */
import { useMemo, useState } from "react";
import {
  Camera,
  Eye,
  EyeOff,
  Grid2x2,
  History,
  Layers,
  SlidersHorizontal,
  Sparkles,
} from "lucide-react";
import { Button, Chip, OutcomeLine, Switcher } from "@pe/ui/write";
import { Slider } from "@pe/ui/tactile";
import {
  BASE_OBSTACLES,
  REVISION_TAPE,
  ROUTE_PORT_PRESETS,
  VIEW_TEMPLATES,
  type ObstacleCategory,
  type SpatialObstacle,
  type Vec3,
} from "./chadds-fixture";
import { buildObstacleBvh, formatFeetInches, solveCorridorOptions } from "./spatial-math";
import { OrthoDraftingView } from "./ortho-views";
import { Viewport3D } from "./viewport-3d";

const ALL_CATEGORIES: readonly ObstacleCategory[] = [
  "Structural Framing",
  "Structural Columns",
  "Cable Trays",
  "Pipes",
  "Sprinklers",
  "Ducts",
  "Mechanical Equipment",
  "Keep-Out",
];

export function VariantDSpatialObservatory() {
  const [templateId, setTemplateId] = useState(VIEW_TEMPLATES[0]!.id);
  const baseTemplate = VIEW_TEMPLATES.find((t) => t.id === templateId) ?? VIEW_TEMPLATES[0]!;

  const [visibleCats, setVisibleCats] = useState<ReadonlySet<ObstacleCategory>>(
    () => new Set(baseTemplate.visibleCategories),
  );
  const [showUnloadedVeil, setShowUnloadedVeil] = useState(baseTemplate.showUnloadedVeil);
  const [showEnvelope, setShowEnvelope] = useState(baseTemplate.showClearanceEnvelope);
  const [showBvh, setShowBvh] = useState(baseTemplate.showBvh);
  const [cutPlaneZ, setCutPlaneZ] = useState(baseTemplate.cutPlaneZ);
  const [contextOpacity, setContextOpacity] = useState(baseTemplate.contextOpacity);

  const [layoutMode, setLayoutMode] = useState<"quad" | "dual" | "solo">("quad");
  const [revIndex, setRevIndex] = useState(3); // Rev 148 current
  const [waypoint, setWaypoint] = useState<Vec3>(ROUTE_PORT_PRESETS[0]!.defaultWaypoint);
  const [hasSteered, setHasSteered] = useState(false);
  const [selectedObstacleId, setSelectedObstacleId] = useState<string | null>("girder-b1");
  const [actionFeedback, setActionFeedback] = useState<string | null>(null);

  const activeRev = REVISION_TAPE[revIndex] ?? REVISION_TAPE[3]!;

  const applyTemplate = (id: string) => {
    const next = VIEW_TEMPLATES.find((t) => t.id === id);
    if (!next) return;
    setTemplateId(next.id);
    setVisibleCats(new Set(next.visibleCategories));
    setShowUnloadedVeil(next.showUnloadedVeil);
    setShowEnvelope(next.showClearanceEnvelope);
    setShowBvh(next.showBvh);
    setCutPlaneZ(next.cutPlaneZ);
    setContextOpacity(next.contextOpacity);
    setActionFeedback(`Loaded View Template "${next.name}" — 0 Revit modal dialogs opened.`);
  };

  const toggleCategory = (cat: ObstacleCategory) => {
    setVisibleCats((prev) => {
      const next = new Set(prev);
      if (next.has(cat)) next.delete(cat);
      else next.add(cat);
      return next;
    });
  };

  // Apply time-scrubbed revision geometry shifts
  const obstacles = useMemo<readonly SpatialObstacle[]>(() => {
    return BASE_OBSTACLES.map((obs) => {
      if (obs.id === "girder-b1" && activeRev.girderShiftZ !== 0) {
        const dz = activeRev.girderShiftZ;
        return {
          ...obs,
          box: [
            obs.box[0],
            obs.box[1],
            obs.box[2] + dz,
            obs.box[3],
            obs.box[4],
            obs.box[5] + dz,
          ] as const,
        };
      }
      if (obs.id === "ct-2e" && activeRev.trayShiftY !== 0) {
        const dy = activeRev.trayShiftY;
        return {
          ...obs,
          box: [
            obs.box[0],
            obs.box[1] + dy,
            obs.box[2],
            obs.box[3],
            obs.box[4] + dy,
            obs.box[5],
          ] as const,
        };
      }
      return obs;
    });
  }, [activeRev]);

  const profile = useMemo(
    () => ({ widthFt: 2.0, heightFt: 1.33, clearanceFt: 0.33, allow45: true }),
    [],
  );

  const routes = useMemo(() => {
    const preset = ROUTE_PORT_PRESETS[0]!;
    return solveCorridorOptions({
      from: preset.from,
      to: preset.to,
      profile,
      obstacles,
      unloadedLinksCount: 3,
      customWaypoint: hasSteered ? waypoint : null,
    });
  }, [profile, obstacles, hasSteered, waypoint]);

  const activeRoute = routes[0] ?? null;
  const bvhNodes = useMemo(
    () => (showBvh ? buildObstacleBvh(obstacles, 3) : []),
    [showBvh, obstacles],
  );

  // Calculate live diff against base Revit template
  const templateDiffCount = useMemo(() => {
    let diffs = 0;
    const baseSet = new Set(baseTemplate.visibleCategories);
    for (const c of ALL_CATEGORIES) {
      if (baseSet.has(c) !== visibleCats.has(c)) diffs++;
    }
    if (Math.abs(cutPlaneZ - baseTemplate.cutPlaneZ) > 0.25) diffs++;
    if (showBvh !== baseTemplate.showBvh) diffs++;
    return diffs;
  }, [baseTemplate, visibleCats, cutPlaneZ, showBvh]);

  return (
    <div className="sn-layout-d" data-variant-root="d">
      {/* Top Observatory Scope & View Template Strip */}
      <header className="sn-obs-bar" data-ground="artifact">
        <div className="sn-topbar-identity">
          <Grid2x2 size={15} className="text-ink-2" />
          <span className="text-title">Spatial Observatory</span>
          <Chip tone={activeRev.invalidatedRoutes > 0 ? "alarm" : "pea"}>
            rev {activeRev.rev} ·{" "}
            {activeRev.invalidatedRoutes > 0
              ? `${activeRev.invalidatedRoutes} routes invalidated`
              : "0.48 ms p50"}
          </Chip>
        </div>

        <div className="sn-obs-templates" role="group" aria-label="3D View Templates">
          {VIEW_TEMPLATES.map((t) => (
            <button
              key={t.id}
              type="button"
              className="sn-template-pill"
              aria-pressed={t.id === templateId}
              onClick={() => applyTemplate(t.id)}
            >
              <span>{t.name}</span>
            </button>
          ))}
        </div>

        <div className="sn-topbar-actions">
          <Switcher
            label="Observatory layout"
            value={layoutMode}
            options={[
              { value: "quad", label: "Quad" },
              { value: "dual", label: "Dual" },
              { value: "solo", label: "Solo 3D" },
            ]}
            onChange={setLayoutMode}
          />
          <Button
            kind="framed"
            label="Snapshot"
            icon={<Camera size={13} />}
            onPress={() =>
              setActionFeedback(
                `Captured bounded Pea Picture (21.4 KB · rev ${activeRev.rev} · template ${baseTemplate.name}).`,
              )
            }
          />
          <Button
            kind="commit"
            label={
              templateDiffCount > 0
                ? `Push ${templateDiffCount} Overrides to Revit`
                : "Template Synced"
            }
            refusal={templateDiffCount === 0 ? "No local view-template overrides pending" : null}
            onPress={() =>
              setActionFeedback(
                `Staged ${templateDiffCount} Revit 3D View Template override(s) into shared Work for "${baseTemplate.name}".`,
              )
            }
          />
        </div>
      </header>

      {/* Secondary Live Visibility & Lens Matrix Strip */}
      <div className="sn-vis-strip" data-ground="recess">
        <div className="sn-vis-cats">
          <span className="caps text-ink-2">
            <SlidersHorizontal size={11} style={{ display: "inline", verticalAlign: "-1px" }} />{" "}
            Visibility/Graphics:
          </span>
          {ALL_CATEGORIES.map((cat) => {
            const on = visibleCats.has(cat);
            return (
              <button
                key={cat}
                type="button"
                className="sn-cat-chip"
                aria-pressed={on}
                onClick={() => toggleCategory(cat)}
              >
                {on ? <Eye size={11} /> : <EyeOff size={11} />}
                <span>
                  {cat.replace("Structural ", "Struct. ").replace("Mechanical ", "Mech. ")}
                </span>
              </button>
            );
          })}
        </div>
        <div className="sn-vis-toggles">
          <label className="sn-check">
            <input
              type="checkbox"
              checked={showUnloadedVeil}
              onChange={(e) => setShowUnloadedVeil(e.target.checked)}
            />
            <span>Unloaded Veil</span>
          </label>
          <label className="sn-check">
            <input
              type="checkbox"
              checked={showEnvelope}
              onChange={(e) => setShowEnvelope(e.target.checked)}
            />
            <span>Clearance</span>
          </label>
          <label className="sn-check">
            <input
              type="checkbox"
              checked={showBvh}
              onChange={(e) => setShowBvh(e.target.checked)}
            />
            <span>BVH</span>
          </label>
          <div className="sn-inline-slider">
            <span className="font-mono text-ink-2">Z-Cut {formatFeetInches(cutPlaneZ)}</span>
            <Slider
              label="Cut plane elevation feet"
              value={cutPlaneZ}
              min={8.5}
              max={14.0}
              step={0.25}
              onValueChange={setCutPlaneZ}
            />
          </div>
        </div>
      </div>

      {actionFeedback && (
        <div className="sn-outcome-strip" data-ground="artifact">
          <OutcomeLine kind="ok" text={actionFeedback} />
        </div>
      )}

      {/* Main Adaptive Multi-Projection Stage */}
      <main className={`sn-obs-grid sn-obs-grid--${layoutMode}`}>
        {/* Pane 1: Synchronized 3D Perspective Viewport */}
        <section className="sn-obs-cell" data-ground="page">
          <div className="sn-obs-cell-head" data-ground="artifact">
            <span className="caps text-ink-2">
              1 · 3D Perspective · Live Waypoint + View Template
            </span>
            <Chip tone={activeRoute?.verdict === "HIT" ? "alarm" : "caution"}>
              {activeRoute?.label} · {activeRoute?.verdict} ({activeRoute?.lengthFt} ft)
            </Chip>
          </div>
          <div className="sn-obs-cell-body">
            <Viewport3D
              obstacles={obstacles}
              visibleCategories={visibleCats}
              activeRoute={activeRoute}
              secondaryRoutes={routes}
              profile={profile}
              waypoint={waypoint}
              onWaypointChange={(next) => {
                setWaypoint(next);
                setHasSteered(true);
              }}
              selectedObstacleId={selectedObstacleId}
              onSelectObstacle={setSelectedObstacleId}
              witnesses={activeRoute?.witnesses}
              bvhNodes={bvhNodes}
              clipBox={[0, 0, 0, 48, 34, cutPlaneZ]}
              showUnloadedVeil={showUnloadedVeil}
              showClearanceEnvelope={showEnvelope}
              contextOpacity={contextOpacity}
              caption={`Template: ${baseTemplate.name} · Rev ${activeRev.rev}`}
            />
          </div>
        </section>

        {/* Pane 2: Synchronized XY Plan Steering */}
        {layoutMode !== "solo" && (
          <section className="sn-obs-cell" data-ground="page">
            <OrthoDraftingView
              axis="plan"
              obstacles={obstacles.filter((o) => visibleCats.has(o.category))}
              activeRoute={activeRoute}
              secondaryRoutes={routes}
              profile={profile}
              waypoint={waypoint}
              onWaypointChange={(next) => {
                setWaypoint(next);
                setHasSteered(true);
              }}
              selectedObstacleId={selectedObstacleId}
              onSelectObstacle={setSelectedObstacleId}
              showUnloadedVeil={showUnloadedVeil}
            />
          </section>
        )}

        {/* Pane 3: Synchronized XZ Elevation Section */}
        {layoutMode === "quad" && (
          <section className="sn-obs-cell" data-ground="page">
            <OrthoDraftingView
              axis="elevation"
              obstacles={obstacles.filter((o) => visibleCats.has(o.category))}
              activeRoute={activeRoute}
              secondaryRoutes={routes}
              profile={profile}
              waypoint={waypoint}
              onWaypointChange={(next) => {
                setWaypoint(next);
                setHasSteered(true);
              }}
              selectedObstacleId={selectedObstacleId}
              onSelectObstacle={setSelectedObstacleId}
              showUnloadedVeil={showUnloadedVeil}
              cutPlaneZ={cutPlaneZ}
            />
          </section>
        )}

        {/* Pane 4: Live Unified Telemetry, Witness & View-Template Diff Lens */}
        {layoutMode === "quad" && (
          <section className="sn-obs-cell sn-obs-lens" data-ground="recess" data-scroll>
            <div className="sn-obs-cell-head" data-ground="artifact">
              <span className="caps text-ink-2">4 · Unified Proving + Template + Pea Lens</span>
              <span className="font-mono text-ink-mute">
                <Layers size={11} style={{ display: "inline", verticalAlign: "-1px" }} /> 23.8 MiB ·
                0 Revit calls
              </span>
            </div>
            <div className="sn-obs-lens-body">
              <div className="sn-fact-box" data-ground="artifact">
                <div className="sn-section-head">
                  <span className="caps text-ink-2">
                    Active Corridor State (Rev {activeRev.rev})
                  </span>
                  <Chip tone={activeRoute?.verdict === "HIT" ? "alarm" : "caution"}>
                    {activeRoute?.verdict ?? "—"}
                  </Chip>
                </div>
                <div className="sn-fact-grid font-mono">
                  <span>Route Option</span>
                  <span>{activeRoute?.label ?? "—"}</span>
                  <span>Length / Bends</span>
                  <span>
                    {activeRoute?.lengthFt ?? 0} ft · {activeRoute?.bendCount ?? 0} bends
                  </span>
                  <span>Min Clearance</span>
                  <span>
                    {activeRoute?.minClearanceFt !== null &&
                    activeRoute?.minClearanceFt !== undefined
                      ? `${activeRoute.minClearanceFt.toFixed(2)} ft`
                      : "—"}
                  </span>
                  <span>Steer Waypoint</span>
                  <span>
                    ({waypoint[0].toFixed(1)}, {waypoint[1].toFixed(1)}, Z {waypoint[2].toFixed(1)}
                    ′)
                  </span>
                  <span>Dirty Bounds</span>
                  <span>{activeRev.dirtyBoundsCount} boxes</span>
                  <span>Unloaded Links</span>
                  <span>3 of 5 (honest UNKNOWN)</span>
                </div>
              </div>

              <div className="sn-fact-box" data-ground="artifact">
                <div className="sn-section-head">
                  <span className="caps text-ink-2">
                    <Sparkles
                      size={11}
                      data-tone="pea"
                      style={{ display: "inline", verticalAlign: "-1px" }}
                    />{" "}
                    Template Override Diff
                  </span>
                  <span className="font-mono text-ink-mute">{templateDiffCount} pending</span>
                </div>
                <p className="text-ink-2">
                  Base: <strong>{baseTemplate.name}</strong> ({baseTemplate.discipline}). Toggling
                  categories or dragging the Z-Cut slider updates all 3 spatial projections live and
                  prepares a typed Revit View Template patch without modal dialogs.
                </p>
                <div className="sn-slider-row">
                  <div className="sn-slider-meta">
                    <span>Context Opacity</span>
                    <span className="font-mono">{Math.round(contextOpacity * 100)}%</span>
                  </div>
                  <Slider
                    label="Context opacity"
                    value={Math.round(contextOpacity * 100)}
                    min={20}
                    max={100}
                    step={5}
                    onValueChange={(v) => setContextOpacity(v / 100)}
                  />
                </div>
              </div>

              <div className="sn-obs-witness-strip">
                <span className="caps text-ink-2">
                  Live Witnesses ({activeRoute?.witnesses.length ?? 0})
                </span>
                {activeRoute?.witnesses.length ? (
                  activeRoute.witnesses.map((w) => (
                    <div
                      key={w.obstacleId}
                      className="sn-obs-wit-row"
                      data-ground="artifact"
                      data-damage={w.relation === "HIT" ? "true" : undefined}
                    >
                      <strong>{w.name}</strong>
                      <Chip tone={w.relation === "HIT" ? "alarm" : "caution"}>
                        {w.relation} {w.distanceFt.toFixed(2)} ft
                      </Chip>
                    </div>
                  ))
                ) : (
                  <span className="text-ink-mute">
                    0 HIT / 0 NEAR against observed host + 85k IFC link.
                  </span>
                )}
              </div>
            </div>
          </section>
        )}
      </main>

      {/* Bottom Time-Scrubbed Revision & Two-Bounds Delta Tape */}
      <footer className="sn-revision-tape" data-ground="artifact">
        <div className="sn-tape-head">
          <History size={14} className="text-ink-2" />
          <span className="caps text-ink-2">Revision & Delta Tape</span>
          <span className="text-ink-2">{activeRev.summary}</span>
        </div>
        <div className="sn-tape-track" role="radiogroup" aria-label="Model revision history">
          {REVISION_TAPE.map((tick, idx) => (
            <button
              key={tick.rev}
              type="button"
              role="radio"
              aria-checked={idx === revIndex}
              className="sn-tape-tick"
              data-damage={tick.invalidatedRoutes >= 4 ? "true" : undefined}
              onClick={() => setRevIndex(idx)}
            >
              <span className="font-mono">
                <strong>rev {tick.rev}</strong> · {tick.time}
              </span>
              <span className="text-ink-2">{tick.label.split("·")[1]?.trim()}</span>
            </button>
          ))}
        </div>
      </footer>
    </div>
  );
}

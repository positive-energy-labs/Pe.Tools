/**
 * Variant A — Interactive Corridor Routing & Steering Sandbox (Flagship).
 * Live 3D viewport + synchronized XY Plan & XZ Section orthographic steering,
 * 6 ranked corridor variants, draggable 3D waypoint with sub-ms Pe.Space.Engine
 * telemetry, keep-out volume placement, 409 stale delta simulation, and fail-closed
 * DuctPlacer.Commit() preflight.
 */
import { useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Box,
  CheckCircle2,
  Compass,
  Layers,
  Move3d,
  RefreshCw,
  ShieldAlert,
} from "lucide-react";
import { Button, Chip, OutcomeLine, Switcher } from "@pe/ui/write";
import { Slider } from "@pe/ui/tactile";
import {
  BASE_OBSTACLES,
  CHADDS_LINKS,
  MODEL_META,
  ROUTE_PORT_PRESETS,
  type SpatialObstacle,
  type Vec3,
} from "./chadds-fixture";
import {
  formatFeetInches,
  solveCorridorOptions,
  type DuctProfile,
  type SweepVerdict,
} from "./spatial-math";
import { OrthoDraftingView } from "./ortho-views";
import { Viewport3D, type Viewport3DHandle } from "./viewport-3d";

function verdictTone(v: SweepVerdict): "alarm" | "caution" | "done" | undefined {
  if (v === "HIT") return "alarm";
  if (v === "NEAR" || v === "UNKNOWN") return "caution";
  return "done";
}

export function VariantACorridorSandbox() {
  const viewportRef = useRef<Viewport3DHandle>(null);
  const [presetId, setPresetId] = useState(ROUTE_PORT_PRESETS[0]!.id);
  const preset = ROUTE_PORT_PRESETS.find((p) => p.id === presetId) ?? ROUTE_PORT_PRESETS[0]!;

  const [widthIn, setWidthIn] = useState(Math.round(preset.defaultWidthFt * 12));
  const [heightIn, setHeightIn] = useState(Math.round(preset.defaultHeightFt * 12));
  const [clearanceIn, setClearanceIn] = useState(Math.round(preset.defaultClearanceFt * 12));
  const [allow45, setAllow45] = useState(true);
  const [showEnvelope, setShowEnvelope] = useState(true);
  const [simulateAllLinksLoaded, setSimulateAllLinksLoaded] = useState(false);

  const [waypoint, setWaypoint] = useState<Vec3>(preset.defaultWaypoint);
  const [waypointDragAxis, setWaypointDragAxis] = useState<"xy" | "z">("xy");
  const [hasSteered, setHasSteered] = useState(false);
  const [selectedOptionId, setSelectedOptionId] = useState<string>("balanced");
  const [selectedObstacleId, setSelectedObstacleId] = useState<string | null>("girder-b1");

  const [keepOuts, setKeepOuts] = useState<readonly SpatialObstacle[]>([]);
  const [keepOutMode, setKeepOutMode] = useState(false);

  // Delta / 409 stale simulation state
  const [worldRevision, setWorldRevision] = useState<number>(MODEL_META.baseRevision);
  const [steerTokenRevision, setSteerTokenRevision] = useState<number>(MODEL_META.baseRevision);
  const [steerToken] = useState("st_9f3b8c14e02a");
  const [deltaApplied, setDeltaApplied] = useState(false);

  // Commit preflight state
  const [allowUncertified, setAllowUncertified] = useState(false);
  const [commitOutcome, setCommitOutcome] = useState<{
    kind: "ok" | "refused" | "advisory";
    text: string;
  } | null>(null);

  // Rolling simulated sidecar steer latency trace (ms)
  const [latencyTrace, setLatencyTrace] = useState<readonly number[]>([
    0.58, 0.54, 0.61, 0.49, 0.57, 0.72, 0.53, 0.64, 0.55, 0.57,
  ]);
  const [steerCount, setSteerCount] = useState(0);

  const isStale = worldRevision !== steerTokenRevision;
  const unloadedCount = simulateAllLinksLoaded
    ? 0
    : CHADDS_LINKS.filter((l) => l.status === "unloaded").length;

  const obstacles = useMemo<readonly SpatialObstacle[]>(() => {
    const shifted = BASE_OBSTACLES.map((obs) => {
      if (deltaApplied && obs.deltaAtRev149) {
        const [dx, dy, dz] = obs.deltaAtRev149;
        return {
          ...obs,
          box: [
            obs.box[0] + dx,
            obs.box[1] + dy,
            obs.box[2] + dz,
            obs.box[3] + dx,
            obs.box[4] + dy,
            obs.box[5] + dz,
          ] as const,
        };
      }
      return obs;
    });
    return [...shifted, ...keepOuts];
  }, [deltaApplied, keepOuts]);

  const profile: DuctProfile = useMemo(
    () => ({
      widthFt: widthIn / 12,
      heightFt: heightIn / 12,
      clearanceFt: clearanceIn / 12,
      allow45,
    }),
    [widthIn, heightIn, clearanceIn, allow45],
  );

  const options = useMemo(
    () =>
      solveCorridorOptions({
        from: preset.from,
        to: preset.to,
        profile,
        obstacles,
        unloadedLinksCount: unloadedCount,
        customWaypoint: hasSteered ? waypoint : null,
      }),
    [preset, profile, obstacles, unloadedCount, hasSteered, waypoint],
  );

  const activeRoute = options.find((o) => o.id === selectedOptionId) ?? options[0] ?? null;

  const selectedObstacle = obstacles.find((o) => o.id === selectedObstacleId) ?? null;

  const handleSelectPreset = (nextId: string) => {
    const next = ROUTE_PORT_PRESETS.find((p) => p.id === nextId);
    if (!next) return;
    setPresetId(next.id);
    setWidthIn(Math.round(next.defaultWidthFt * 12));
    setHeightIn(Math.round(next.defaultHeightFt * 12));
    setClearanceIn(Math.round(next.defaultClearanceFt * 12));
    setWaypoint(next.defaultWaypoint);
    setHasSteered(false);
    setSelectedOptionId("balanced");
    setCommitOutcome(null);
  };

  const handleWaypointChange = (next: Vec3) => {
    if (isStale) return; // 409 stale guard refuses steer until re-solved
    setWaypoint(next);
    setHasSteered(true);
    setSelectedOptionId("steered");
    setSteerCount((c) => c + 1);
    const simulatedMs = Number(
      (0.44 + ((next[0] * 7 + next[1] * 13 + next[2] * 17) % 48) * 0.01).toFixed(2),
    );
    setLatencyTrace((prev) => [...prev.slice(-11), simulatedMs]);
    setCommitOutcome(null);
  };

  const handlePlaceKeepOut = (center: Vec3) => {
    const idx = keepOuts.length + 1;
    const nextKeepOut: SpatialObstacle = {
      id: `keepout-${idx}`,
      revitId: 99000 + idx,
      name: `Keep-Out Zone KO-${idx}`,
      category: "Keep-Out",
      source: "user-keepout",
      sourceLabel: "User Keep-Out",
      box: [
        center[0] - 2.0,
        center[1] - 1.5,
        Math.max(6.5, center[2] - 1.2),
        center[0] + 2.0,
        center[1] + 1.5,
        Math.min(13.5, center[2] + 1.2),
      ],
      triangles: 12,
      phase: "New Construction",
    };
    setKeepOuts((prev) => [...prev, nextKeepOut]);
    setKeepOutMode(false);
    setSelectedObstacleId(nextKeepOut.id);
  };

  const handleSimulateDelta = () => {
    setDeltaApplied(true);
    setWorldRevision((r) => r + 1);
    setCommitOutcome({
      kind: "refused",
      text: "HTTP 409 stale — Girder B-1 shifted −0.65 ft; two-bounds delta dropped cached steering field.",
    });
  };

  const handleResolveDelta = () => {
    setSteerTokenRevision(worldRevision);
    setCommitOutcome({
      kind: "ok",
      text: `Re-solved CostToGoalField on rev ${worldRevision} (0.61 ms · 0 Revit calls).`,
    });
  };

  const handleCommitPreflight = () => {
    if (!activeRoute) return;
    if (isStale) {
      setCommitOutcome({
        kind: "refused",
        text: "Refused: active steer token is 409 stale. Re-solve on current revision first.",
      });
      return;
    }
    if (activeRoute.verdict === "HIT") {
      setCommitOutcome({
        kind: "refused",
        text: `Refused: ${activeRoute.witnesses.filter((w) => w.relation === "HIT").length} exact triangle HIT clash(es) block DuctPlacer.Commit().`,
      });
      return;
    }
    if (activeRoute.verdict === "UNKNOWN" && !allowUncertified) {
      setCommitOutcome({
        kind: "refused",
        text: `Refused (fail-closed): UnknownPaths > 0 (${unloadedCount} unloaded links). Enable allowUncertified or load links.`,
      });
      return;
    }
    setCommitOutcome({
      kind: "ok",
      text: `Preflight passed (${activeRoute.label}, ${activeRoute.lengthFt} ft) — ready for DuctPlacer.Commit() + post-commit ScanLiveElements.`,
    });
  };

  const latestMs = latencyTrace[latencyTrace.length - 1] ?? 0.57;
  const sortedLat = [...latencyTrace].sort((a, b) => a - b);
  const p95Ms =
    sortedLat[Math.min(sortedLat.length - 1, Math.floor(sortedLat.length * 0.95))] ?? 0.99;

  return (
    <div className="sn-layout-a" data-variant-root="a">
      {/* Top Situation / Instrument Header */}
      <header className="sn-topbar" data-ground="artifact">
        <div className="sn-topbar-identity">
          <Compass size={15} className="text-ink-2" />
          <span className="text-title">{MODEL_META.regionName}</span>
          <span className="text-ink-mute">›</span>
          <span className="font-mono text-ink-2">{preset.system}</span>
          <Chip tone={isStale ? "alarm" : "pea"}>
            {isStale
              ? `409 STALE · rev ${worldRevision}`
              : `Pe.Space.Engine · rev ${worldRevision}`}
          </Chip>
          <Chip tone={unloadedCount > 0 ? "caution" : "done"}>
            {unloadedCount > 0
              ? `UNKNOWN (${unloadedCount} unloaded links)`
              : "5 / 5 links loaded · CLEAR eligible"}
          </Chip>
        </div>

        <div className="sn-topbar-actions">
          <div className="sn-telemetry-pill font-mono">
            <span>steer</span>
            <strong>{latestMs.toFixed(2)} ms</strong>
            <span className="text-ink-mute">p95 {p95Ms.toFixed(2)} ms · 0 Revit calls</span>
          </div>
          {isStale ? (
            <Button
              kind="commit"
              label={`Re-solve rev ${worldRevision}`}
              icon={<RefreshCw size={13} />}
              onPress={handleResolveDelta}
            />
          ) : (
            <Button
              kind="framed"
              label="Simulate Delta (409 stale)"
              icon={<AlertTriangle size={13} />}
              onPress={handleSimulateDelta}
            />
          )}
          <Button
            kind="commit"
            label="DuctPlacer.Commit() Preflight"
            onPress={handleCommitPreflight}
          />
        </div>
      </header>

      {/* Left Rail: Ports, Duct Profile, Keep-Outs, Honesty Controls */}
      <aside className="sn-rail-left" data-ground="recess" data-scroll>
        <section className="sn-section">
          <div className="sn-section-head">
            <span className="caps text-ink-2">Corridor Run</span>
            <span className="font-mono text-ink-mute">244k tris</span>
          </div>
          <div className="sn-port-list">
            {ROUTE_PORT_PRESETS.map((p) => (
              <button
                key={p.id}
                type="button"
                className="sn-port-item"
                aria-pressed={p.id === presetId}
                onClick={() => handleSelectPreset(p.id)}
              >
                <span className="sn-port-title">{p.label}</span>
                <span className="sn-port-sub font-mono text-ink-2">
                  {p.fromName} → {p.toName}
                </span>
              </button>
            ))}
          </div>
        </section>

        <section className="sn-section">
          <div className="sn-section-head">
            <span className="caps text-ink-2">Swept Duct Profile</span>
            <span className="font-mono">
              {widthIn}″ × {heightIn}″
            </span>
          </div>

          <div className="sn-slider-row">
            <div className="sn-slider-meta">
              <span>Width</span>
              <span className="font-mono">
                {widthIn}″ ({(widthIn / 12).toFixed(2)} ft)
              </span>
            </div>
            <Slider
              label="Duct width inches"
              value={widthIn}
              min={12}
              max={48}
              step={2}
              onValueChange={setWidthIn}
            />
          </div>

          <div className="sn-slider-row">
            <div className="sn-slider-meta">
              <span>Height</span>
              <span className="font-mono">
                {heightIn}″ ({(heightIn / 12).toFixed(2)} ft)
              </span>
            </div>
            <Slider
              label="Duct height inches"
              value={heightIn}
              min={8}
              max={36}
              step={2}
              onValueChange={setHeightIn}
            />
          </div>

          <div className="sn-slider-row">
            <div className="sn-slider-meta">
              <span>Clearance Envelope</span>
              <span className="font-mono">
                {clearanceIn}″ ({(clearanceIn / 12).toFixed(2)} ft)
              </span>
            </div>
            <Slider
              label="Clearance inches"
              value={clearanceIn}
              min={2}
              max={12}
              step={1}
              onValueChange={setClearanceIn}
            />
          </div>

          <div className="sn-toggle-grid">
            <label className="sn-check">
              <input
                type="checkbox"
                checked={allow45}
                onChange={(e) => setAllow45(e.target.checked)}
              />
              <span>Allow 45° offsets</span>
            </label>
            <label className="sn-check">
              <input
                type="checkbox"
                checked={showEnvelope}
                onChange={(e) => setShowEnvelope(e.target.checked)}
              />
              <span>Clearance envelope</span>
            </label>
            <label className="sn-check">
              <input
                type="checkbox"
                checked={allowUncertified}
                onChange={(e) => setAllowUncertified(e.target.checked)}
              />
              <span>allowUncertified opt-in</span>
            </label>
            <label className="sn-check">
              <input
                type="checkbox"
                checked={simulateAllLinksLoaded}
                onChange={(e) => setSimulateAllLinksLoaded(e.target.checked)}
              />
              <span>Simulate 5/5 links loaded</span>
            </label>
          </div>
        </section>

        <section className="sn-section">
          <div className="sn-section-head">
            <span className="caps text-ink-2">Waypoint & Keep-Outs</span>
            <span className="font-mono text-ink-mute">{steerCount} steers</span>
          </div>
          <div className="sn-inline-row">
            <Switcher
              label="3D waypoint drag plane"
              value={waypointDragAxis}
              options={[
                { value: "xy", label: "Drag XY" },
                { value: "z", label: "Drag Z" },
              ]}
              onChange={setWaypointDragAxis}
            />
            <Button
              kind="quiet"
              label="Reset WP"
              onPress={() => {
                setWaypoint(preset.defaultWaypoint);
                setHasSteered(false);
                setSelectedOptionId("balanced");
              }}
            />
          </div>
          <div className="sn-inline-row">
            <Button
              kind={keepOutMode ? "commit" : "framed"}
              label={keepOutMode ? "Click plan/section to drop…" : "+ Place Keep-Out"}
              icon={<Box size={13} />}
              onPress={() => setKeepOutMode((v) => !v)}
            />
            {keepOuts.length > 0 && (
              <Button
                kind="quiet"
                label={`Clear (${keepOuts.length})`}
                onPress={() => setKeepOuts([])}
              />
            )}
          </div>
          <div className="sn-quick-steers">
            <span className="caps text-ink-mute">Quick Steer Probes</span>
            <div className="sn-chip-actions">
              <Button
                kind="quiet"
                label="Clash Girder B-1"
                onPress={() => handleWaypointChange([19.1, 14.5, 11.2])}
              />
              <Button
                kind="quiet"
                label="Pinch CT-2E"
                onPress={() => handleWaypointChange([24.0, 16.2, 9.2])}
              />
              <Button
                kind="quiet"
                label="Clear Mid-Bay"
                onPress={() => handleWaypointChange([24.5, 14.1, 8.6])}
              />
            </div>
          </div>
        </section>

        {/* Fixed selection home (Surface Philosophy I4: never a popover at pointer) */}
        <section className="sn-section">
          <div className="sn-section-head">
            <span className="caps text-ink-2">Selected Subject</span>
            <span className="font-mono text-ink-mute">
              {selectedObstacle ? `#${selectedObstacle.revitId}` : "none"}
            </span>
          </div>
          {selectedObstacle ? (
            <div className="sn-fact-box" data-ground="artifact">
              <div className="sn-fact-title">{selectedObstacle.name}</div>
              <div className="sn-fact-grid font-mono">
                <span>Category</span>
                <span>{selectedObstacle.category}</span>
                <span>Source</span>
                <span>{selectedObstacle.sourceLabel}</span>
                <span>Z-Span</span>
                <span>
                  {formatFeetInches(selectedObstacle.box[2])} →{" "}
                  {formatFeetInches(selectedObstacle.box[5])}
                </span>
                <span>Triangles</span>
                <span>{selectedObstacle.triangles.toLocaleString()}</span>
              </div>
            </div>
          ) : (
            <p className="text-ink-mute">
              Click any obstacle in 3D or plan to inspect without moving camera.
            </p>
          )}
        </section>
      </aside>

      {/* Center Stage: Live 3D Perspective + Synchronized XY Plan & XZ Section */}
      <main className="sn-stage-a">
        {isStale && (
          <div className="sn-stale-banner" data-damage="true">
            <ShieldAlert size={15} data-tone="alarm" />
            <span>
              <strong>HTTP 409 stale:</strong> Model delta on rev {worldRevision} intersected Girder
              B-1 old∪new bounds. Cached steer token <code className="font-mono">{steerToken}</code>{" "}
              invalidated.
            </span>
            <Button kind="commit" label="Re-solve Now" onPress={handleResolveDelta} />
          </div>
        )}
        {commitOutcome && (
          <div className="sn-outcome-strip" data-ground="artifact">
            <OutcomeLine kind={commitOutcome.kind} text={commitOutcome.text} />
          </div>
        )}

        <div className="sn-viewport-primary">
          <Viewport3D
            ref={viewportRef}
            obstacles={obstacles}
            activeRoute={activeRoute}
            secondaryRoutes={options}
            profile={profile}
            waypoint={waypoint}
            waypointDragAxis={waypointDragAxis}
            onWaypointChange={handleWaypointChange}
            selectedObstacleId={selectedObstacleId}
            onSelectObstacle={setSelectedObstacleId}
            witnesses={activeRoute?.witnesses}
            showUnloadedVeil={unloadedCount > 0}
            showClearanceEnvelope={showEnvelope}
            caption={`WP ${waypoint[0].toFixed(1)}′, ${waypoint[1].toFixed(1)}′, Z ${formatFeetInches(waypoint[2])}`}
          />
          <div className="sn-viewport-toolbar">
            <Button
              kind="quiet"
              label="Reset View"
              onPress={() => viewportRef.current?.resetCamera()}
            />
            <span className="sn-drag-cue font-mono">
              <Move3d size={12} /> Drag green WP handle in 3D, Plan, or Section
            </span>
          </div>
        </div>

        <div className="sn-ortho-dock" data-ground="recess">
          <OrthoDraftingView
            axis="plan"
            obstacles={obstacles}
            activeRoute={activeRoute}
            secondaryRoutes={options}
            profile={profile}
            waypoint={waypoint}
            onWaypointChange={handleWaypointChange}
            selectedObstacleId={selectedObstacleId}
            onSelectObstacle={setSelectedObstacleId}
            keepOutPlacementMode={keepOutMode}
            onPlaceKeepOut={handlePlaceKeepOut}
            showUnloadedVeil={unloadedCount > 0}
          />
          <OrthoDraftingView
            axis="elevation"
            obstacles={obstacles}
            activeRoute={activeRoute}
            secondaryRoutes={options}
            profile={profile}
            waypoint={waypoint}
            onWaypointChange={handleWaypointChange}
            selectedObstacleId={selectedObstacleId}
            onSelectObstacle={setSelectedObstacleId}
            keepOutPlacementMode={keepOutMode}
            onPlaceKeepOut={handlePlaceKeepOut}
            showUnloadedVeil={unloadedCount > 0}
          />
        </div>
      </main>

      {/* Right Rail: Ranked Route Options + Exact Triangle Witness Inspector */}
      <aside className="sn-rail-right" data-ground="recess" data-scroll>
        <section className="sn-section">
          <div className="sn-section-head">
            <span className="caps text-ink-2">Ranked 3D Options ({options.length})</span>
            <span className="font-mono text-ink-mute">revit.detail.space-route</span>
          </div>
          <div className="sn-route-list">
            {options.map((opt) => {
              const active = opt.id === activeRoute?.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  className="sn-route-row"
                  aria-selected={active}
                  data-damage={opt.verdict === "HIT" ? "true" : undefined}
                  onClick={() => setSelectedOptionId(opt.id)}
                >
                  <div className="sn-route-row-top">
                    <span className="sn-route-label">
                      <strong>{opt.label}</strong>
                      <span className="text-ink-2">{opt.tag}</span>
                    </span>
                    <Chip tone={verdictTone(opt.verdict)}>{opt.verdict}</Chip>
                  </div>
                  <div className="sn-route-metrics font-mono text-ink-2">
                    <span>{opt.lengthFt.toFixed(1)} ft</span>
                    <span>{opt.bendCount} bends</span>
                    <span>{opt.elevationChanges} ΔZ</span>
                    <span>
                      min{" "}
                      {opt.minClearanceFt !== null ? `${opt.minClearanceFt.toFixed(2)} ft` : "—"}
                    </span>
                  </div>
                  <div className="sn-route-reason text-ink-mute">{opt.clearanceReason}</div>
                </button>
              );
            })}
          </div>
        </section>

        <section className="sn-section">
          <div className="sn-section-head">
            <span className="caps text-ink-2">Segment & Witness Audit</span>
            <span className="font-mono text-ink-mute">
              {activeRoute?.segments.length ?? 0} legs
            </span>
          </div>
          {activeRoute && (
            <>
              <div className="sn-segment-table">
                {activeRoute.segments.map((seg) => (
                  <div
                    key={seg.index}
                    className="sn-segment-row"
                    data-damage={seg.verdict === "HIT" ? "true" : undefined}
                  >
                    <span className="font-mono text-ink-2">L{seg.index + 1}</span>
                    <span className="font-mono">{seg.lengthFt.toFixed(1)}′</span>
                    <Chip tone={verdictTone(seg.verdict)}>{seg.verdict}</Chip>
                    <span className="sn-seg-reason text-ink-2">{seg.reason}</span>
                  </div>
                ))}
              </div>

              <div className="sn-witness-list">
                <div className="sn-section-head">
                  <span className="caps text-ink-2">Exact Triangle Witnesses</span>
                  <span className="font-mono text-ink-mute">{activeRoute.witnesses.length}</span>
                </div>
                {activeRoute.witnesses.length === 0 ? (
                  <div className="sn-clear-note" data-ground="artifact">
                    <CheckCircle2 size={14} data-tone={unloadedCount > 0 ? "caution" : "done"} />
                    <span>
                      0 HIT / 0 NEAR against observed host + 85k IFC link.
                      {unloadedCount > 0 &&
                        ` Honest UNKNOWN held (${unloadedCount} unloaded links).`}
                    </span>
                  </div>
                ) : (
                  activeRoute.witnesses.map((w) => (
                    <button
                      key={w.obstacleId}
                      type="button"
                      className="sn-witness-card"
                      data-damage={w.relation === "HIT" ? "true" : undefined}
                      onClick={() => setSelectedObstacleId(w.obstacleId)}
                    >
                      <div className="sn-witness-top">
                        <strong>{w.name}</strong>
                        <Chip tone={w.relation === "HIT" ? "alarm" : "caution"}>
                          {w.relation} {w.distanceFt.toFixed(2)} ft
                        </Chip>
                      </div>
                      <div className="sn-witness-meta font-mono text-ink-2">
                        <span>{w.category}</span>
                        <span>#{w.revitId}</span>
                        <span>
                          ({w.closestPoint[0].toFixed(1)}, {w.closestPoint[1].toFixed(1)},{" "}
                          {w.closestPoint[2].toFixed(1)})
                        </span>
                      </div>
                    </button>
                  ))
                )}
              </div>
            </>
          )}
        </section>

        <section className="sn-section">
          <div className="sn-section-head">
            <span className="caps text-ink-2">Sidecar Steer Sparkline</span>
            <span className="font-mono text-ink-mute">
              <Layers size={11} style={{ display: "inline", verticalAlign: "-1px" }} /> 23.8 / 768
              MiB
            </span>
          </div>
          <div className="sn-sparkline" aria-label="Steer latency milliseconds">
            {latencyTrace.map((ms, idx) => (
              <div key={idx} className="sn-spark-bar-wrap" title={`${ms.toFixed(2)} ms`}>
                <div
                  className="sn-spark-bar"
                  style={{ height: `${Math.min(100, Math.round((ms / 1.1) * 100))}%` }}
                />
              </div>
            ))}
          </div>
          <div className="sn-spark-foot font-mono text-ink-mute">
            <span>/route/steer median 0.57 ms</span>
            <span>budget &lt; 1.00 ms</span>
          </div>
        </section>
      </aside>
    </div>
  );
}

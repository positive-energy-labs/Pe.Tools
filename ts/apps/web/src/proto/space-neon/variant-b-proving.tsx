/**
 * Variant B — Full-Chain Spatial Perf & Correctness Proving Lab.
 * Hard-nosed engineering diagnostic bench inspecting the 5-stage spatial pipeline
 * (Revit Native -> .pseg/.pman -> HeavyReadCache -> Pe.Space.Engine -> WebGL Scene3D),
 * BVH depth tree, voxel-vs-triangle discrepancy witnesses, unloaded-link honesty audit,
 * and executable regression assertion runner.
 */
import { useMemo, useState } from "react";
import {
  Activity,
  CheckCircle2,
  Cpu,
  Database,
  Play,
  ShieldCheck,
  TriangleAlert,
} from "lucide-react";
import { Button, Chip, Switcher, ValueDiff } from "@pe/ui/write";
import { Slider } from "@pe/ui/tactile";
import {
  BASE_OBSTACLES,
  BENCHMARK_MODES,
  CHADDS_LINKS,
  DISCREPANCY_WITNESSES,
  MODEL_META,
  PROVING_ASSERTIONS,
  ROUTE_PORT_PRESETS,
  type PipelineBenchmarkMode,
} from "./chadds-fixture";
import { buildObstacleBvh, solveCorridorOptions } from "./spatial-math";
import { Viewport3D } from "./viewport-3d";

const PIPELINE_STAGES = [
  { id: 0, name: "Revit Native", sub: "DocumentClock + Geom" },
  { id: 1, name: ".pseg / .pman", sub: "Immutable Schema 8" },
  { id: 2, name: "HeavyReadCache", sub: "Singleflight .bin" },
  { id: 3, name: "Pe.Space.Engine", sub: "23.8 MiB BVH Sidecar" },
  { id: 4, name: "WebGL Scene3D", sub: "244k Tris GPU Batch" },
] as const;

export function VariantBProvingLab() {
  const [modeId, setModeId] = useState<PipelineBenchmarkMode["id"]>("sidecar");
  const [compareModeId, setCompareModeId] = useState<PipelineBenchmarkMode["id"]>("cold-raw");
  const [activeStageIdx, setActiveStageIdx] = useState<number>(3);

  const [bvhDepth, setBvhDepth] = useState<number>(3);
  const [showBvh, setShowBvh] = useState<boolean>(true);
  const [showVoxels, setShowVoxels] = useState<boolean>(true);
  const [activeDiscrepancyId, setActiveDiscrepancyId] = useState<string>(
    DISCREPANCY_WITNESSES[0]!.id,
  );
  const [selectedObstacleId, setSelectedObstacleId] = useState<string | null>("girder-b1");

  const [assertionRunSeq, setAssertionRunSeq] = useState<number>(1);
  const [injectedFault, setInjectedFault] = useState<"none" | "unloaded-lie" | "ram-spike">("none");

  const mode = BENCHMARK_MODES.find((m) => m.id === modeId) ?? BENCHMARK_MODES[3]!;
  const compareMode = BENCHMARK_MODES.find((m) => m.id === compareModeId) ?? BENCHMARK_MODES[0]!;
  const activeWitness =
    DISCREPANCY_WITNESSES.find((w) => w.id === activeDiscrepancyId) ?? DISCREPANCY_WITNESSES[0]!;

  const bvhNodes = useMemo(
    () => (showBvh ? buildObstacleBvh(BASE_OBSTACLES, bvhDepth) : []),
    [showBvh, bvhDepth],
  );

  const sampleRoute = useMemo(() => {
    const preset = ROUTE_PORT_PRESETS[0]!;
    const opts = solveCorridorOptions({
      from: preset.from,
      to: preset.to,
      profile: { widthFt: 2.0, heightFt: 1.33, clearanceFt: 0.33, allow45: true },
      obstacles: BASE_OBSTACLES,
      unloadedLinksCount: 3,
      customWaypoint: null,
    });
    return opts[0] ?? null;
  }, []);

  const evaluatedAssertions = useMemo(() => {
    return PROVING_ASSERTIONS.map((a) => {
      if (injectedFault === "unloaded-lie" && a.id === "a-unknown") {
        return {
          ...a,
          pass: false,
          measured: "CLEAR (FAULT: suppressed 3 unloaded links!)",
        };
      }
      if (injectedFault === "ram-spike" && a.id === "a-ram-cap") {
        return {
          ...a,
          pass: false,
          measured: "814.2 MiB (EXCEEDS 768 MiB LRU CAP)",
        };
      }
      return a;
    });
  }, [injectedFault, assertionRunSeq]);

  const passCount = evaluatedAssertions.filter((a) => a.pass).length;
  const maxStageMs = Math.max(
    1,
    ...compareMode.stages.map((s) => s.ms),
    ...mode.stages.map((s) => s.ms),
  );

  const speedupRatio =
    mode.totalMs > 0 ? `${Math.round(compareMode.totalMs / mode.totalMs).toLocaleString()}×` : "∞";

  return (
    <div className="sn-layout-b" data-variant-root="b">
      {/* Top 5-Stage Pipeline Ribbon */}
      <header className="sn-pipeline-ribbon" data-ground="artifact">
        <div className="sn-ribbon-title">
          <Cpu size={15} className="text-ink-2" />
          <span className="text-title">Spatial Chain Proving Lab</span>
          <span className="font-mono text-ink-mute">SHA {MODEL_META.psc1Sha.slice(0, 12)}</span>
        </div>
        <div className="sn-pipeline-steps" role="tablist" aria-label="5-stage spatial pipeline">
          {PIPELINE_STAGES.map((st) => {
            const stageData = mode.stages[st.id];
            return (
              <button
                key={st.id}
                type="button"
                role="tab"
                aria-selected={activeStageIdx === st.id}
                className="sn-pipeline-node"
                onClick={() => setActiveStageIdx(st.id)}
              >
                <span className="sn-pipeline-step-name">
                  <span className="font-mono text-ink-mute">{st.id + 1}.</span> {st.name}
                </span>
                <span className="sn-pipeline-step-ms font-mono">
                  {stageData ? `${stageData.ms.toFixed(stageData.ms < 10 ? 2 : 1)} ms` : "—"}
                </span>
              </button>
            );
          })}
        </div>
      </header>

      {/* Left Column: Cold-vs-Warm-vs-Sidecar Waterfall & RAM Telemetry */}
      <aside className="sn-col-b-left" data-ground="recess" data-scroll>
        <section className="sn-section">
          <div className="sn-section-head">
            <span className="caps text-ink-2">Measured Run Profile</span>
            <Chip tone="done">
              {speedupRatio} vs {compareMode.shortLabel}
            </Chip>
          </div>
          <div className="sn-mode-matrix">
            {BENCHMARK_MODES.map((m) => (
              <button
                key={m.id}
                type="button"
                className="sn-mode-card"
                aria-pressed={m.id === modeId}
                onClick={() => setModeId(m.id)}
              >
                <div className="sn-mode-card-head">
                  <strong>{m.shortLabel}</strong>
                  <span className="font-mono">
                    {m.totalMs < 10 ? `${m.totalMs.toFixed(2)} ms` : `${m.totalMs.toFixed(1)} ms`}
                  </span>
                </div>
                <div className="sn-mode-card-sub font-mono text-ink-2">
                  <span>{m.geomCalls.toLocaleString()} geom</span>
                  <span>+{m.ramDeltaMiB.toFixed(1)} MiB</span>
                  <span>{m.revitCalls} Revit</span>
                </div>
              </button>
            ))}
          </div>

          <div className="sn-compare-bar">
            <span className="text-ink-2">Baseline diff:</span>
            <Switcher
              label="Comparison baseline"
              value={compareModeId}
              options={[
                { value: "cold-raw", label: "Cold Raw" },
                { value: "cold-stage4", label: "Stage 4" },
                { value: "warm-pseg", label: "Warm .pseg" },
              ]}
              onChange={(v) => setCompareModeId(v)}
            />
          </div>
        </section>

        <section className="sn-section">
          <div className="sn-section-head">
            <span className="caps text-ink-2">
              Stage Waterfall ({mode.shortLabel} vs {compareMode.shortLabel})
            </span>
          </div>
          <div className="sn-waterfall">
            {mode.stages.map((st, idx) => {
              const base = compareMode.stages[idx]!;
              const pct = Math.max(2, Math.round((st.ms / maxStageMs) * 100));
              const basePct = Math.max(2, Math.round((base.ms / maxStageMs) * 100));
              return (
                <div
                  key={st.stage}
                  className="sn-wf-row"
                  aria-selected={activeStageIdx === idx}
                  onClick={() => setActiveStageIdx(idx)}
                >
                  <div className="sn-wf-top">
                    <span>{st.stage}</span>
                    <span className="font-mono">
                      <ValueDiff
                        from={`${base.ms < 10 ? base.ms.toFixed(2) : base.ms.toFixed(1)}ms`}
                        to={`${st.ms < 10 ? st.ms.toFixed(2) : st.ms.toFixed(1)}ms`}
                      />
                    </span>
                  </div>
                  <div className="sn-wf-bars">
                    <div className="sn-wf-bar-base" style={{ width: `${basePct}%` }} />
                    <div className="sn-wf-bar-cur" style={{ width: `${pct}%` }} />
                  </div>
                  <div className="sn-wf-detail text-ink-mute">{st.detail}</div>
                </div>
              );
            })}
          </div>
        </section>

        <section className="sn-section">
          <div className="sn-section-head">
            <span className="caps text-ink-2">Resident Memory Budget</span>
            <span className="font-mono">
              {injectedFault === "ram-spike" ? "814.2" : MODEL_META.sidecarResidentMiB} /{" "}
              {MODEL_META.sidecarMaxMiB} MiB
            </span>
          </div>
          <div
            className="sn-ram-meter"
            data-damage={injectedFault === "ram-spike" ? "true" : undefined}
          >
            <div
              className="sn-ram-fill"
              style={{
                width: `${Math.min(
                  100,
                  ((injectedFault === "ram-spike" ? 814.2 : MODEL_META.sidecarResidentMiB) /
                    MODEL_META.sidecarMaxMiB) *
                    100,
                )}%`,
              }}
            />
          </div>
          <div className="sn-fact-grid font-mono text-ink-2">
            <span>PSC1 Load</span>
            <span>{MODEL_META.sidecarLoadMs} ms</span>
            <span>BVH Build</span>
            <span>{MODEL_META.sidecarBvhBuildMs} ms</span>
            <span>Sweep p50 / p95</span>
            <span>0.340 / 0.770 ms</span>
            <span>Steer p50 / p95</span>
            <span>0.570 / 0.991 ms</span>
          </div>
        </section>
      </aside>

      {/* Center Column: Live 3D BVH & Voxel-vs-Triangle Debugger */}
      <main className="sn-col-b-center">
        <div className="sn-debug-bar" data-ground="artifact">
          <div className="sn-debug-controls">
            <label className="sn-check">
              <input
                type="checkbox"
                checked={showBvh}
                onChange={(e) => setShowBvh(e.target.checked)}
              />
              <span>BVH Tree ({bvhNodes.length} boxes)</span>
            </label>
            <div className="sn-inline-slider">
              <span className="font-mono text-ink-2">Depth {bvhDepth}</span>
              <Slider
                label="BVH tree depth"
                value={bvhDepth}
                min={1}
                max={5}
                step={1}
                onValueChange={setBvhDepth}
              />
            </div>
            <label className="sn-check">
              <input
                type="checkbox"
                checked={showVoxels}
                onChange={(e) => setShowVoxels(e.target.checked)}
              />
              <span>0.5 ft Voxel Grid</span>
            </label>
          </div>
          <Chip tone="caution">Exact-Triangle Witness Mode</Chip>
        </div>

        <div className="sn-viewport-primary">
          <Viewport3D
            obstacles={BASE_OBSTACLES}
            activeRoute={sampleRoute}
            bvhNodes={bvhNodes}
            showVoxelGrid={showVoxels}
            showUnloadedVeil={true}
            highlightWitnessBox={activeWitness.witnessBox}
            selectedObstacleId={selectedObstacleId}
            onSelectObstacle={setSelectedObstacleId}
            darkStage={true}
            caption={`Witness: ${activeWitness.subjectName} · Voxel ${activeWitness.voxelVerdict} vs Exact ${activeWitness.exactTriangleVerdict}`}
          />
        </div>

        {/* Voxel vs Exact-Triangle Discrepancy Inspector */}
        <div className="sn-discrepancy-dock" data-ground="artifact">
          <div className="sn-section-head">
            <span className="caps text-ink-2">
              <TriangleAlert size={12} style={{ display: "inline", verticalAlign: "-1px" }} /> Voxel
              vs. Exact-Triangle Discrepancy Witnesses
            </span>
            <span className="font-mono text-ink-mute">ADR 0025 + ADR 0042</span>
          </div>
          <div className="sn-discrepancy-grid">
            <div className="sn-discrepancy-list">
              {DISCREPANCY_WITNESSES.map((w) => (
                <button
                  key={w.id}
                  type="button"
                  className="sn-disc-item"
                  aria-selected={w.id === activeWitness.id}
                  onClick={() => setActiveDiscrepancyId(w.id)}
                >
                  <div className="sn-disc-head">
                    <strong>{w.subjectName}</strong>
                    <span className="font-mono">
                      {w.voxelVerdict} →{" "}
                      <strong data-tone={w.exactTriangleVerdict === "HIT" ? "alarm" : "caution"}>
                        {w.exactTriangleVerdict}
                      </strong>
                    </span>
                  </div>
                  <div className="font-mono text-ink-mute">{w.refinementAction}</div>
                </button>
              ))}
            </div>
            <div className="sn-disc-detail" data-ground="page">
              <div className="sn-disc-detail-head">
                <strong>{activeWitness.subjectName}</strong>
                <Chip tone={activeWitness.exactTriangleVerdict === "HIT" ? "alarm" : "caution"}>
                  gap{" "}
                  {activeWitness.gapFt >= 0
                    ? `+${activeWitness.gapFt.toFixed(2)}`
                    : activeWitness.gapFt.toFixed(2)}{" "}
                  ft
                </Chip>
              </div>
              <p className="text-ink-2">{activeWitness.explanation}</p>
              <div className="font-mono text-ink-mute">
                Point ({activeWitness.point.map((n) => n.toFixed(2)).join(", ")}) · Action:{" "}
                {activeWitness.refinementAction}
              </div>
            </div>
          </div>
        </div>
      </main>

      {/* Right Column: Unloaded-Link Honesty Audit & Regression Assertion Runner */}
      <aside className="sn-col-b-right" data-ground="recess" data-scroll>
        <section className="sn-section">
          <div className="sn-section-head">
            <span className="caps text-ink-2">
              <Database size={12} style={{ display: "inline", verticalAlign: "-1px" }} /> 5-Link
              Honesty Audit
            </span>
            <Chip tone="caution">3 / 5 Unloaded</Chip>
          </div>
          <div className="sn-link-audit-list">
            {CHADDS_LINKS.map((link) => (
              <div
                key={link.id}
                className="sn-link-row"
                data-ground="artifact"
                data-damage={
                  link.status === "unloaded" && link.overlapsCorridor ? undefined : undefined
                }
              >
                <div className="sn-link-row-top">
                  <strong className="truncate">{link.name}</strong>
                  <Chip tone={link.status === "loaded" ? "done" : "caution"}>
                    {link.status.toUpperCase()}
                  </Chip>
                </div>
                <div className="sn-link-row-meta font-mono text-ink-2">
                  <span>{link.discipline}</span>
                  <span>{link.psegHits}</span>
                </div>
                <div className="text-ink-mute">{link.note}</div>
              </div>
            ))}
          </div>
        </section>

        <section className="sn-section">
          <div className="sn-section-head">
            <span className="caps text-ink-2">
              <ShieldCheck size={12} style={{ display: "inline", verticalAlign: "-1px" }} />{" "}
              Regression Suite
            </span>
            <Chip tone={passCount === evaluatedAssertions.length ? "done" : "alarm"}>
              {passCount} / {evaluatedAssertions.length} PASS
            </Chip>
          </div>

          <div className="sn-inline-row">
            <Button
              kind="commit"
              label={`Run 8 Proofs (#${assertionRunSeq})`}
              icon={<Play size={12} />}
              onPress={() => setAssertionRunSeq((s) => s + 1)}
            />
            <Switcher
              label="Fault injection"
              value={injectedFault}
              options={[
                { value: "none", label: "Clean" },
                { value: "unloaded-lie", label: "Lie CLEAR" },
                { value: "ram-spike", label: "OOM >768M" },
              ]}
              onChange={(v) => setInjectedFault(v)}
            />
          </div>

          <div className="sn-assertion-list">
            {evaluatedAssertions.map((a) => (
              <div
                key={a.id}
                className="sn-assertion-row"
                data-ground="artifact"
                data-damage={!a.pass ? "true" : undefined}
              >
                <div className="sn-assertion-top">
                  <span className="sn-assertion-name">
                    {a.pass ? (
                      <CheckCircle2 size={13} data-tone="done" />
                    ) : (
                      <Activity size={13} data-tone="alarm" />
                    )}
                    <strong>{a.name}</strong>
                  </span>
                  <span className="font-mono text-ink-mute">{a.durationMs}ms</span>
                </div>
                <div className="font-mono text-ink-2">{a.measured}</div>
              </div>
            ))}
          </div>
        </section>
      </aside>
    </div>
  );
}

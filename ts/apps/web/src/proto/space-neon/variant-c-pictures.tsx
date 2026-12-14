/**
 * Variant C — Pea Picture Curator & Visual Evidence Studio.
 * Bounded visual evidence substrate: curated picture deck, live Before/After ghost diff
 * (grounded in /change-picture), cross-document frame identity refusal + trustFrames=1,
 * "What Pea Sees" vs. "What Human Sees" split comparison, live 6-face section box / cut-plane
 * editor, interactive numbered Subject pinboard, deterministic recipe URL, and real PNG export.
 */
import { useMemo, useRef, useState } from "react";
import { Camera, Copy, Download, Eye, MapPin, Scissors, ShieldAlert, Sparkles } from "lucide-react";
import { Button, Chip, OutcomeLine, Switcher } from "@pe/ui/write";
import { Slider } from "@pe/ui/tactile";
import {
  BASE_OBSTACLES,
  MODEL_META,
  PICTURE_RECIPES,
  ROUTE_PORT_PRESETS,
  type Aabb6,
  type ObstacleCategory,
  type Vec3,
} from "./chadds-fixture";
import { buildCorridorPolyline, certifyPolyline, formatFeetInches } from "./spatial-math";
import { Viewport3D, type Viewport3DHandle, type ViewportPin } from "./viewport-3d";

const PRESET_CATEGORIES: Record<
  "all" | "structural" | "nearby-structure" | "subject",
  ReadonlySet<ObstacleCategory>
> = {
  all: new Set([
    "Structural Framing",
    "Structural Columns",
    "Cable Trays",
    "Pipes",
    "Sprinklers",
    "Ducts",
    "Mechanical Equipment",
    "Keep-Out",
  ]),
  structural: new Set(["Structural Framing", "Structural Columns"]),
  "nearby-structure": new Set(["Structural Framing", "Structural Columns", "Cable Trays", "Pipes"]),
  subject: new Set(["Mechanical Equipment"]),
};

export function VariantCPictureStudio() {
  const viewportRef = useRef<Viewport3DHandle>(null);
  const [recipeId, setRecipeId] = useState(PICTURE_RECIPES[0]!.id);
  const recipe = PICTURE_RECIPES.find((r) => r.id === recipeId) ?? PICTURE_RECIPES[0]!;

  const [lensMode, setLensMode] = useState<"solid" | "ghost-diff" | "pea-split">(recipe.mode);
  const [preset, setPreset] = useState<"all" | "structural" | "nearby-structure" | "subject">(
    recipe.preset,
  );
  const [trustFrames, setTrustFrames] = useState(false);

  // Live 6-face section box controls
  const [clipZ, setClipZ] = useState<readonly number[]>([recipe.clip[2], recipe.clip[5]]);
  const [clipX, setClipX] = useState<readonly number[]>([recipe.clip[0], recipe.clip[3]]);
  const [clipY, setClipY] = useState<readonly number[]>([recipe.clip[1], recipe.clip[4]]);

  // Interactive pinboard
  const [pinMode, setPinMode] = useState(false);
  const [customPinsByRecipe, setCustomPinsByRecipe] = useState<
    Record<string, readonly ViewportPin[]>
  >({});
  const [selectedObstacleId, setSelectedObstacleId] = useState<string | null>("girder-b1");
  const [statusBanner, setStatusBanner] = useState<{
    kind: "ok" | "advisory";
    text: string;
  } | null>(null);

  const selectRecipe = (id: string) => {
    const next = PICTURE_RECIPES.find((r) => r.id === id);
    if (!next) return;
    setRecipeId(next.id);
    setLensMode(next.mode);
    setPreset(next.preset);
    setClipX([next.clip[0], next.clip[3]]);
    setClipY([next.clip[1], next.clip[4]]);
    setClipZ([next.clip[2], next.clip[5]]);
    setTrustFrames(false);
    setStatusBanner(null);
  };

  const clipBox: Aabb6 = useMemo(
    () => [
      clipX[0] ?? 0,
      clipY[0] ?? 0,
      clipZ[0] ?? 0,
      clipX[1] ?? 48,
      clipY[1] ?? 34,
      clipZ[1] ?? 14,
    ],
    [clipX, clipY, clipZ],
  );

  const frameRefused = recipe.crossDocument && !trustFrames;

  const profile = useMemo(
    () => ({ widthFt: 2.0, heightFt: 1.33, clearanceFt: 0.33, allow45: true }),
    [],
  );

  const afterRoute = useMemo(() => {
    const p = ROUTE_PORT_PRESETS[0]!;
    const poly = buildCorridorPolyline(p.from, [24.5, 14.1, 8.8], p.to, true);
    return certifyPolyline("after", "SA-7 After", "Proposed", poly, profile, BASE_OBSTACLES, 3);
  }, [profile]);

  const beforeGhostPolyline = useMemo(() => {
    const p = ROUTE_PORT_PRESETS[0]!;
    return buildCorridorPolyline(
      [p.from[0], p.from[1], 11.2],
      [24.0, 15.8, 11.3],
      [p.to[0], p.to[1], 11.2],
      false,
    );
  }, []);

  const pins: readonly ViewportPin[] = useMemo(() => {
    const base: ViewportPin[] = recipe.callouts.map((c) => ({
      id: c.id,
      index: c.index,
      position: c.position,
      label: `${c.subjectName} — ${c.tag}`,
      tone: c.tone,
    }));
    const extras = customPinsByRecipe[recipe.id] ?? [];
    return [...base, ...extras];
  }, [recipe, customPinsByRecipe]);

  const handleAddPin = (worldPos: Vec3) => {
    const existing = customPinsByRecipe[recipe.id] ?? [];
    const nextIndex = recipe.callouts.length + existing.length + 1;
    const nearest = BASE_OBSTACLES.reduce(
      (best, obs) => {
        const cx = (obs.box[0] + obs.box[3]) * 0.5;
        const cy = (obs.box[1] + obs.box[4]) * 0.5;
        const cz = (obs.box[2] + obs.box[5]) * 0.5;
        const d = Math.hypot(cx - worldPos[0], cy - worldPos[1], cz - worldPos[2]);
        return d < best.d ? { d, obs } : best;
      },
      { d: Infinity, obs: BASE_OBSTACLES[0]! },
    ).obs;

    const newPin: ViewportPin = {
      id: `user-pin-${Date.now()}`,
      index: nextIndex,
      position: worldPos,
      label: `${nearest.name} @ Z ${formatFeetInches(worldPos[2])}`,
      tone: "pea",
    };
    setCustomPinsByRecipe((prev) => ({
      ...prev,
      [recipe.id]: [...existing, newPin],
    }));
    setPinMode(false);
    setStatusBanner({
      kind: "ok",
      text: `Pinned footnote [${nextIndex}] anchored to ${nearest.name}.`,
    });
  };

  const recipeUrl = `/change-picture?after=${recipe.afterSha.slice(0, 16)}…&before=${recipe.beforeSha.slice(0, 16)}…&preset=${preset}&clip=${clipBox.map((n) => n.toFixed(1)).join(",")}${trustFrames ? "&trustFrames=1" : ""}`;

  const peaSummaryJson = useMemo(() => {
    return JSON.stringify(
      {
        schema: "pe.spatial.evidence.v2",
        document: MODEL_META.documentName,
        region: MODEL_META.regionName,
        sceneSha256: recipe.afterSha.slice(0, 16) + "…",
        preset,
        clipBoxFt: clipBox.map((n) => Number(n.toFixed(1))),
        frameIdentity: frameRefused
          ? "REFUSED_UNPROVEN"
          : trustFrames
            ? "TRUSTED_OVERRIDE"
            : "VERIFIED_SAME_DOC",
        coverage: {
          complete: false,
          loadedLinks: 2,
          unloadedLinks: 3,
          verdictFloor: "UNKNOWN",
        },
        droppedContextElements: recipe.droppedContext,
        payloadBytes: recipe.evidenceBytes,
        pinnedSubjects: pins.map((p) => ({
          footnote: p.index,
          label: p.label,
          atFt: p.position.map((v) => Number(v.toFixed(1))),
        })),
      },
      null,
      2,
    );
  }, [recipe, preset, clipBox, frameRefused, trustFrames, pins]);

  const handleExportPng = () => {
    const dataUrl = viewportRef.current?.exportPng();
    if (!dataUrl) {
      setStatusBanner({ kind: "advisory", text: "Canvas capture unavailable." });
      return;
    }
    const link = document.createElement("a");
    link.href = dataUrl;
    link.download = `${recipe.id}.png`;
    link.click();
    setStatusBanner({
      kind: "ok",
      text: `Exported standalone PNG (${recipe.id}.png) with live framing.`,
    });
  };

  const handleCopyRecipe = async () => {
    try {
      await navigator.clipboard.writeText(recipeUrl);
      setStatusBanner({
        kind: "ok",
        text: "Copied deterministic Picture Recipe URL to clipboard.",
      });
    } catch {
      setStatusBanner({ kind: "advisory", text: `Recipe URL ready: ${recipeUrl}` });
    }
  };

  return (
    <div className="sn-layout-c" data-variant-root="c">
      {/* Top Studio Header */}
      <header className="sn-topbar" data-ground="artifact">
        <div className="sn-topbar-identity">
          <Camera size={15} className="text-ink-2" />
          <span className="text-title">Pea Picture Curator</span>
          <span className="text-ink-mute">›</span>
          <span>{recipe.title}</span>
          <Chip tone={recipe.author === "pea" ? "pea" : undefined}>
            {recipe.author === "pea" ? "Curated by Pea" : "Human Capture"}
          </Chip>
          <Chip>{(recipe.evidenceBytes / 1024).toFixed(1)} KB bounded</Chip>
        </div>

        <div className="sn-topbar-actions">
          <Switcher
            label="Picture lens mode"
            value={lensMode}
            options={[
              { value: "solid", label: "Solid + Context" },
              { value: "ghost-diff", label: "Ghost Before/After" },
              { value: "pea-split", label: "Human vs. Pea Sight" },
            ]}
            onChange={setLensMode}
          />
          <Button
            kind={pinMode ? "commit" : "framed"}
            label={pinMode ? "Click 3D to Pin…" : "+ Pin Footnote"}
            icon={<MapPin size={13} />}
            onPress={() => setPinMode((v) => !v)}
          />
          <Button
            kind="framed"
            label="Copy Recipe URL"
            icon={<Copy size={13} />}
            onPress={handleCopyRecipe}
          />
          <Button
            kind="commit"
            label="Export PNG"
            icon={<Download size={13} />}
            onPress={handleExportPng}
          />
        </div>
      </header>

      {/* Left Column: Curated Picture Deck */}
      <aside className="sn-rail-left" data-ground="recess" data-scroll>
        <section className="sn-section">
          <div className="sn-section-head">
            <span className="caps text-ink-2">Evidence Contact Sheet</span>
            <span className="font-mono text-ink-mute">{PICTURE_RECIPES.length} pictures</span>
          </div>
          <div className="sn-deck-list">
            {PICTURE_RECIPES.map((item) => (
              <button
                key={item.id}
                type="button"
                className="sn-deck-card"
                aria-selected={item.id === recipe.id}
                data-damage={item.crossDocument ? "true" : undefined}
                onClick={() => selectRecipe(item.id)}
              >
                <div className="sn-deck-top">
                  <strong>{item.title}</strong>
                  <Chip tone={item.author === "pea" ? "pea" : undefined}>{item.author}</Chip>
                </div>
                <p className="text-ink-2">{item.summary}</p>
                <div className="sn-deck-meta font-mono text-ink-mute">
                  <span>{item.timestamp}</span>
                  <span>{(item.evidenceBytes / 1024).toFixed(1)} KB</span>
                  <span>{item.callouts.length} pins</span>
                </div>
              </button>
            ))}
          </div>
        </section>

        <section className="sn-section">
          <div className="sn-section-head">
            <span className="caps text-ink-2">Pinned Footnotes ({pins.length})</span>
            <span className="font-mono text-ink-mute">Named Subjects (I1)</span>
          </div>
          <div className="sn-pin-list">
            {pins.map((pin) => (
              <div key={pin.id} className="sn-pin-row" data-ground="artifact">
                <span
                  className="sn-pin-num font-mono"
                  data-tone={pin.tone === "neutral" ? undefined : pin.tone}
                >
                  [{pin.index}]
                </span>
                <div className="sn-pin-body">
                  <span>{pin.label}</span>
                  <span className="font-mono text-ink-mute">
                    ({pin.position[0].toFixed(1)}′, {pin.position[1].toFixed(1)}′,{" "}
                    {formatFeetInches(pin.position[2])})
                  </span>
                </div>
              </div>
            ))}
          </div>
        </section>
      </aside>

      {/* Center Stage: Live Picture / Ghost Diff / Human-vs-Pea Split */}
      <main className="sn-stage-c">
        {statusBanner && (
          <div className="sn-outcome-strip" data-ground="artifact">
            <OutcomeLine kind={statusBanner.kind} text={statusBanner.text} />
          </div>
        )}

        {frameRefused ? (
          <div className="sn-frame-refusal" data-ground="artifact" data-damage="true">
            <ShieldAlert size={20} data-tone="alarm" />
            <div>
              <strong>Refused: Cross-document coordinate frame unproven</strong>
              <p className="text-ink-2">
                <code>before={recipe.beforeSha.slice(0, 12)}</code> and{" "}
                <code>after={recipe.afterSha.slice(0, 12)}</code> originate from different Revit
                documents and carry no shared frame identity stamp. Drawing them overlaid without
                proof risks silent spatial misalignment.
              </p>
              <div className="sn-inline-row" style={{ marginTop: "8px" }}>
                <Button
                  kind="commit"
                  label="Assert trustFrames=1 (Take on trust)"
                  onPress={() => setTrustFrames(true)}
                />
                <Button
                  kind="quiet"
                  label="Switch to Same-Doc Picture"
                  onPress={() => selectRecipe(PICTURE_RECIPES[0]!.id)}
                />
              </div>
            </div>
          </div>
        ) : (
          <div className={lensMode === "pea-split" ? "sn-split-sight" : "sn-single-sight"}>
            <div className="sn-sight-pane">
              <div className="sn-sight-label" data-ground="artifact">
                <Eye size={13} className="text-ink-2" />
                <strong>What Human Sees</strong>
                <span className="font-mono text-ink-mute">
                  {lensMode === "ghost-diff"
                    ? `Ghost before (${recipe.beforeSha.slice(0, 8)}) → solid after (${recipe.afterSha.slice(0, 8)}) · shift ${recipe.shiftFt.toFixed(2)} ft`
                    : `${recipe.droppedContext.toLocaleString()} distant context elements cropped out`}
                </span>
                {trustFrames && <Chip tone="caution">frames trusted, not checked</Chip>}
              </div>
              <div className="sn-viewport-primary">
                <Viewport3D
                  ref={viewportRef}
                  obstacles={BASE_OBSTACLES}
                  visibleCategories={PRESET_CATEGORIES[preset]}
                  activeRoute={afterRoute}
                  ghostPolyline={lensMode === "ghost-diff" ? beforeGhostPolyline : null}
                  profile={profile}
                  clipBox={clipBox}
                  pins={pins}
                  pinMode={pinMode}
                  onAddPin={handleAddPin}
                  selectedObstacleId={selectedObstacleId}
                  onSelectObstacle={setSelectedObstacleId}
                  showUnloadedVeil={true}
                  initialPose={{
                    azimuth: recipe.cameraAzimuth,
                    elevation: recipe.cameraElevation,
                    distance: recipe.cameraDistance,
                  }}
                  caption={`${recipe.subjectName} · clip Z ${formatFeetInches(clipBox[2])} → ${formatFeetInches(clipBox[5])}`}
                />
              </div>
            </div>

            {lensMode === "pea-split" && (
              <div className="sn-sight-pane sn-pea-pane" data-ground="recess">
                <div className="sn-sight-label" data-ground="artifact">
                  <Sparkles size={13} data-tone="pea" />
                  <strong data-tone="pea">What Pea Sees (Bounded Evidence)</strong>
                  <Chip tone="pea">{(recipe.evidenceBytes / 1024).toFixed(1)} KB JSON</Chip>
                </div>
                <pre className="sn-pea-json font-mono" data-scroll>
                  {peaSummaryJson}
                </pre>
              </div>
            )}
          </div>
        )}

        {/* Deterministic Recipe Footer */}
        <footer className="sn-recipe-bar" data-ground="artifact">
          <span className="caps text-ink-2">Deterministic Recipe Address</span>
          <code className="font-mono text-ink-2 truncate">{recipeUrl}</code>
        </footer>
      </main>

      {/* Right Rail: Section Box, Cut Planes & Visibility Presets */}
      <aside className="sn-rail-right" data-ground="recess" data-scroll>
        <section className="sn-section">
          <div className="sn-section-head">
            <span className="caps text-ink-2">Context Visibility Preset</span>
            <span className="font-mono text-ink-mute">scene/presets.ts</span>
          </div>
          <div className="sn-preset-grid">
            {(
              [
                ["all", "All context"],
                ["structural", "Structural only"],
                ["nearby-structure", "Nearby structure"],
                ["subject", "Subject only"],
              ] as const
            ).map(([val, label]) => (
              <button
                key={val}
                type="button"
                className="sn-preset-btn"
                aria-pressed={preset === val}
                onClick={() => setPreset(val)}
              >
                {label}
              </button>
            ))}
          </div>
        </section>

        <section className="sn-section">
          <div className="sn-section-head">
            <span className="caps text-ink-2">
              <Scissors size={12} style={{ display: "inline", verticalAlign: "-1px" }} /> 6-Face
              Section Box
            </span>
            <Button
              kind="quiet"
              label="Full Room"
              onPress={() => {
                setClipX([0, 48]);
                setClipY([0, 34]);
                setClipZ([0, 14]);
              }}
            />
          </div>

          <div className="sn-slider-row">
            <div className="sn-slider-meta">
              <span>Level Cut Band (Z)</span>
              <span className="font-mono">
                {formatFeetInches(clipBox[2])} → {formatFeetInches(clipBox[5])}
              </span>
            </div>
            <Slider
              label="Z clip band feet"
              value={clipZ}
              min={0}
              max={14}
              step={0.5}
              minStepsBetweenThumbs={2}
              onValueChange={setClipZ}
            />
          </div>

          <div className="sn-slider-row">
            <div className="sn-slider-meta">
              <span>East–West Crop (X)</span>
              <span className="font-mono">
                {clipBox[0].toFixed(0)}′ → {clipBox[3].toFixed(0)}′
              </span>
            </div>
            <Slider
              label="X crop feet"
              value={clipX}
              min={0}
              max={48}
              step={1}
              minStepsBetweenThumbs={4}
              onValueChange={setClipX}
            />
          </div>

          <div className="sn-slider-row">
            <div className="sn-slider-meta">
              <span>South–North Crop (Y)</span>
              <span className="font-mono">
                {clipBox[1].toFixed(0)}′ → {clipBox[4].toFixed(0)}′
              </span>
            </div>
            <Slider
              label="Y crop feet"
              value={clipY}
              min={0}
              max={34}
              step={1}
              minStepsBetweenThumbs={4}
              onValueChange={setClipY}
            />
          </div>
        </section>

        <section className="sn-section">
          <div className="sn-section-head">
            <span className="caps text-ink-2">Provenance & Frame Stamp</span>
          </div>
          <div className="sn-fact-box" data-ground="artifact">
            <div className="sn-fact-grid font-mono">
              <span>Before SHA</span>
              <span>{recipe.beforeSha.slice(0, 10)}…</span>
              <span>After SHA</span>
              <span>{recipe.afterSha.slice(0, 10)}…</span>
              <span>Frame Check</span>
              <span>{frameRefused ? "REFUSED" : trustFrames ? "TRUSTED" : "MATCHED"}</span>
              <span>Unloaded Links</span>
              <span>3 (honest veil)</span>
              <span>Dropped Ctx</span>
              <span>{recipe.droppedContext.toLocaleString()} els</span>
            </div>
          </div>
        </section>
      </aside>
    </div>
  );
}

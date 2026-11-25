/**
 * /change-picture?after=<sha>&before=<sha>[&trustFrames=1]: one frame of the same element from two
 * versions of a model. Each id is a PSC1 artifact `revit.detail.space-scene` wrote; the new version
 * draws solid with its context, the old version's focus draws as a ghost. A typed-URL satellite:
 * the merged view is derived from the two sources on every read and stored nowhere.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import * as THREE from "three";
import { Button } from "@pe/kit/lang/button";
import { useLiveOrbit } from "@pe/kit/lang/live-orbit";
import { OutcomeLine } from "@pe/kit/lang/outcome";
import { datumMaterial } from "@pe/web-kernel/scene/grounds";
import {
  beforeKeep,
  CHANGE,
  changePaint,
  mergeScenes,
  type MergeRefusal,
} from "@pe/web-kernel/scene/merge";
import { boundsOfInstances, frame, type OrbitViewport } from "@pe/web-kernel/scene/orbit";
import type { Layer3D } from "@pe/web-kernel/scene/types";
import { retainSceneMeshes } from "#/scene/scene-data";
import { Scene3D } from "#/scene/scene3d";
import { useSceneArtifact } from "#/scene/use-scene";

const sha = (value: unknown) =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value) ? value : undefined;

export const Route = createFileRoute("/change-picture")({
  validateSearch: (search: Record<string, unknown>) => ({
    after: sha(search.after),
    before: sha(search.before),
    /** Takes "both scenes share one coordinate frame" on trust; nothing checks it. */
    trustFrames: search.trustFrames === 1 || search.trustFrames === true ? true : undefined,
  }),
  component: ChangePicture,
});

const REFUSALS: Record<MergeRefusal, string> = {
  "no-sources": "no scenes",
  "frame-convention-differs": "refused: the scenes use different coordinate conventions",
  "frame-unproven":
    "refused: the scenes come from different documents and carry no frame identity; add trustFrames=1 to take it on trust",
};

/** The straight line between the old and the new focus's box centres, and its length. */
function dimensionOf(scene: Extract<ReturnType<typeof mergeScenes>, { ok: true }>) {
  const centre = (source: number) => {
    const b = boundsOfInstances(scene.meshes, (i) => i.focus && scene.sourceOf(i) === source);
    return b && [(b.minX + b.maxX) / 2, (b.minY + b.maxY) / 2, (b.minZ + b.maxZ) / 2];
  };
  const from = centre(CHANGE.before),
    to = centre(CHANGE.after);
  if (!from || !to) return null;
  const material = datumMaterial();
  const layer: Layer3D = {
    key: "change-dimension",
    build: (group) =>
      void group.add(
        new THREE.Line(
          new THREE.BufferGeometry().setFromPoints([
            new THREE.Vector3(...from),
            new THREE.Vector3(...to),
          ]),
          material,
        ),
      ),
    frame: (_group, at) => (at.ink && material.color.copy(at.ink), false),
  };
  return {
    layers: [layer],
    mid: from.map((v, i) => (v + to[i]!) / 2),
    feet: Math.hypot(...from.map((v, i) => v - to[i]!)),
  };
}

function ChangePicture() {
  const { after, before, trustFrames } = Route.useSearch();
  const a = useSceneArtifact(after ?? null),
    b = useSceneArtifact(before ?? null);
  const merged = useMemo(
    () =>
      a.meshes && a.metadata && b.meshes && b.metadata
        ? mergeScenes(
            [
              { meshes: a.meshes, frame: a.metadata.evidence },
              { meshes: b.meshes, frame: b.metadata.evidence, keep: beforeKeep },
            ],
            { trustFramesMatchAcrossDocuments: trustFrames === true },
          )
        : null,
    [a.meshes, a.metadata, b.meshes, b.metadata, trustFrames],
  );
  const scene = merged?.ok ? merged : null;
  useEffect(() => {
    const lease = retainSceneMeshes([scene?.meshes]);
    return () => lease.release();
  }, [scene?.meshes]);
  const paint = useMemo(() => (scene ? changePaint(scene.sourceOf) : undefined), [scene]);
  const dimension = useMemo(() => (scene ? dimensionOf(scene) : null), [scene]);
  const scope = `${after}:${before}`;
  const [pose, setPose] = useState<{ scope: string; value: OrbitViewport } | null>(null);
  const fitted = useMemo(() => (scene ? frame(scene.meshes.bounds) : null), [scene]);
  const orbit = useLiveOrbit(
    pose?.scope === scope ? pose.value : fitted,
    (value) => setPose({ scope, value }),
    scene?.meshes,
  );
  const still = useRef<(() => Promise<Blob>) | null>(null);
  const [label, setLabel] = useState<[number, number] | null>(null);

  const error = a.error ?? b.error;
  const status =
    !after || !before
      ? "name two scene artifacts: ?after=<sha>&before=<sha>"
      : error
        ? `scene: ${error instanceof Error ? error.message : JSON.stringify(error)}`
        : merged && !merged.ok
          ? REFUSALS[merged.refusal]
          : null;
  const notes = scene
    ? [
        scene.dropped[CHANGE.before] ? `${scene.dropped[CHANGE.before]} old context not drawn` : "",
        scene.frames === "trusted" ? "frames trusted, not checked" : "",
      ].filter(Boolean)
    : [];
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-2 p-2">
        <Button
          label="PNG"
          refusal={scene ? null : "No picture yet"}
          onPress={async () => {
            const png = await still.current?.();
            if (!png) return;
            const link = document.createElement("a");
            link.href = URL.createObjectURL(png);
            link.download = "change-picture.png";
            link.click();
            URL.revokeObjectURL(link.href);
          }}
        >
          PNG
        </Button>
        {status ? (
          <OutcomeLine kind={error || merged ? "error" : "advisory"} label={status} />
        ) : null}
        {notes.length ? <OutcomeLine kind="advisory" label={notes.join(" / ")} /> : null}
      </div>
      <Scene3D
        readout={null}
        className="flex-1"
        meshes={scene?.meshes ?? null}
        orbit={orbit}
        paintOf={paint}
        layers={dimension?.layers}
        still={still}
        onProject={(project, _size, _ray, moving) => {
          if (!moving) setLabel(dimension ? project(dimension.mid) : null);
        }}
      >
        {dimension && label ? (
          <span
            className="t-small text-ink-2 pointer-events-none absolute"
            style={{ left: label[0], top: label[1] }}
          >
            {dimension.feet.toFixed(2)} ft
          </span>
        ) : null}
      </Scene3D>
    </div>
  );
}

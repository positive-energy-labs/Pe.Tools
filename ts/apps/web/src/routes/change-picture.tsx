/**
 * /change-picture?after=<sha>&before=<sha>[&trustFrames=1]: one frame of the same element from two
 * versions of a model. Each id is a PSC1 artifact `revit.detail.space-scene` wrote; the new version
 * draws solid with its context, the old version's focus draws as a ghost. A typed-URL satellite:
 * the merged view is derived from the two sources on every read and stored nowhere.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { LineSegments2 } from "three/addons/lines/LineSegments2.js";
import { createFileRoute } from "@tanstack/react-router";
import { Button } from "@pe/kit/lang/button";
import { useLiveOrbit } from "@pe/kit/lang/live-orbit";
import { OutcomeLine } from "@pe/kit/lang/outcome";
import { inkOf } from "@pe/web-kernel/scene/ink";
import { markFrame, markLines } from "@pe/web-kernel/scene/marks";
import {
  beforeKeep,
  CHANGE,
  changePaint,
  focusBox,
  focusReach,
  mergeScenes,
  nearFocus,
  obstaclesOf,
  type MergeRefusal,
} from "@pe/web-kernel/scene/merge";
import { boundsOfInstances, frame, type OrbitViewport } from "@pe/web-kernel/scene/orbit";
import { fitSection, sectionVolume } from "@pe/web-kernel/scene/section";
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

/**
 * The distance between the old and the new focus's box centres, drawn as a drafting dimension: the
 * line stands at `top`, clear above both focus boxes (between the centres, or at a box face, the
 * context can bury it), on two witness lines.
 */
function dimensionOf(scene: Extract<ReturnType<typeof mergeScenes>, { ok: true }>, top: number) {
  type Point = [number, number, number];
  const centre = (source: number): Point | null => {
    const b = boundsOfInstances(scene.meshes, (i) => i.focus && scene.sourceOf(i) === source);
    return b && [(b.minX + b.maxX) / 2, (b.minY + b.maxY) / 2, (b.minZ + b.maxZ) / 2];
  };
  const from = centre(CHANGE.before),
    to = centre(CHANGE.after);
  if (!from || !to) return null;
  const up = ([x, y]: Point): Point => [x, y, top];
  const layer: Layer3D = {
    key: "change-dimension",
    build: (group) => {
      const lines = markLines(
        [
          [from, up(from)],
          [up(from), up(to)],
          [up(to), to],
        ],
        inkOf("ink"),
      );
      // Annotation, not geometry: it reads over the obstacle, as its label does.
      lines.traverse((o) => {
        if (o instanceof LineSegments2) o.material.depthTest = false;
      });
      group.add(lines);
    },
    frame: markFrame,
  };
  return {
    layers: [layer],
    mid: up([(from[0] + to[0]) / 2, (from[1] + to[1]) / 2, top]),
    feet: Math.hypot(from[0] - to[0], from[1] - to[1], from[2] - to[2]),
  };
}

/** The picture with every `[data-in-png]` line over it drawn in, each where and as the page shows
 * it, so the file stands alone. The WebGL take has no ground of its own; the page's is filled in. */
async function withLines(png: Blob, host: Element) {
  const image = await createImageBitmap(png);
  const canvas = document.createElement("canvas");
  canvas.width = image.width;
  const box = host.getBoundingClientRect();
  if (box.width === 0) return png;
  const scale = image.width / box.width;
  canvas.height = Math.max(image.height, Math.ceil(box.height * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) return png;
  ctx.fillStyle = getComputedStyle(document.body).backgroundColor;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(image, 0, 0);
  ctx.textBaseline = "top";
  for (const line of host.querySelectorAll("[data-in-png]")) {
    const at = line.getBoundingClientRect(),
      style = getComputedStyle(line);
    ctx.font = `${style.fontWeight} ${parseFloat(style.fontSize) * scale}px ${style.fontFamily}`;
    ctx.fillStyle = style.color;
    ctx.fillText(line.textContent ?? "", (at.left - box.left) * scale, (at.top - box.top) * scale);
  }
  return new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
}

function ChangePicture() {
  const { after, before, trustFrames } = Route.useSearch();
  const a = useSceneArtifact(after ?? null),
    b = useSceneArtifact(before ?? null);
  // Crop and camera share one box: the old and new focus, grown by the focus's own reach.
  const focus = useMemo(
    () => (a.meshes && b.meshes ? focusBox([a.meshes, b.meshes]) : null),
    [a.meshes, b.meshes],
  );
  const reach = focus ? focusReach(focus) : 0;
  const merged = useMemo(
    () =>
      a.meshes && a.metadata && b.meshes && b.metadata
        ? mergeScenes(
            [
              {
                meshes: a.meshes,
                frame: a.metadata.evidence,
                keep: focus ? nearFocus(a.meshes, focus) : undefined,
              },
              { meshes: b.meshes, frame: b.metadata.evidence, keep: beforeKeep },
            ],
            { trustFramesMatchAcrossDocuments: trustFrames === true },
          )
        : null,
    [a.meshes, a.metadata, b.meshes, b.metadata, trustFrames, focus],
  );
  const scene = merged?.ok ? merged : null;
  useEffect(() => {
    const lease = retainSceneMeshes([scene?.meshes]);
    return () => lease.release();
  }, [scene?.meshes]);
  // Obstacles come from the new version's context (it owns the merged keys).
  const obstacles = useMemo(() => {
    const old = b.meshes && boundsOfInstances(b.meshes, (i) => i.focus);
    const now = a.meshes && boundsOfInstances(a.meshes, (i) => i.focus);
    return a.meshes && old && now ? obstaclesOf(a.meshes, old, now) : new Set<string>();
  }, [a.meshes, b.meshes]);
  const paint = useMemo(
    () => (scene ? changePaint(scene.sourceOf, obstacles) : undefined),
    [scene, obstacles],
  );
  // Half the reach above the focus top: clear of both focus boxes, inside the section box (full reach).
  const dimension = useMemo(
    () => (scene && focus ? dimensionOf(scene, focus.maxZ + reach / 2) : null),
    [scene, focus, reach],
  );
  const scope = `${after}:${before}`;
  const [pose, setPose] = useState<{ scope: string; value: OrbitViewport } | null>(null);
  // One box crops, sections and frames: the old and new focus grown by the reach. Camera rule: the
  // house's default bearing (LOOK.camera), fitted to that box, never to the whole scene.
  const box = useMemo(() => (focus ? fitSection(focus, reach) : null), [focus, reach]);
  const clipVolume = useMemo(
    () => (scene && box ? sectionVolume(box, scene.meshes.bounds) : null),
    [scene, box],
  );
  // The viewport's own aspect: framed at 1, a 2:1 picture fills less than half its width.
  const [aspect, setAspect] = useState(1);
  const fitted = useMemo(
    () =>
      scene
        ? frame(
            scene.meshes.bounds,
            box?.kind === "box" ? box.bounds : scene.meshes.bounds,
            undefined,
            aspect,
          )
        : null,
    [scene, box, aspect],
  );
  const orbit = useLiveOrbit(
    pose?.scope === scope ? pose.value : fitted,
    (value) => setPose({ scope, value }),
    scene?.meshes,
  );
  const still = useRef<(() => Promise<Blob>) | null>(null);
  const [label, setLabel] = useState<[number, number] | null>(null);
  const picture = useRef<HTMLDivElement>(null);
  const subject = scene?.meshes.instances.find((i) => i.focus);
  const caption =
    subject && dimension && after && before
      ? `${subject.category} ${subject.revitId ?? subject.uniqueId} / ${before.slice(0, 8)} to ${after.slice(0, 8)} / centre moved ${dimension.feet.toFixed(2)} ft`
      : null;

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
        scene.dropped[CHANGE.after]
          ? `${scene.dropped[CHANGE.after]} context beyond ${reach.toFixed(2)} ft of the change not drawn`
          : "",
        scene.dropped[CHANGE.before] ? `${scene.dropped[CHANGE.before]} old context not drawn` : "",
        `${obstacles.size} linked elements the old position met and the new does not, by box`,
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
            const host = picture.current;
            const take = await still.current?.();
            const png = take && host ? await withLines(take, host) : take;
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
      <div ref={picture} className="flex min-h-0 flex-1 flex-col">
        <Scene3D
          readout={null}
          className="flex-1"
          meshes={scene?.meshes ?? null}
          orbit={orbit}
          paintOf={paint}
          contextMode="lines"
          clipVolume={clipVolume}
          layers={dimension?.layers}
          still={still}
          onProject={(project, size, _ray, moving) => {
            const ratio = Math.round((size.width / size.height) * 100) / 100;
            if (size.height && ratio !== aspect) setAspect(ratio);
            if (!moving) setLabel(dimension ? project(dimension.mid) : null);
          }}
        >
          {dimension && label ? (
            <span
              data-in-png
              className="t-small text-ink pointer-events-none absolute"
              style={{ left: label[0], top: label[1] }}
            >
              {dimension.feet.toFixed(2)} ft
            </span>
          ) : null}
        </Scene3D>
        {caption ? (
          <div className="shrink-0 px-2 py-1">
            <span data-in-png className="t-small text-ink-2">
              {caption}
            </span>
          </div>
        ) : null}
      </div>
    </div>
  );
}

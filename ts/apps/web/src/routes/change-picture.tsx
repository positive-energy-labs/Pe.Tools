import { useMemo, useRef, useState } from "react";
import { LineSegments2 } from "three/addons/lines/LineSegments2.js";
import { createFileRoute } from "@tanstack/react-router";
import { Button, OutcomeLine } from "@pe/ui/write";
import { useLiveOrbit } from "#/scene/live-orbit";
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
import { Scene3D } from "#/scene/scene3d";
import { useSceneSource } from "#/scene/scene-source";

const sha = (value: unknown) =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value) ? value : undefined;

export const Route = createFileRoute("/change-picture")({
  validateSearch: (search: Record<string, unknown>) => ({
    after: sha(search.after),
    before: sha(search.before),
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
  const a = useSceneSource(after ? { kind: "digest", id: after } : null),
    b = useSceneSource(before ? { kind: "digest", id: before } : null);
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
  const obstacles = useMemo(() => {
    const old = b.meshes && boundsOfInstances(b.meshes, (i) => i.focus);
    const now = a.meshes && boundsOfInstances(a.meshes, (i) => i.focus);
    return a.meshes && old && now ? obstaclesOf(a.meshes, old, now) : new Set<string>();
  }, [a.meshes, b.meshes]);
  const paint = useMemo(
    () => (scene ? changePaint(scene.sourceOf, obstacles) : undefined),
    [scene, obstacles],
  );
  const dimension = useMemo(
    () => (scene && focus ? dimensionOf(scene, focus.maxZ + reach / 2) : null),
    [scene, focus, reach],
  );
  const scope = `${after}:${before}`;
  const [pose, setPose] = useState<{ scope: string; value: OrbitViewport } | null>(null);
  const box = useMemo(() => (focus ? fitSection(focus, reach) : null), [focus, reach]);
  const clipVolume = useMemo(
    () => (scene && box ? sectionVolume(box, scene.meshes.bounds) : null),
    [scene, box],
  );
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
        />
        {status ? (
          <OutcomeLine kind={error || merged ? "error" : "advisory"} text={status} />
        ) : null}
        {notes.length ? <OutcomeLine kind="advisory" text={notes.join(" / ")} /> : null}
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
              className="pointer-events-none absolute text-small text-ink"
              style={{ left: label[0], top: label[1] }}
            >
              {dimension.feet.toFixed(2)} ft
            </span>
          ) : null}
        </Scene3D>
        {caption ? (
          <div className="shrink-0 px-2 py-1">
            <span data-in-png className="text-small text-ink-2">
              {caption}
            </span>
          </div>
        ) : null}
      </div>
    </div>
  );
}

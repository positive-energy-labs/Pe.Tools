import { useMemo, useState } from "react";
import type { DocumentKey, PicturePage } from "@pe/host-contracts/agent";
import type { PlanPicture, XY } from "@pe/host-contracts/agent/slots";
import { subjectName } from "@pe/host-contracts/agent/subject-ref";
import { ArtifactFrame, Pane } from "@pe/ui/pane";
import { useMention } from "@pe/web-kernel/attention";
import { runtimeStreamUrl } from "@pe/web-kernel/host/runtime";
import { boundsOf } from "@pe/web-kernel/lib/affine-frame";
import type { LayerOption, PictureParts } from "@pe/web-kernel/scene/picture/content";
import { PLAN_CLICK_PX, usePlaneViewport } from "@pe/web-kernel/scene/use-plane-viewport";
import { Picture, type PicturePane } from "#/scene/picture/picture";
import { PlanImageLayer, planCorners } from "#/scene/plan-image";
import { DigestChanges, digestOutlines } from "./digest-changes";

const pathOf = (rings: readonly (readonly XY[])[]) =>
  rings
    .filter((ring) => ring.length >= 3)
    .map((ring) => `M${ring.map(([x, y]) => `${x},${y}`).join("L")}Z`)
    .join("");

/**
 * Plain plan `<Picture>` wrapper over `scene/` (ADR 0067, Contract 3).
 * Preserves camera/viewport pose in TanStack Router search params via `pose` / `onPose`.
 */
export function PlanPictureView({
  plan,
  name,
  viewport,
  onViewport,
  selected,
  onSelect,
}: {
  readonly plan: PlanPicture;
  readonly name: string;
  readonly viewport: PicturePage["viewport"];
  readonly onViewport: (next: PicturePage["viewport"]) => void;
  readonly selected: ReadonlySet<string>;
  readonly onSelect: (subject: string) => void;
}) {
  const mention = useMention();
  const { raster, polygons } = plan;
  const points = polygons.flatMap(({ rings }) => rings.flat());
  if (raster) points.push(...planCorners(raster));
  const fit = points.length ? boundsOf(points.map(([x, y]): XY => [x, -y])) : null;
  const { view, setHost, handlers, readout, dragging, dragDistance } = usePlaneViewport(
    viewport?.kind === "plane" ? viewport : null,
    fit,
    onViewport,
    null,
  );
  const { scale, tx, ty } = view;
  return (
    <ArtifactFrame>
      <div
        ref={setHost}
        data-picture="plan"
        className="relative size-full min-h-0 overflow-hidden"
        style={{ cursor: dragging ? "grabbing" : "grab" }}
        {...handlers}
        onDoubleClick={() => onViewport(null)}
      >
        {fit ? (
          <svg width="100%" height="100%" role="group" aria-label={name}>
            {raster && (
              <PlanImageLayer
                plan={
                  raster.href.startsWith("/captures/")
                    ? { ...raster, href: runtimeStreamUrl(raster.href) }
                    : raster
                }
                frame={{ scale, toViewport: ([x, y]) => [tx + scale * x, ty - scale * y] }}
              />
            )}
            <g transform={`matrix(${scale},0,0,${-scale},${tx},${ty})`}>
              {polygons.map(({ subject, rings, ink = "viz-3" }, index) => {
                const d = pathOf(rings);
                if (!d) return null;
                const colour = /^#[0-9a-f]{6}$/i.test(ink) ? ink : `var(--${ink})`;
                const pick = () => onSelect(subject);
                return (
                  <path
                    key={`${subject}:${index}`}
                    {...mention(subject)}
                    role="button"
                    aria-label={subjectName(subject)}
                    tabIndex={0}
                    data-selected={selected.has(subject) || undefined}
                    d={d}
                    fillRule="evenodd"
                    fill={`color-mix(in srgb, ${colour} 15%, transparent)`}
                    stroke={colour}
                    vectorEffect="non-scaling-stroke"
                    pointerEvents="visibleFill"
                    onClick={() => {
                      if (dragDistance.current < PLAN_CLICK_PX) pick();
                    }}
                    onKeyDown={(event) => {
                      if (event.key !== "Enter" && event.key !== " ") return;
                      event.preventDefault();
                      pick();
                    }}
                  />
                );
              })}
            </g>
          </svg>
        ) : (
          <p role="status">No plan geometry</p>
        )}
        {readout}
      </div>
    </ArtifactFrame>
  );
}

const DEFAULT_LAYERS: readonly LayerOption[] = [{ key: "meshes", label: "meshes", chord: "M" }];
const NO_IDS: readonly number[] = [];

/**
 * Plain 3D model `<Picture>` wrapper over `scene/picture/picture` (ADR 0067, Contract 3).
 * Preserves full camera pose (`sceneView`, `viewport`, `layers`, `context`, `encoding`, `section`,
 * `selected`, `issue`) in TanStack Router search params so 3D deep links survive reload and sharing.
 * Selection authority stays in the route's `WorkRoute` `AttentionScope`.
 */
export function ModelPictureView({
  doc,
  name,
  page,
  onPage,
  parts,
  compareDigests = false,
}: {
  readonly doc: DocumentKey | null;
  readonly name: string;
  readonly page: PicturePage;
  readonly onPage: (patch: Partial<PicturePage>) => void;
  readonly parts: PictureParts;
  readonly compareDigests?: boolean;
}) {
  const [comparison, setComparison] = useState<{
    doc: DocumentKey | null;
    changes: Parameters<typeof digestOutlines>[0];
  } | null>(null);
  const changes = comparison?.doc === doc ? comparison.changes : null;
  const outlines = useMemo(() => changes && digestOutlines(changes), [changes]);

  const walked = parts.focus?.walked;
  const near = parts.focus?.near;
  const focus = useMemo(() => ({ walked: walked ?? NO_IDS, near: near ?? NO_IDS }), [walked, near]);
  const layers = useMemo(
    () => (outlines ? [...(parts.layers ?? []), outlines] : parts.layers),
    [parts.layers, outlines],
  );

  const follows = parts.source ?? { version: "", current: true };
  const { focus: _focus, layerOptions, source: _source, label, jump, ...content } = parts;
  return (
    <Picture
      source={{
        native: follows.current && doc && follows.version ? doc : null,
        doc,
        version: follows.version,
        label: label ?? name,
        refreshing: !follows.current,
      }}
      page={page}
      setPage={onPage}
      renderPane={renderPane}
      jump={jump}
      content={{
        ...content,
        focus,
        layers,
        layerOptions: layerOptions ?? DEFAULT_LAYERS,
        furniture: {
          ...content.furniture,
          actions: (
            <>
              {content.furniture?.actions}
              {compareDigests && doc && (
                <DigestChanges
                  key={doc}
                  documentKey={doc}
                  changes={changes}
                  onChanges={(next) => setComparison(next ? { doc, changes: next } : null)}
                />
              )}
            </>
          ),
        },
      }}
    />
  );
}

/** The picture's frame: pane's `Pane` wearing the head the picture declares; its help is its manual region's. */
const renderPane: PicturePane = (body, head) => (
  <Pane
    id="picture"
    title={typeof head.title === "string" ? head.title : "Picture"}
    help={head.help}
    actions={head.actions}
    scroll="clip"
    body="flush"
  >
    {body}
  </Pane>
);

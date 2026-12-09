import * as Atom from "effect/reactivity/Atom";
import { useMemo, useState, type ReactNode } from "react";
import type { DocumentKey, PicturePage } from "@pe/agent-contracts";
import type { Finding, Mark, PlanPicture, XY } from "@pe/agent-contracts/slots";
import { type SubjectKey, useMention } from "@pe/web-kernel/attention";
// Dated exception (ADR 0069, closes when the scene ports): the model `Picture` hands its furniture
// (modes, layers, floaters, legend, readout, subject box) as kit `Pane` props, so its frame stays kit.
import { Pane } from "@pe/kit/lang/pane";
import type { TeachingPaneRender } from "@pe/kit/lang/teaching-layout";
import { ArtifactFrame } from "@pe/ui/pane";
import { useElementIndex } from "@pe/web-kernel/element-index";
import { runtimeStreamUrl } from "@pe/web-kernel/host/runtime";
import { boundsOf } from "@pe/web-kernel/lib/affine-frame";
import { boundsOfInstances, boundsOfPoints, center } from "@pe/web-kernel/scene/orbit";
import {
  type LayerOption,
  type PictureLayer,
  type PictureLine,
  type PictureOverlayFrame,
} from "@pe/web-kernel/scene/picture/content";
import type { SceneMeshes } from "@pe/web-kernel/scene/types";
import { PLAN_CLICK_PX, usePlaneViewport } from "@pe/web-kernel/scene/use-plane-viewport";
import { Picture } from "#/scene/picture/picture";
import { PlanImageLayer, planCorners } from "#/scene/plan-image";
import { subjectName } from "../../../../packages/agent-contracts/src/subject-ref.ts";
import "#/ui.css";
import { DigestChanges, digestOutlines } from "./digest-changes";
import {
  elementRefOf,
  markLayer,
  resolveFindingMark,
  type CapturedGeometry,
  type PictureParts,
} from "./picture-parts";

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

const FINDINGS: LayerOption = { key: "findings", label: "findings" };
const KERNEL_LAYERS: readonly LayerOption[] = [
  { key: "meshes", label: "meshes", chord: "M" },
  FINDINGS,
];

function capturedOf(
  meshes: SceneMeshes | null,
  lines: readonly PictureLine[],
  marks: readonly Mark[],
): CapturedGeometry[] {
  const refs = new Set(
    marks.flatMap((mark) => (typeof mark.at === "string" ? [mark.at, elementRefOf(mark.at)] : [])),
  );
  return [...refs].flatMap((ref) => {
    const b =
      (meshes && boundsOfInstances(meshes, (instance) => instance.key === ref)) ??
      boundsOfPoints(lines.filter((line) => line.key === ref).flatMap((line) => line.points));
    return b
      ? [
          {
            ref,
            point: center(b),
            box: { min: [b.minX, b.minY, b.minZ], max: [b.maxX, b.maxY, b.maxZ] },
          } satisfies CapturedGeometry,
        ]
      : [];
  });
}

/**
 * Plain 3D model `<Picture>` wrapper over `scene/picture/picture` (ADR 0067, Contract 3).
 * Preserves full camera pose (`sceneView`, `viewport`, `layers`, `context`, `encoding`, `section`,
 * `selected`, `issue`) in TanStack Router search params so 3D deep links survive reload and sharing.
 */
export function ModelPictureView({
  doc,
  name,
  page,
  onPage,
  parts,
  compareDigests = false,
  findings = [],
  scopedRefs = [],
  evaluation = "",
  current = true,
}: {
  readonly doc: DocumentKey | null;
  readonly name: string;
  readonly page: PicturePage;
  readonly onPage: (patch: Partial<PicturePage>) => void;
  readonly parts: PictureParts;
  readonly compareDigests?: boolean;
  readonly findings?: readonly Finding[];
  readonly scopedRefs?: readonly string[];
  readonly evaluation?: string;
  readonly current?: boolean;
}) {
  const [comparison, setComparison] = useState<{
    doc: DocumentKey | null;
    changes: Parameters<typeof digestOutlines>[0];
  } | null>(null);
  const changes = comparison?.doc === doc ? comparison.changes : null;
  const outlines = useMemo(() => changes && digestOutlines(changes), [changes]);
  const elements = useElementIndex();

  const ids = useMemo(
    () => (page.selected ? page.selected.split(",").filter(Boolean) : []),
    [page.selected],
  );
  const selection = useMemo(
    () =>
      Atom.make<ReadonlySet<SubjectKey>>(
        new Set(ids.filter((id): id is SubjectKey => id.includes(":"))),
      ),
    [ids],
  );

  const scoped = scopedRefs.map((ref) => elements.idOf(elementRefOf(ref))).filter(Number.isFinite);
  const focusKey = JSON.stringify([scoped, parts.focus?.walked ?? [], parts.focus?.near ?? []]);
  const focus = useMemo(() => {
    const [own, walked, near] = JSON.parse(focusKey) as [number[], number[], number[]];
    return { walked: [...new Set([...own, ...walked])], near };
  }, [focusKey]);

  const lines = parts.lines;
  const findingsLayer = useMemo<PictureLayer[]>(
    () =>
      findings.length
        ? [
            {
              key: "findings",
              toggle: FINDINGS.key,
              draw: ({ meshes }) =>
                findings.flatMap((finding) => {
                  const own: Mark = finding.mark ?? { kind: "ring", at: finding.subject };
                  return (
                    markLayer(
                      resolveFindingMark(finding, capturedOf(meshes, lines, [own])),
                      `finding:${finding.id}`,
                    ) ?? []
                  );
                }),
            },
          ]
        : [],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [JSON.stringify(findings), lines],
  );
  const layers = useMemo(
    () => [...(parts.layers ?? []), ...findingsLayer, ...(outlines ? [outlines] : [])],
    [parts.layers, findingsLayer, outlines],
  );
  const options = parts.layerOptions ?? KERNEL_LAYERS;
  const layerOptions = useMemo(
    () =>
      options.some((option) => option.key === FINDINGS.key) ? options : [...options, FINDINGS],
    [options],
  );
  const overlay = (frame: PictureOverlayFrame) => <>{parts.overlay?.(frame)}</>;

  const follows = parts.source ?? { version: evaluation, current };
  const { focus: _focus, layerOptions: _options, source: _source, label, jump, ...content } = parts;
  return (
    <Picture
      selection={selection}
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
        layerOptions,
        overlay,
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

const renderPane: TeachingPaneRender = (body, furniture) => (
  <PictureFrame furniture={furniture}>{body}</PictureFrame>
);

function PictureFrame({
  furniture,
  children,
}: {
  furniture: Parameters<TeachingPaneRender>[1];
  children: ReactNode;
}) {
  const [open, setOpen] = useState(true);
  const { legend, floaters = [], ...rest } = furniture ?? {};
  const all =
    legend == null || legend === false
      ? floaters
      : [
          ...floaters,
          {
            key: "legend",
            kind: "legend" as const,
            label: "legend",
            place: "bl" as const,
            open,
            onOpenChange: setOpen,
            render: () => legend,
          },
        ];
  return (
    <Pane picture scroll="clip" flush {...rest} floaters={all} legend={null}>
      {children}
    </Pane>
  );
}

import { declutter } from "@pe/web-kernel/declutter";
/**
 * The model picture's annotation layer: real DOM over the meshes, re-projected every frame the
 * camera moves (`Scene3D.onProject`, or a fit with no meshes). Labels, numbered finding marks, the
 * selection halo and, behind `centrelines` (off by default), the centreline strokes and nodes. The
 * SVG lets the pointer through to the canvas; only its hit targets take it. Every hit target that
 * stands for an element declares the displayed observation's member, so right-click and BX answer.
 */
import { useContext, useMemo, type ReactNode } from "react";

import type { DuctFinding } from "@pe/ducts-contract/finding";
import { useRevitSubjectProps } from "@pe/web-kernel/revit/element-menu";
import type { StageIssue } from "@pe/ducts-domain/stage-issue";
import type { Project, Size } from "@pe/web-kernel/scene/projection";

import {
  dashOf,
  ink,
  issueInk,
  nodeInk,
  strokeOf,
  type DuctNode,
  type Encoding,
  type Issue,
} from "./encoding.tsx";
import type { Scene } from "./scene.ts";
import { pathOf, SubjectLabels } from "./subject-labels.tsx";
// Dated exception (ADR 0069, closes at ub-delete-kit): the surface's go-to is kit's subject scope.
import { SubjectTextContext } from "@pe/web-kernel/attention";
import { useElementAttention } from "@pe/web-kernel/scene/attention";
import { useMention } from "@pe/web-kernel/attention";
import { Footnotes, useFootnotes, type FootnoteProject } from "@pe/web-kernel/scene/footnotes";
import { useElementIndex } from "@pe/web-kernel/element-index";

export type Ruling =
  | { kind: "inferred"; n: number; at: number; finding: DuctFinding }
  | { kind: "issue"; n: number; at: number; issue: Issue };

/** A label at a model point: a leg's total, or a terminal's path total. */
export type Label = {
  key: string;
  at: readonly number[];
  text: string;
  priced: boolean;
  ids: readonly number[];
  /** A neighbouring system's name, independently toggled by `stub-labels`. */
  stub?: boolean;
};

type Point = { x: number; y: number };

const GLYPH = 4;
const PIN = 8;
const HIT: React.CSSProperties = { pointerEvents: "auto", cursor: "pointer" };

/** Each node kind's glyph, centred on 0,0 in screen px. */
function Glyph({ kind, ink }: { kind: DuctNode["kind"]; ink: string }) {
  const g = GLYPH;
  switch (kind) {
    case "equipment":
      return <rect x={-g * 1.5} y={-g * 1.5} width={g * 3} height={g * 3} fill={ink} />;
    case "terminal":
      return <path d={`M0 ${-g * 1.4}L${g * 1.3} ${g}L${-g * 1.3} ${g}Z`} fill={ink} />;
    case "cap":
      return (
        <path d={`M${-g} ${-g}L${g} ${g}M${g} ${-g}L${-g} ${g}`} stroke={ink} strokeWidth={2} />
      );
    case "accessory":
      return (
        <path d={`M0 ${-g}L${g} 0L0 ${g}L${-g} 0Z`} fill="none" stroke={ink} strokeWidth={1.5} />
      );
    default:
      return <circle r={g * 0.5} fill={ink} />;
  }
}

/**
 * Transient hover and citation halos for segments and nodes. A leaf on purpose: 3D hover moves
 * with the pointer, so only this small set of lit marks re-renders — never `DuctsOverlay`,
 * `Annotations`, centrelines, finding pins, footnotes, or captions.
 */
function AttentionHalos({
  lineById,
  nodeById,
  project,
  selected,
  showCentrelines,
}: {
  lineById: ReadonlyMap<number, { d: string | null; width: number }>;
  nodeById: ReadonlyMap<number, DuctNode>;
  project: Project;
  selected: ReadonlySet<number>;
  showCentrelines: boolean;
}) {
  const { lit } = useElementAttention();
  if (!lit.size) return null;
  const color = ink("hover");
  const halos: ReactNode[] = [];
  for (const id of lit) {
    if (selected.has(id)) continue;
    const line = lineById.get(id);
    if (line?.d) {
      halos.push(
        <g key={`s:${id}`} data-segment={showCentrelines ? undefined : id}>
          <path
            d={line.d}
            fill="none"
            stroke={color}
            strokeOpacity={0.7}
            strokeWidth={line.width + 8}
            strokeLinecap="round"
          />
        </g>,
      );
      continue;
    }
    const node = nodeById.get(id);
    const xy = node?.point ? project(node.point) : null;
    if (node && xy) {
      halos.push(
        <g
          key={`n:${id}`}
          data-node={showCentrelines ? undefined : node.kind}
          data-node-id={showCentrelines ? undefined : id}
          transform={`translate(${xy[0]} ${xy[1]})`}
        >
          <circle r={GLYPH * 2.5} fill={color} fillOpacity={0.7} />
        </g>,
      );
    }
  }
  return halos.length ? <g data-attention-halos="">{halos}</g> : null;
}

export function Annotations({
  project,
  size,
  scene,
  layers,
  encoding,
  selected,
  labels,
  meshed,
  issues = [],
  rulings,
  pointOf,
  issue,
  onPick,
  onFrame,
  onRuling,
}: {
  project: Project;
  size: Size;
  scene: Scene;
  layers: ReadonlySet<string>;
  encoding: Encoding;
  selected: ReadonlySet<number>;
  labels: readonly Label[];
  /** Element ids drawn as meshes right now; a footnote on any other element draws its centreline
   * as a ghost, or no badge when the picture does not hold the element at all. */
  meshed?: ReadonlySet<number>;
  issues?: readonly StageIssue[];
  rulings: readonly Ruling[];
  /** A model point for an element: a node's point, or a segment's middle vertex. */
  pointOf: (id: number) => readonly number[] | null;
  /** The selected issue id; its mark draws heavier. */
  issue: string;
  onPick: (id: number, at: Point) => void;
  onFrame: (id: number) => void;
  onRuling: (r: Ruling, at: Point) => void;
}) {
  const target = useRevitSubjectProps();
  const subjects = useContext(SubjectTextContext);
  const elements = useElementIndex();
  const mark = useMention();
  const at = (e: { clientX: number; clientY: number }) => ({ x: e.clientX, y: e.clientY });
  const element = (id: number) => ({
    ...target(id),
    ...mark(elements.keyOf(id)),
    style: HIT,
    onClick: (e: React.MouseEvent) => {
      if (e.detail < 2) onPick(id, at(e));
    },
    onDoubleClick: () => onFrame(id),
  });
  // The heavy strings rebuild per projection, never per hover.
  const lines = useMemo(
    () =>
      scene.segments.map((facts) => ({
        facts,
        d: pathOf(facts.segment.polyline, project),
        stroke: strokeOf(encoding, facts),
      })),
    [scene, project, encoding],
  );
  const lineById = useMemo(
    () =>
      new Map(lines.map(({ facts, d, stroke }) => [facts.segment.id, { d, width: stroke.width }])),
    [lines],
  );
  const nodeById = useMemo(() => new Map(scene.nodes.map(({ node }) => [node.id, node])), [scene]);
  const sub = scene.subject;
  const showCentrelines = layers.has("centrelines");
  const selectColor = ink("select");

  // Footnote chips are placed together so each can clear the others. A badge sits on a drawn
  // subject: its mesh, else its centreline drawn as a ghost; never on empty space.
  const sceneSegments = useMemo(
    () => new Map(scene.segments.map((f) => [f.segment.id, f.segment.polyline])),
    [scene],
  );
  const sceneNodes = useMemo(() => new Set(scene.nodes.map((f) => f.node.id)), [scene]);
  const footnoteProject: FootnoteProject = (ref) => {
    const id = elements.idOf(ref.key);
    if (!Number.isFinite(id)) return null;
    const drawn = !!meshed?.has(id) || showCentrelines;
    const ghost = drawn ? null : sceneSegments.get(id);
    if (!drawn && !ghost && !sceneNodes.has(id)) return null;
    const p = pointOf(id);
    const xy = p && project(p);
    return xy
      ? { at: { x: xy[0], y: xy[1] }, ghost: ghost ? pathOf(ghost, project) : null, drawn }
      : null;
  };
  const bounds = { x: 0, y: 0, ...size };
  const pins = declutter(
    (layers.has("findings") ? rulings : []).flatMap((r) => {
      const p = pointOf(r.at),
        xy = p && project(p);
      if (!xy) return [];
      return [
        {
          x: xy[0] - PIN,
          y: xy[1] - PIN * 3.4,
          width: PIN * 2,
          height: PIN * 2,
          value: r,
        },
      ];
    }),
    bounds,
  );
  const { chips } = useFootnotes(footnoteProject, size, pins);
  const obstacles = [...chips.map((c) => c.box), ...pins];
  const extraLabels = useMemo(
    () =>
      labels
        .filter((label) => layers.has(label.stub ? "stub-labels" : "labels"))
        .flatMap((label) => {
          const xy = project(label.at);
          return xy ? [{ ...label, x: xy[0] + 8, y: xy[1] + 14 }] : [];
        }),
    [labels, layers, project],
  );

  return (
    <svg
      width={size.width}
      height={size.height}
      aria-label="annotations"
      data-ducts-annotations=""
      className="absolute left-0 top-0"
      style={{ pointerEvents: "none" }}
    >
      <AttentionHalos
        lineById={lineById}
        nodeById={nodeById}
        project={project}
        selected={selected}
        showCentrelines={showCentrelines}
      />
      {lines.map(({ facts, d, stroke }) => {
        const id = facts.segment.id;
        const isSelected = selected.has(id);
        if (!d || (!isSelected && !showCentrelines)) return null;
        return (
          <g key={id} data-segment={id} data-selected={isSelected ? "" : undefined}>
            {isSelected ? (
              <path
                d={d}
                fill="none"
                stroke={selectColor}
                strokeOpacity={0.7}
                strokeWidth={stroke.width + 8}
                strokeLinecap="round"
              />
            ) : null}
            {showCentrelines ? (
              <>
                <path
                  d={d}
                  fill="none"
                  stroke={stroke.ink}
                  // The only geometry an element has (no mesh drawn) must read, not be a hairline.
                  strokeWidth={meshed?.has(id) ? stroke.width : Math.max(stroke.width, 3)}
                  strokeLinecap="round"
                  strokeDasharray={dashOf(stroke.dash)}
                />
                <path d={d} fill="none" stroke="transparent" strokeWidth={12} {...element(id)} />
              </>
            ) : null}
          </g>
        );
      })}
      {scene.nodes.map((facts) => {
        const id = facts.node.id;
        const isSelected = selected.has(id);
        const xy = facts.node.point ? project(facts.node.point) : null;
        if (!xy || (!isSelected && !showCentrelines)) return null;
        const glyph = encoding.nodes
          ? strokeOf(encoding, facts).ink
          : nodeInk(encoding, facts.issues);
        return (
          <g
            key={id}
            data-node={facts.node.kind}
            data-node-id={id}
            data-selected={isSelected ? "" : undefined}
            transform={`translate(${xy[0]} ${xy[1]})`}
          >
            {isSelected ? <circle r={GLYPH * 2.5} fill={selectColor} fillOpacity={0.7} /> : null}
            {showCentrelines ? (
              <g {...element(id)}>
                <circle r={GLYPH * 2.5} fill="transparent" />
                <Glyph kind={facts.node.kind} ink={glyph} />
              </g>
            ) : null}
          </g>
        );
      })}
      {layers.has("labels") || layers.has("stub-labels") ? (
        <SubjectLabels
          sub={layers.has("labels") ? sub : undefined}
          project={project}
          bounds={bounds}
          obstacles={obstacles}
          extra={extraLabels}
        />
      ) : null}
      {layers.has("findings")
        ? pins.map(({ value: r, x, y }) => {
            const fill = r.kind === "issue" ? issueInk(r.issue) : ink("caution");
            const on = r.kind === "issue" && r.issue.id === issue;
            const finding = r.kind === "issue" ? r.issue.id : r.finding.id;
            const issueTarget = {
              key: issues.find((i) => i.findings.includes(finding))?.key ?? finding,
              elementId: r.at,
            };
            return (
              <g
                key={`${r.n}:${r.at}`}
                data-ruling-pin={r.n}
                data-ruling-kind={r.kind}
                transform={`translate(${x + PIN} ${y + PIN})`}
                {...target(r.at)}
                style={HIT}
                tabIndex={0}
                aria-label={`finding ${r.n}`}
                {...mark(`issue:${issueTarget.key}`)}
                onClick={(e) => onRuling(r, at(e))}
                onDoubleClick={() => onFrame(r.at)}
              >
                <rect
                  x={-PIN}
                  y={-PIN}
                  width={PIN * 2}
                  height={PIN * 2}
                  fill={fill}
                  stroke={ink(on ? "ink" : "page")}
                  strokeWidth={on ? 2.5 : 1}
                />
                <text dy="0.35em" textAnchor="middle" fontSize={10} fill={ink("page")}>
                  {r.n}
                </text>
              </g>
            );
          })
        : null}
      <Footnotes
        project={footnoteProject}
        size={size}
        obstacles={pins}
        onGo={(ref) => subjects?.go?.(elements.idOf(ref.key))}
      />
    </svg>
  );
}

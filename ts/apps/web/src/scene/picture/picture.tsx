/**
 * The one route-level picture. It owns every picture behaviour: capture with context, retention,
 * pose and orbit, stage verbs, selection and member registration on attention, hover (with the
 * reverse group expansion), globe, go-to, section, completeness, the readout and pane furniture.
 * A surface hands it content only and writes no other picture code. Content may change freely:
 * capture keys on the document and the focus, the camera on the document and the picture mode,
 * so neither remounts when a view or variant swaps its content.
 */
import type * as Atom from "effect/reactivity/Atom";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  AttentionDocument,
  hovered as hoveredRef,
  setHovered,
  useAttentionDocument,
  useMembers,
  type Members,
  type SubjectKey,
} from "@pe/web-kernel/attention";
import { elementUniqueId } from "@pe/web-kernel/element-index";
import {
  useElementAttention,
  useHoveredIssue,
  useIssueHover,
} from "@pe/web-kernel/scene/attention";
import { Menu, useCollection } from "@pe/ui/list";
import { Key as Chord } from "@pe/ui/teach";
import { Button, OutcomeLine, Switcher, useKeys, type Key } from "@pe/ui/write";
import { useLiveOrbit } from "#/scene/live-orbit";
import { PictureReadout } from "#/scene/readout";
import { toggleLayer, type DocumentKey, type PicturePage } from "@pe/agent-contracts";
import {
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import "#/ui.css";
import "./picture.css";

import { useElementIndex, type ElementIndex } from "@pe/web-kernel/element-index";
import { SelectionBoxButton } from "@pe/web-kernel/revit/element-menu";
import { observedElements, useNativeObservation } from "@pe/web-kernel/revit/observation";
import { alarmLayers } from "@pe/web-kernel/scene/damage";
import { sceneRequest, type ContextRepresentation } from "#/scene/host";
import type { OrbitViewport } from "@pe/web-kernel/scene/orbit";
import { viewportProject } from "@pe/web-kernel/scene/projection";
import { PictureStage, projectBounds, stageViewport, useStage } from "#/scene/stage-controller";
import { pictureModes } from "#/scene/stage-teaching";
import { strandLayers } from "#/scene/strands";
import type { Bounds, IssueTarget } from "@pe/web-kernel/scene/types";

import { Docked, Docks, usePictureFloaters, type PictureFloater } from "./floaters";
import { boundsOfIds, ModelPicture, poseOf, usePictureBounds } from "./model";
import {
  type PictureLayer,
  type PictureContent,
  type PictureStrand,
  layersOn,
} from "@pe/web-kernel/scene/picture/content";
import { useCapture, usePictureRead } from "./read";
import { strandFixture, strandFixtureOn } from "./strand-fixture";

/** How context is drawn; `none` is the focus read's own and never a choice here. */
export type PictureContext = Extract<ContextRepresentation, "overview" | "meshes">;
/** Zero-native-geometry overview is the default; detail is an explicit read (kaitpw, 2026-11-02). */
export const CONTEXT_DEFAULT = "overview" satisfies PictureContext;

/** The capture request a focus asks for; null when nothing is walked or near. */
function captureRequest(
  focus: PictureContent["focus"],
  context: boolean,
  radiusFt: number,
  representation: ContextRepresentation,
  maxTriangles = 3_000_000,
) {
  const ids = [...new Set([...focus.walked, ...focus.near])].filter((id) => id > 0);
  if (!ids.length) return null;
  return {
    ...sceneRequest(
      ids.sort((a, b) => a - b),
      representation !== "meshes" && !context,
      representation === "meshes" ? Math.max(5, radiusFt) : radiusFt,
      representation,
    ),
    // Whole-document exact focus exceeds 1.5M triangles on Project A. Never drop focus to fit.
    maxTriangles,
  };
}

/** A subject's leaves through the declared members: transitive, cycle-bounded; an undeclared key
 * is its own leaf (attention's `expand`, over a plain map). */
function leavesOf(members: Members, key: SubjectKey, seen = new Set<SubjectKey>()) {
  if (seen.has(key)) return [];
  seen.add(key);
  const children = members.get(key);
  return children
    ? children.flatMap((child): SubjectKey[] => leavesOf(members, child, seen))
    : [key];
}

/** Each element's smallest admitted group's leaves, from the declared members. */
function hoverGroupsOf(members: Members, admits: (group: SubjectKey) => boolean) {
  const best = new Map<SubjectKey, readonly SubjectKey[]>();
  for (const group of members.keys()) {
    if (!admits(group)) continue;
    const own = leavesOf(members, group);
    for (const leaf of own)
      if ((best.get(leaf)?.length ?? Infinity) > own.length) best.set(leaf, own);
  }
  return best;
}

/** The declared members plus each strand's path, unless the surface already declared the strand. */
function membersWithStrands(members: Members, strands: readonly PictureStrand[]): Members {
  const missing = strands.filter((strand) => !members.has(strand.key));
  return missing.length
    ? new Map([...members, ...missing.map((strand) => [strand.key, strand.path] as const)])
    : members;
}

/** What a mark pick writes to the page: a subject mark (a strand) selects its own key; an issue
 * mark selects its element's SubjectRef and the issue. The selection holds SubjectRefs, never an ElementId. */
const markPick = (target: IssueTarget, elements: ElementIndex) =>
  target.subject
    ? { selected: target.key, issue: "" }
    : { selected: elements.keyOf(target.elementId) ?? "", issue: target.key };

/** What a jump to `key` selects and frames. An element frames itself, not the section a pick
 * widens it to (a footnote names the element); a group (a run, an issue, a path) selects itself
 * and frames its element leaves. */
function jumpSubject(key: SubjectKey, members: Members, elements: ElementIndex) {
  const id = elements.idOf(key);
  if (Number.isFinite(id) && id > 0) return { selected: key as string, ids: new Set([id]) };
  const ids = leavesOf(members, key).map(elements.idOf);
  return { selected: key as string, ids: new Set(ids.filter((n) => Number.isFinite(n) && n > 0)) };
}

/** What the route's pane frame draws around the picture: a head (title, help, actions) and the body. */
export type PicturePane = (
  body: ReactNode,
  head: { title?: ReactNode; help: string; actions: ReactNode },
) => ReactNode;

const CORNERS = ["tl", "tr", "bl", "br"] as const;
type Corner = (typeof CORNERS)[number];
// A bottom dock stacks upward, so its first floater sits on the corner.
const DOCK: Record<Corner, string> = {
  tl: "top-0 left-0 flex-col items-start",
  tr: "top-0 right-0 flex-col items-end",
  bl: "bottom-0 left-0 flex-col-reverse items-start",
  br: "bottom-0 right-0 flex-col-reverse items-end",
};
type Toggle = { key: string; label: string; chord?: string; on?: boolean; open?: boolean };
/** Layers or floaters as one checkable menu in the head: each row toggles one, its chord beside it. */
function Toggles(p: { label: string; items: readonly (Toggle & { toggle: () => void })[] }) {
  const on = p.items.filter((i) => i.on ?? i.open).map((i) => i.key);
  const of = useCollection({
    nodes: p.items.map((item) => ({ key: item.key, item })),
    text: (i) => i.label,
    selection: "many",
    selected: new Set(on),
    onPick: (key) => p.items.find((i) => i.key === key)?.toggle(),
  });
  if (!p.items.length) return null;
  return (
    <Menu
      {...{ of, label: p.label }}
      row={(i) => ({ title: i.label, trail: i.chord && <Chord chord={i.chord} /> })}
      trigger={(t) => (
        <Button {...t} kind="quiet" label={p.label}>
          {`${p.label} ${on.length}/${p.items.length}`}
        </Button>
      )}
    />
  );
}

const NO_MEMBERS: Members = new Map();
const NO_STRANDS: readonly PictureStrand[] = [];

export function Picture<L extends string, F extends string>({
  selection,
  source,
  page,
  setPage,
  renderPane,
  content,
  onPose,
  jump,
}: {
  /** The page's derived selection atom: the one selection, registered here for the document. */
  selection: Atom.Atom<ReadonlySet<SubjectKey>>;
  /** `native` follows the snapshot revision; `doc` is the bound document that keeps retention;
   * `label` names what a retained read shows; `refreshing` holds the last read while re-reading. */
  source: {
    native: DocumentKey | null;
    doc: DocumentKey | null;
    version: string;
    label: string;
    refreshing: boolean;
  };
  page: PicturePage<L, F>;
  setPage: (next: Partial<PicturePage<L, F>>) => void;
  renderPane: PicturePane;
  content: PictureContent<L, F>;
  /** Reports the committed renderer pose as derived facts; never writes Page. */
  onPose?: (pose: OrbitViewport | null) => void;
  /** Alias picks elsewhere call this when the subject is already the selection: fly again. */
  jump?: RefObject<((key: SubjectKey) => void) | null>;
}) {
  // No document = selection and member registration silently do nothing (the fan sheet's 10-28
  // defect), so a Picture outside an `AttentionScope` fails loudly instead.
  const visibleLayers = useMemo(
    () => layersOn(page.layers, content.layerOptions),
    [page.layers, content.layerOptions],
  );
  const doc = useContext(AttentionDocument);
  if (!doc) throw new Error("Picture requires an AttentionScope (attention document)");
  useAttentionDocument(doc, selection);
  const registry = useContext(RegistryContext);
  const selectedKeys = useAtomValue(selection);
  // A new subject or revision starts cheap; a prior click cannot warm its geometry.
  const detailScope = JSON.stringify([source.native, source.version, content.focus]);
  const [detailedScope, setDetailedScope] = useState<string | null>(null);
  const contextRepresentation: PictureContext =
    detailedScope === detailScope ? "meshes" : CONTEXT_DEFAULT;
  const setContextRepresentation = (representation: PictureContext) =>
    setDetailedScope(representation === "meshes" ? detailScope : null);
  const { lit: attentionLit, selected: attentionSelected } = useElementAttention();
  const elements = useElementIndex();
  // Reverse hover answers a hovered element only, never a row's expansion into elements.
  const over = useAtomValue(hoveredRef);
  const hoveredElement = over?.doc === doc && elementUniqueId(over.key) !== null ? over.key : null;
  const hoveredIssue = useHoveredIssue();
  const onIssueHover = useIssueHover();
  const observation = useNativeObservation();
  const native = source.native;
  const [pictureHost, setPictureHost] = useState<HTMLDivElement | null>(null);
  const [pictureSize, setPictureSize] = useState<{ width: number; height: number } | null>(null);
  useEffect(() => {
    if (!pictureHost) return;
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry!.contentRect;
      setPictureSize((before) =>
        before?.width === width && before.height === height
          ? before
          : width > 0 && height > 0
            ? { width, height }
            : null,
      );
    });
    observer.observe(pictureHost);
    return () => observer.disconnect();
  }, [pictureHost]);
  const request = useMemo(
    () =>
      captureRequest(
        content.focus,
        page.context !== "off",
        page.contextRadiusFt,
        contextRepresentation,
        content.capture?.maxTriangles,
      ),
    [
      content.focus,
      page.context,
      page.contextRadiusFt,
      contextRepresentation,
      content.capture?.maxTriangles,
    ],
  );
  // The kernel builds every capture from the focus; a route authors no scene request (ADR 0035 rule 2).
  const overviewRequest = request
    ? { ...request, contextRepresentation: "overview" as const }
    : null;
  const captured = useCapture(
    pictureSize ? (contextRepresentation === "meshes" ? request : overviewRequest) : null,
    native,
    source.version,
    content.capture?.cuts,
    overviewRequest,
  );
  const fixture = content.capture?.meshes;
  const capture = fixture ? { ...captured, meshes: fixture, focusMeshes: fixture } : captured;
  // Capture provenance owns visual retention; the bound document remains its fallback
  // while pricing withdraws capture readiness. Neither grants native action authority.
  const pictureDocument = native ?? source.doc;
  const pictureKey = request ? pictureDocument : null;
  const { read, holding } = usePictureRead(capture, pictureKey, source.label, source.refreshing);
  const bounds = usePictureBounds(read.meshes, content.lines);
  // Dev only: `?strands=fixture` draws strands from the content's centrelines (else the meshes').
  const devStrands = useMemo(
    () =>
      !content.strands && strandFixtureOn() ? strandFixture(content.lines, read.meshes) : null,
    [content.strands, content.lines, read.meshes],
  );
  const strands = content.strands ?? devStrands?.strands ?? NO_STRANDS;
  const strandLines = devStrands?.lines ?? content.lines;
  const overSubjects = content.over ?? devStrands?.over;
  const members = useMemo(
    () => membersWithStrands(content.members ?? NO_MEMBERS, strands),
    [content.members, strands],
  );
  useMembers(doc, members);
  // Fit once per document/mode. Resizes, selection and newly acquired geometry cannot move the eye.
  const cameraScope = `${pictureKey}/${page.picture}`;
  const initial = useRef<{ scope: string; pose: OrbitViewport | null }>({
    scope: cameraScope,
    pose: null,
  });
  if (initial.current.scope !== cameraScope) initial.current = { scope: cameraScope, pose: null };
  if (!initial.current.pose) initial.current.pose = poseOf(null, bounds, pictureSize);
  const pose = useMemo(
    () => (page.viewport ? poseOf(page.viewport, bounds, pictureSize) : initial.current.pose),
    [page.viewport, bounds, pictureSize, cameraScope],
  );
  const landing = useRef<(() => void) | null>(null);
  const pictureJump = useRef<((key: SubjectKey) => void) | null>(null);
  useEffect(() => {
    if (!jump) return;
    const callback = pictureJump.current;
    jump.current = callback;
    // The retained route owns selection state, not the disposed picture's geometry closure.
    return () => {
      if (jump.current === callback) jump.current = null;
    };
  });
  // Kernel projections clone Page values. Equal pose data is an acknowledgement, not a flight.
  const orbit = useLiveOrbit(
    pose,
    stageViewport(setPage),
    cameraScope,
    JSON.stringify(page.viewport),
    bounds?.scene,
    landing,
  );
  useEffect(() => {
    onPose?.(pose);
  }, [pose, onPose]);
  const layers = new Set<string>(visibleLayers);
  // Stable while the layers and the page's toggles hold, so the renderer's layers do too.
  // Strands and over paint are the core's own layer: always drawn while the content gives them.
  const overKeys = useMemo(
    () =>
      new Set(
        [...(overSubjects ?? [])]
          .flatMap((key) => leavesOf(members, key))
          .filter((key) => elementUniqueId(key) !== null),
      ),
    [overSubjects, members],
  );
  const coreLayer = useMemo<PictureLayer | null>(() => {
    const built = strandLayers(strands, strandLines, overKeys, elements);
    const overIds = new Set([...overKeys].map(elements.idOf));
    return built.length || overIds.size
      ? {
          key: "strands",
          draw: ({ meshes }) => [...built, ...(meshes ? alarmLayers(meshes, overIds) : [])],
        }
      : null;
  }, [strands, strandLines, overKeys, elements]);
  const drawn = useMemo(
    () => [
      ...(coreLayer ? [coreLayer] : []),
      ...(content.layers ?? []).filter((l) => !l.toggle || visibleLayers.includes(l.toggle as L)),
    ],
    [coreLayer, content.layers, visibleLayers],
  );
  // A strand lit (its subject hovered here or on a row) or selected flows: the renderer reads it
  // through the same hover and focus rungs an issue mark takes.
  const hoveredStrand =
    over?.doc === doc && strands.some((strand) => strand.key === over.key) ? over.key : null;
  const selectedStrand = strands.find((strand) => selectedKeys.has(strand.key))?.key ?? "";
  const picture = page.picture;
  const flat = content.flat;
  const swap = () => setPage({ picture: picture === "model" && flat ? flat.key : "model" });

  // The page's element pick; a claim or a row selects through `issue` and its members.
  const pickedElement = elements.idOf(page.selected);
  const pickedId = Number.isFinite(pickedElement) ? pickedElement : null;
  const pickedKey: SubjectKey | null = page.selected.includes(":")
    ? (page.selected as SubjectKey)
    : null;
  const widen = content.widen;
  const selectionOf = (id: number) => {
    const key = elements.keyOf(id);
    return new Set([
      id,
      ...(key && widen ? widen(key) : []).map(elements.idOf).filter(Number.isFinite),
    ]);
  };
  // Attention is the one selection; keyed on its members so a hover elsewhere redraws nothing.
  const selectedSig = [...attentionSelected].join();
  const selected = useMemo(
    () => (pickedId == null ? new Set(attentionSelected) : selectionOf(pickedId)),
    [selectedSig, pickedId, widen], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const groupsOf = useMemo(
    () =>
      content.hoverGroups && content.members
        ? hoverGroupsOf(content.members, content.hoverGroups)
        : null,
    [content.members, content.hoverGroups],
  );
  const hoverGroup = hoveredElement ? (groupsOf?.get(hoveredElement) ?? null) : null;
  const lit = useMemo(
    () =>
      hoverGroup
        ? new Set([...attentionLit, ...hoverGroup.map(elements.idOf).filter(Number.isFinite)])
        : attentionLit,
    [attentionLit, hoverGroup],
  );

  // Where a box in the world sits on screen now, from the live camera; null when off the picture.
  const onScreen = (b: Bounds | null): DOMRect | null => {
    const rect = pictureHost?.querySelector("[data-model-picture]")?.getBoundingClientRect();
    const now = orbit.read();
    const project = b && now && bounds && rect ? viewportProject(now, bounds.scene, rect) : null;
    return b && project && rect ? projectBounds(b, project, rect) : null;
  };
  const pick = (id: number | null) => {
    setAbsent(null);
    const key = id == null ? null : elements.keyOf(id);
    if (id == null || key) content.onPick?.(key);
    setPage({ selected: key ?? "", issue: "" });
  };
  // Escape and a click on empty picture both clear.
  const clearPick = () => {
    if (page.selected || page.issue) pick(null);
  };
  const pickIssue =
    content.onIssuePick ?? ((target: IssueTarget) => setPage(markPick(target, elements)));
  const pickMark = (target: IssueTarget) => {
    if (!target.subject) return pickIssue(target);
    content.onPick?.(target.key as SubjectKey);
    setPage(markPick(target, elements));
  };
  // A subject mark lights its own key; an issue mark lights `issue:<key>` (useIssueHover).
  const hoverMark = (target: IssueTarget | null) =>
    target?.subject
      ? setHovered(registry, { doc, key: target.key as SubjectKey })
      : onIssueHover(target?.key ?? null);

  // A named alias jump writes selection and view together; its landing marks the subject.
  const [landed, setLanded] = useState<{ box: DOMRect | null; n: number } | null>(null);
  // A jump whose subject has neither meshes nor a centreline here says so instead of doing nothing.
  const [absent, setAbsent] = useState<string | null>(null);
  const markLanding = (ids: ReadonlySet<number>) => () => {
    const host = pictureHost?.getBoundingClientRect();
    const box = onScreen(boundsOfIds(read.meshes, content.lines, ids, elements));
    setLanded({
      n: performance.now(),
      box:
        box && host
          ? DOMRect.fromRect({
              x: box.x - host.left,
              y: box.y - host.top,
              width: box.width,
              height: box.height,
            })
          : null,
    });
  };
  const jumpTo = (stage: Pick<ReturnType<typeof useStage>, "poseOf">, key: SubjectKey) => {
    const { selected: next, ids } = jumpSubject(key, members, elements);
    const same = next === page.selected;
    const box = ids.size ? boundsOfIds(read.meshes, content.lines, ids, elements) : null;
    setLanded(null);
    setAbsent(
      picture === "model" && !box
        ? `${Number.isFinite(elements.idOf(key)) ? elements.idOf(key) : key} is not in this picture`
        : null,
    );
    const view = picture === "model" && box ? stage.poseOf(box) : null;
    if (!view) return same ? undefined : setPage({ selected: next, issue: "" });
    landing.current = markLanding(ids);
    setPage(same ? { viewport: view } : { selected: next, issue: "", viewport: view });
  };

  const [legendOpen, setLegendOpen] = useState(true);
  const legend = content.furniture?.legend;
  const [docks, setDocks] = useState<Partial<Record<Corner, HTMLElement | null>>>({});
  const dockRefs = useMemo(
    () =>
      Object.fromEntries(
        CORNERS.map((c) => [
          c,
          (el: HTMLElement | null) => setDocks((d) => (d[c] === el ? d : { ...d, [c]: el })),
        ]),
      ) as Record<Corner, (el: HTMLElement | null) => void>,
    [],
  );
  const stageScope = useRef<HTMLElement | null>(null);
  stageScope.current = pictureHost;
  const pictureFloaters = usePictureFloaters({
    picture,
    pose,
    bounds,
    lines: content.lines,
    meshes: read.meshes,
    orbit,
    lit,
    selected: attentionSelected,
    swap,
    flat: flat && { key: flat.key, label: flat.label, small: () => flat.render("inset") },
  });
  const floaters: PictureFloater[] =
    legend == null || legend === false
      ? pictureFloaters
      : [
          ...pictureFloaters,
          {
            key: "legend",
            label: "legend",
            says: "Show or hide the legend",
            corner: "bl",
            open: legendOpen,
            toggle: () => setLegendOpen(!legendOpen),
            body: legend,
          },
        ];
  const toggleKey = (key: L) =>
    setPage({
      layers: toggleLayer(
        content.layerOptions.map((option) => option.key),
        visibleLayers,
        key,
      ),
    });
  // The picture's own chords answer while focus is in the picture, like the stage's.
  const chords: (Key & { chord: string; says: string; run: () => void })[] = [
    ...(flat
      ? [{ chord: "S" as const, label: "swap pictures", says: "swap the two pictures", run: swap }]
      : []),
    ...content.layerOptions.flatMap((o) =>
      o.chord
        ? [{ chord: o.chord, label: o.label, says: o.says ?? o.label, run: () => toggleKey(o.key) }]
        : [],
    ),
    ...floaters.flatMap((f) =>
      f.chord ? [{ chord: f.chord, label: f.label, says: f.label, run: f.toggle }] : [],
    ),
  ];
  useKeys(chords, stageScope);

  return (
    <PictureStage
      goTo={(stage) => content.goTo?.((key) => jumpTo(stage, key)) ?? null}
      {...{
        kind: "orbit",
        orbit,
        bounds,
        host: pictureHost,
        selectedBounds: boundsOfIds(read.meshes, content.lines, selected, elements),
        clearSelection: clearPick,
      }}
    >
      {(stage) => {
        pictureJump.current = (key) => jumpTo(stage, key);

        const readout = (
          <PictureReadout
            title={
              pickedKey == null ? undefined : content.name(pickedKey)?.trim() || "unnamed element"
            }
            pending={read.pending ? "refreshing" : undefined}
            retained={
              holding
                ? `showing ${holding.system}`
                : read.pending
                  ? "the last read stays drawn"
                  : undefined
            }
            summary={pickedKey != null ? undefined : content.readout.summary}
            onClear={pickedKey == null ? undefined : () => pick(null)}
          >
            {pickedKey != null ? content.readout.facts?.(pickedKey) : content.readout.idle}
          </PictureReadout>
        );
        const model = (
          <ModelPicture
            documentKey={pictureKey}
            sceneView={page.sceneView}
            paint={content.paint}
            // How context draws changes drawing only; detailed acquisition stays explicit.
            contextMode={page.context}
            onContextMode={(context) => setPage({ context })}
            kinds={content.kinds}
            colour={content.colour}
            contextRadiusFt={page.contextRadiusFt}
            contextRepresentation={contextRepresentation}
            onContextRepresentation={setContextRepresentation}
            detailRefusal={
              native ? null : "Choose a current Revit document to read detailed geometry"
            }
            readout={readout}
            read={read}
            capturing={capture.pending}
            bounds={bounds}
            orbit={orbit}
            wheelHost={pictureHost}
            layers={layers}
            selected={selected}
            lit={lit}
            drawn={drawn}
            overlay={content.overlay}
            hoveredIssue={hoveredIssue ?? hoveredStrand}
            onIssueHover={hoverMark}
            onIssuePick={pickMark}
            issue={page.issue || selectedStrand}
            setPage={setPage}
            onPick={pick}
            onClear={clearPick}
          />
        );
        return renderPane(
          <>
            <div
              ref={setPictureHost}
              data-picture=""
              data-picture-field=""
              // Focusable, so a press in the picture gives the stage focus and its keys answer.
              tabIndex={-1}
              aria-busy={read.pending || undefined}
              data-reading={read.pending ? "pending" : undefined}
              className="relative flex size-full min-h-0 flex-col"
              onPointerDownCapture={(e) => {
                // A gesture is the eye moving on: the landing marks and the way back go.
                if (!(e.target as Element).closest("[data-picture-readout]")) {
                  if (landed) setLanded(null);
                  if (absent) setAbsent(null);
                }
              }}
              onWheelCapture={(e) => {
                // A pending native read withholds element actions, not local camera movement.
                // The retained picture stays labelled; Scene3D separately gates picking.
                if (landed && !(e.target as Element).closest("[data-picture-readout]"))
                  setLanded(null);
              }}
            >
              <Docks value={docks}>
                {picture === "model" || !flat ? model : flat.render("main", readout)}
                {absent ? (
                  <Docked corner="tl">
                    <div data-picture-absent="" className="flex min-w-0 p-1">
                      <OutcomeLine kind="advisory" text={absent} />
                    </div>
                  </Docked>
                ) : null}
                {floaters.map((f) =>
                  f.open ? (
                    <Docked key={f.key} corner={f.corner} label={f.label} resize={f.resize}>
                      {f.body}
                    </Docked>
                  ) : null,
                )}
              </Docks>
              {CORNERS.map((c) => (
                <div
                  key={c}
                  ref={dockRefs[c]}
                  data-dock={c}
                  className={`pointer-events-none absolute flex gap-1 *:pointer-events-auto ${DOCK[c]}`}
                />
              ))}
              {landed?.box ? (
                <div
                  aria-hidden
                  data-reach="landed"
                  className="pointer-events-none absolute"
                  style={{
                    left: landed.box.x - 6,
                    top: landed.box.y - 6,
                    width: landed.box.width + 12,
                    height: landed.box.height + 12,
                  }}
                  key={landed.n}
                />
              ) : null}
            </div>
          </>,
          {
            title: content.furniture?.title,
            help: [stage.help, ...chords.map((c) => `${c.chord}: ${c.says}`)].join(" · "),
            actions: (
              <span className="flex shrink-0 items-center gap-1 whitespace-nowrap *:shrink-0">
                {pickedId != null ? (
                  <SelectionBoxButton target={observedElements(observation, [pickedId])} />
                ) : null}
                {stage.goTo}
                {content.furniture?.actions}
                {flat ? (
                  <Switcher
                    label="picture"
                    value={picture as string}
                    options={pictureModes(flat).map((o) => ({
                      value: o.key,
                      label: o.label,
                      hint: o.says,
                    }))}
                    onChange={(key) => setPage({ picture: key as typeof picture })}
                  />
                ) : null}
                <Toggles
                  label="layers"
                  items={content.layerOptions.map((o) => ({
                    ...o,
                    on: visibleLayers.includes(o.key),
                    toggle: () => toggleKey(o.key),
                  }))}
                />
                <Toggles label="floaters" items={floaters} />
              </span>
            ),
          },
        );
      }}
    </PictureStage>
  );
}

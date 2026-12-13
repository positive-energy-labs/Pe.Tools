/**
 * The one route-level 3D picture shell: capture, retention, orbit/pose, stage verbs, attention
 * selection/hover, section editor, context controls, annotations overlay, readout, and furniture.
 */
import * as Atom from "effect/reactivity/Atom";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  sceneViewSchema,
  toggleLayer,
  type DocumentKey,
  type PicturePage,
  type PlaneViewport,
} from "@pe/host-contracts/agent";
import { Menu, useCollection } from "@pe/ui/list";
import { useBusy } from "@pe/ui/pane";
import { Key as Chord } from "@pe/ui/teach";
import { Button, OutcomeLine, Switcher, useKeys, type Key } from "@pe/ui/write";
import {
  AttentionDocument,
  holdCitation,
  hovered as hoveredRef,
  setHovered,
  useAttentionDocument,
  useMembers,
  type Members,
  type SubjectKey,
} from "@pe/web-kernel/attention";
import { elementUniqueId, useElementIndex, type ElementIndex } from "@pe/web-kernel/element-index";
import { subscribe as knobsChanged } from "@pe/web-kernel/knobs/knobs";
import { SelectionBoxButton } from "@pe/web-kernel/revit/element-menu";
import { observedElements, useNativeObservation } from "@pe/web-kernel/revit/observation";
import {
  useElementAttention,
  useHoveredIssue,
  useIssueHover,
} from "@pe/web-kernel/scene/attention";
import { ContinuationMarks } from "@pe/web-kernel/scene/continuations";
import { alarmLayers } from "@pe/web-kernel/scene/damage";
import { framingPoints, type PictureBounds } from "@pe/web-kernel/scene/framing";
import { LOOK } from "@pe/web-kernel/scene/grounds";
import {
  boundsOfInstances,
  boundsOfPoints,
  frame,
  type OrbitViewport,
} from "@pe/web-kernel/scene/orbit";
import {
  layersOn,
  type PictureContent,
  type PictureLayer,
  type PictureLine,
  type PictureStrand,
} from "@pe/web-kernel/scene/picture/content";
import { fitPlane, type PlaneAxis } from "@pe/web-kernel/scene/plane";
import {
  sectionProject,
  viewportProject,
  type Project,
  type Size,
} from "@pe/web-kernel/scene/projection";
import { fitSection, sectionVolume, type Section } from "@pe/web-kernel/scene/section";
import type { Bounds, ContextMode, IssueTarget, SceneMeshes } from "@pe/web-kernel/scene/types";
import { browserHasDocument } from "@pe/web-kernel/shell/browser-address";
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react";
import { browserAddress } from "#/route/url";
import { cutCurtain } from "#/scene/cut-curtain";
import { sceneRequest, type ContextRepresentation } from "#/scene/host";
import { useLiveOrbit } from "#/scene/live-orbit";
import { PictureReadout } from "#/scene/readout";
import { Scene3D } from "#/scene/scene3d";
import { SectionControls, SectionHandles } from "#/scene/section-controls";
import { SectionEditor } from "#/scene/section-editor";
import { SectionEditorController } from "#/scene/section-editor-controller";
import { createStickyLabels } from "#/scene/sticky-labels";
import { PictureStage, projectBounds, stageViewport, useStage } from "#/scene/stage-controller";
import { pictureModes } from "#/scene/stage-teaching";
import { strandLayers } from "#/scene/strands";
import { DetailedRead } from "./detail";
import { Docked, Docks, usePictureFloaters, type PictureFloater } from "./floaters";
import { useCapture, usePictureRead } from "./read";
import "./picture.css";

type PictureContext = Extract<ContextRepresentation, "overview" | "meshes">;
const CONTEXT_DEFAULT: PictureContext = "overview";
const NONE: ReadonlySet<string> = new Set();
const NO_IDS: ReadonlySet<number> = new Set();
const NO_MEMBERS: Members = new Map();
const NO_STRANDS: readonly PictureStrand[] = [];
const CONTEXT_LIMITS: Record<string, string> = {
  "output-budget": "Context limited by geometry budget",
  "acquisition-budget": "Context limited by geometry budget",
  "memory-growth": "Context limited to protect Revit memory",
  "memory-headroom": "Context limited to protect Revit memory",
  "element-acquisition-limit": "Some context elements exceed the geometry limit",
};

const centrelinePoints = (
  lines: readonly PictureLine[],
  elements?: ElementIndex,
  ids?: ReadonlySet<number>,
) => lines.flatMap((line) => (!ids || ids.has(elements!.idOf(line.key)) ? line.points : []));

function boundsOfIds(
  meshes: SceneMeshes | null,
  lines: readonly PictureLine[],
  ids: ReadonlySet<number>,
  elements: ElementIndex,
): Bounds | null {
  return (
    (meshes && boundsOfInstances(meshes, (i) => i.revitId !== null && ids.has(i.revitId))) ??
    boundsOfPoints(centrelinePoints(lines, elements, ids))
  );
}

const poseOf = (
  viewport: PicturePage["viewport"],
  bounds: PictureBounds | null,
  size?: Size | null,
): OrbitViewport | null =>
  viewport?.kind === "orbit"
    ? { ...viewport, pivot: [viewport.pivot[0], viewport.pivot[1], viewport.pivot[2]] }
    : bounds && size
      ? frame(bounds.scene, bounds.subject, undefined, size.width / size.height, bounds.points?.())
      : null;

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
    maxTriangles,
  };
}

function leavesOf(members: Members, key: SubjectKey, seen = new Set<SubjectKey>()): SubjectKey[] {
  if (seen.has(key)) return [];
  seen.add(key);
  const children = members.get(key);
  return children ? children.flatMap((child) => leavesOf(members, child, seen)) : [key];
}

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

function membersWithStrands(members: Members, strands: readonly PictureStrand[]): Members {
  const missing = strands.filter((strand) => !members.has(strand.key));
  return missing.length
    ? new Map([...members, ...missing.map((strand) => [strand.key, strand.path] as const)])
    : members;
}

const markPick = (target: IssueTarget, elements: ElementIndex) =>
  target.subject
    ? { selected: target.key, issue: "" }
    : { selected: elements.keyOf(target.elementId) ?? "", issue: target.key };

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

type DevStrandFixture = {
  strands: PictureStrand[];
  over: Set<SubjectKey>;
  lines: readonly PictureLine[];
} | null;

function useDevStrands(
  hasStrands: boolean,
  lines: readonly PictureLine[],
  meshes: SceneMeshes | null,
): DevStrandFixture {
  const [result, setResult] = useState<DevStrandFixture>(null);
  useEffect(() => {
    if (
      !import.meta.env.DEV ||
      hasStrands ||
      !browserHasDocument() ||
      browserAddress().searchParams.get("strands") !== "fixture"
    ) {
      setResult(null);
      return;
    }
    let cancelled = false;
    void import("../../../tests/strand-fixture").then((mod) => {
      if (!cancelled) setResult(mod.strandFixture(lines, meshes));
    });
    return () => {
      cancelled = true;
    };
  }, [hasStrands, lines, meshes]);
  return result;
}

/**
 * Attention's selection as element ids, lifted only when its content changes. Attention also
 * carries hover, which moves with the pointer: this leaf re-renders for it so the picture never does.
 */
function SelectionProbe({ onChange }: { onChange: (ids: ReadonlySet<number>) => void }): null {
  const { selected } = useElementAttention();
  const content = [...selected].join();
  useEffect(() => onChange(selected), [content]); // eslint-disable-line react-hooks/exhaustive-deps
  return null;
}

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
  selection: Atom.Atom<ReadonlySet<SubjectKey>>;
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
  onPose?: (pose: OrbitViewport | null) => void;
  jump?: RefObject<((key: SubjectKey) => void) | null>;
}) {
  // By content: the page hands a fresh array for the same layers on every route render, and a
  // fresh array here would rebuild every drawn layer below.
  const layersKey = layersOn(page.layers, content.layerOptions).join("\n");
  const visibleLayers = useMemo(
    () => layersOn(page.layers, content.layerOptions),
    [layersKey], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const doc = useContext(AttentionDocument);
  if (!doc) throw new Error("Picture requires an AttentionScope (attention document)");
  useAttentionDocument(doc, selection);
  const registry = useContext(RegistryContext);
  const selectedKeysAtom = useAtomValue(selection);

  const detailScope = JSON.stringify([source.native, source.version, content.focus]);
  const [detailedScope, setDetailedScope] = useState<string | null>(null);
  const contextRepresentation: PictureContext =
    detailedScope === detailScope ? "meshes" : CONTEXT_DEFAULT;
  const setContextRepresentation = (representation: PictureContext) =>
    setDetailedScope(representation === "meshes" ? detailScope : null);

  // Hover moves with the pointer, so nothing here subscribes to it: the selection arrives through
  // `SelectionProbe`, and the hover-lit set is read by the leaves that draw it.
  const [attentionSelected, setAttentionSelected] = useState(NO_IDS);
  const elements = useElementIndex();
  const hoveredIssue = useHoveredIssue();
  const onIssueHover = useIssueHover();
  const observation = useNativeObservation();
  const native = source.native;

  const [pictureHost, setPictureHost] = useState<HTMLDivElement | null>(null);
  const [pictureSize, setPictureSize] = useState<Size | null>(null);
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
  const overviewRequest = request
    ? { ...request, contextRepresentation: "overview" as const }
    : null;
  const captured = useCapture(
    pictureSize ? overviewRequest : null,
    pictureSize && contextRepresentation === "meshes" ? request : null,
    native,
    source.version,
    content.capture?.cuts,
  );
  const fixture = content.capture?.meshes;
  const capture = fixture ? { ...captured, meshes: fixture, focusMeshes: fixture } : captured;
  const pictureDocument = native ?? source.doc;
  const pictureKey = request ? pictureDocument : null;
  const { read, holding, displayState } = usePictureRead(
    capture,
    pictureKey,
    source.label,
    source.refreshing,
  );
  const meshes = read.meshes;
  const bounds = useMemo<PictureBounds | null>(() => {
    if (meshes)
      return {
        scene: meshes.bounds,
        subject: boundsOfInstances(meshes, (i) => i.focus) ?? meshes.bounds,
        points: () => framingPoints(meshes),
      };
    const own = boundsOfPoints(centrelinePoints(content.lines));
    return own && { scene: own, subject: own };
  }, [meshes, content.lines]);

  const devStrands = useDevStrands(!!content.strands, content.lines, meshes);
  const strands = content.strands ?? devStrands?.strands ?? NO_STRANDS;
  const strandLines = devStrands?.lines ?? content.lines;
  const overSubjects = content.over ?? devStrands?.over;
  const members = useMemo(
    () => membersWithStrands(content.members ?? NO_MEMBERS, strands),
    [content.members, strands],
  );
  useMembers(doc, members);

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
    return () => {
      if (jump.current === callback) jump.current = null;
    };
  });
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
          draw: ({ meshes: m }) => [...built, ...(m ? alarmLayers(m, overIds) : [])],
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

  // A derived atom changes only when the hovered strand does, not with every hovered element.
  const hoveredStrandAtom = useMemo(() => {
    const keys = new Set<string>(strands.map((strand) => strand.key));
    return Atom.make((get) => {
      const over = get(hoveredRef);
      return over?.doc === doc && keys.has(over.key) ? over.key : null;
    });
  }, [strands, doc]);
  const hoveredStrand = useAtomValue(hoveredStrandAtom);
  const selectedStrand = strands.find((strand) => selectedKeysAtom.has(strand.key))?.key ?? "";
  const picture = page.picture;
  const flat = content.flat;
  const swap = () => setPage({ picture: picture === "model" && flat ? flat.key : "model" });

  const pickedElement = elements.idOf(page.selected);
  const pickedId = Number.isFinite(pickedElement) ? pickedElement : null;
  const pickedKey: SubjectKey | null = page.selected.includes(":")
    ? (page.selected as SubjectKey)
    : null;
  const widen = content.widen;
  const selectedSig = [...attentionSelected].join();
  const selected = useMemo(() => {
    if (pickedId == null) return new Set(attentionSelected);
    const key = elements.keyOf(pickedId);
    return new Set([
      pickedId,
      ...(key && widen ? widen(key) : []).map(elements.idOf).filter(Number.isFinite),
    ]);
  }, [selectedSig, pickedId, widen]); // eslint-disable-line react-hooks/exhaustive-deps

  // Hovering an element lights its smallest admitted group (a section), as element ids.
  const hoverGroup = useMemo(() => {
    if (!content.hoverGroups || !content.members) return undefined;
    const groups = new Map<SubjectKey, readonly number[]>();
    for (const [leaf, group] of hoverGroupsOf(content.members, content.hoverGroups))
      if (elementUniqueId(leaf) !== null)
        groups.set(leaf, group.map(elements.idOf).filter(Number.isFinite));
    return (hovered: SubjectKey) => groups.get(hovered);
  }, [content.members, content.hoverGroups, elements]);

  // Section, clip, plane, and annotation overlay state (folded from ModelPicture).
  const sceneView = useMemo(() => sceneViewSchema.parse(page.sceneView), [page.sceneView]);
  const paintOf = useMemo(() => content.paint?.(meshes), [content.paint, meshes]);
  const sectionSubject = useMemo(
    () =>
      meshes
        ? (boundsOfInstances(meshes, (i) => (paintOf ? paintOf(i)?.tier === "subject" : i.focus)) ??
          bounds?.subject ??
          null)
        : (bounds?.subject ?? null),
    [meshes, paintOf, bounds],
  );
  const look = useSyncExternalStore(knobsChanged, LOOK.read, LOOK.read);
  const preset = look.layers.preset === "page" ? sceneView.preset : look.layers.preset;
  const latestSection = useRef({ sceneView, documentKey: pictureKey, bounds, setPage });
  latestSection.current = { sceneView, documentKey: pictureKey, bounds, setPage };
  const [editor] = useState(
    () =>
      new SectionEditorController(
        () => ({
          document: latestSection.current.documentKey,
          section: latestSection.current.sceneView.section,
        }),
        () => latestSection.current.bounds?.scene ?? null,
        (section) =>
          latestSection.current.setPage({
            sceneView: { ...latestSection.current.sceneView, section },
          }),
      ),
  );
  const draft = useSyncExternalStore(editor.subscribe, editor.read);
  useEffect(() => {
    editor.reconcile();
  }, [editor, sceneView.section, pictureKey]);
  useEffect(() => () => editor.cancel(), [editor]);
  const [sectionDraft, setSectionDraft] = useState<Section | undefined>();
  const section = draft && !draft.refusal ? draft.section : (sectionDraft ?? sceneView.section);
  const [editing, setEditing] = useState(false);
  const [axis, setAxis] = useState<PlaneAxis | null>(null);
  const [axisPose, setAxisPose] = useState<{ axis: PlaneAxis; viewport: PlaneViewport } | null>(
    null,
  );
  const [thumbs, setThumbs] = useState<Partial<Record<PlaneAxis, HTMLCanvasElement | null>>>({});
  const thumbnail = useCallback((a: PlaneAxis, canvas: HTMLCanvasElement | null) => {
    setThumbs((before) => (before[a] === canvas ? before : { ...before, [a]: canvas }));
  }, []);
  useEffect(() => {
    setEditing(false);
    setAxis(null);
    setAxisPose(null);
  }, [pictureKey]);

  const clip = useMemo(() => {
    const cut =
      section ??
      (look.layers.preset === "nearby-structure" && sectionSubject
        ? fitSection(sectionSubject, look.section.paddingFt)
        : null);
    try {
      const volume = sectionVolume(cut, bounds?.scene);
      return {
        volume: volume && { ...volume, preview: draft !== null || sectionDraft !== undefined },
        refusal: null,
      };
    } catch (error) {
      return { volume: null, refusal: error instanceof Error ? error.message : "Invalid section" };
    }
  }, [
    section,
    sectionSubject,
    look.layers.preset,
    look.section.paddingFt,
    draft,
    sectionDraft,
    bounds,
  ]);
  const clipVolume = clip.volume;
  const shownView = { preset, section: section ?? clipVolume?.section ?? null };
  const baseLayers = useMemo(
    () => drawn.flatMap((layer) => layer.draw({ meshes, paintOf })),
    [drawn, meshes, paintOf],
  );
  const pictureLayers = useMemo(
    () => [
      ...baseLayers,
      ...(editing && section?.kind === "cuts" && bounds && !draft?.refusal && !clip.refusal
        ? [cutCurtain(section.cuts, bounds.scene)]
        : []),
    ],
    [baseLayers, editing, section, bounds, draft?.refusal, clip.refusal],
  );
  const commitSection = (next: Section) => {
    setSectionDraft(undefined);
    setPage({ sceneView: { ...sceneView, section: next } });
  };

  const held = useRef<OrbitViewport | null>(null);
  const livePose = useSyncExternalStore(orbit.subscribe, () =>
    meshes && held.current && orbit.moving() ? held.current : (held.current = orbit.read()),
  );
  // The overlay is laid out for a settled camera. While the camera moves its labels follow their
  // elements outside React (`sticky-labels.ts`) instead of fading out and popping back.
  const annotations = useRef<HTMLDivElement | null>(null);
  const [sticky] = useState(createStickyLabels);
  const [said, setSaid] = useState<string | null>(null);
  const [framed, setFramed] = useState<{ project: Project; size: Size } | null>(null);
  const lastFrame = useRef(framed);
  useEffect(() => {
    if (lastFrame.current !== framed && !orbit.moving()) setFramed(lastFrame.current);
  }, [livePose]); // eslint-disable-line react-hooks/exhaustive-deps
  const overlayFrame = meshes
    ? framed
    : livePose && bounds && pictureSize
      ? { project: viewportProject(livePose, bounds.scene, pictureSize), size: pictureSize }
      : null;
  const overlayProject = overlayFrame?.project;
  const overlaySection = clip.refusal ? null : shownView.section;
  const annotationProject = useMemo(
    () =>
      overlayProject
        ? sticky.record(sectionProject(overlayProject, overlaySection, bounds?.scene))
        : null,
    [sticky, overlayProject, overlaySection, bounds?.scene],
  );
  // A freshly laid-out overlay stands where React put it: drop the travel from the last move.
  useLayoutEffect(() => sticky.settle(), [sticky, annotationProject]);
  const plane = useMemo(
    () =>
      axis && bounds && pictureSize
        ? {
            axis,
            viewport:
              axisPose?.axis === axis
                ? axisPose.viewport
                : fitPlane(axis, bounds.scene, pictureSize),
          }
        : null,
    [axis, axisPose, bounds, pictureSize],
  );

  const keysOf = useMemo(() => {
    const out = new Map<number, string[]>();
    for (const i of meshes?.instances ?? [])
      if (i.revitId !== null) out.set(i.revitId, [...(out.get(i.revitId) ?? []), i.key]);
    return out;
  }, [meshes]);
  const toKeys = (ids: ReadonlySet<number>) =>
    ids.size ? new Set([...ids].flatMap((id) => keysOf.get(id) ?? [])) : NONE;
  const selectedMeshKeys = useMemo(() => toKeys(selected), [selected, keysOf]); // eslint-disable-line react-hooks/exhaustive-deps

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
  const hoverMark = (target: IssueTarget | null) =>
    target?.subject
      ? setHovered(registry, { doc, key: target.key as SubjectKey })
      : onIssueHover(target?.key ?? null);

  const [landed, setLanded] = useState<{ box: DOMRect | null; n: number } | null>(null);
  const [absent, setAbsent] = useState<string | null>(null);
  const markLanding = (ids: ReadonlySet<number>) => () => {
    const hostRect = pictureHost?.getBoundingClientRect();
    const box = onScreen(boundsOfIds(meshes, content.lines, ids, elements));
    setLanded({
      n: performance.now(),
      box:
        box && hostRect
          ? DOMRect.fromRect({
              x: box.x - hostRect.left,
              y: box.y - hostRect.top,
              width: box.width,
              height: box.height,
            })
          : null,
    });
  };
  const jumpTo = (stage: Pick<ReturnType<typeof useStage>, "poseOf">, key: SubjectKey) => {
    const { selected: next, ids } = jumpSubject(key, members, elements);
    const same = next === page.selected;
    const box = ids.size ? boundsOfIds(meshes, content.lines, ids, elements) : null;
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
    meshes,
    orbit,
    hoverGroup,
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

  const status =
    (clip.refusal
      ? `Section refused: ${clip.refusal}. Clear or edit the cut; showing the unsectioned scene.`
      : null) ??
    said ??
    (read.error
      ? `scene: ${read.error instanceof Error ? read.error.message : JSON.stringify(read.error)}`
      : !meshes
        ? "no meshes: choose a system on a Revit document"
        : null);
  useBusy(capture.pending, "capturing meshes…");

  return (
    <PictureStage
      goTo={(stage) => content.goTo?.((key) => jumpTo(stage, key)) ?? null}
      kind="orbit"
      orbit={orbit}
      bounds={bounds}
      host={pictureHost}
      selectedBounds={boundsOfIds(meshes, content.lines, selected, elements)}
      clearSelection={clearPick}
    >
      {(stage) => {
        pictureJump.current = (key) => jumpTo(stage, key);
        const frameAt = (key: string | null) =>
          stage.frameOn(key && meshes ? boundsOfInstances(meshes, (i) => i.key === key) : null);
        const detailRefusal = native
          ? null
          : "Choose a current Revit document to read detailed geometry";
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
          <div
            data-model-picture=""
            aria-busy={read.pending || undefined}
            data-reading={read.pending ? "pending" : undefined}
            className="relative min-h-0 flex-1 overflow-hidden"
            onPointerMove={() => holdCitation(registry)}
          >
            {!read.pending && status && (
              <Docked corner="tl">
                <div className="flex min-w-0 p-1">
                  <OutcomeLine kind={read.error ? "error" : "advisory"} text={status} />
                </div>
              </Docked>
            )}
            <Scene3D
              readout={readout}
              className="size-full"
              meshes={meshes}
              focusMeshes={read.focusMeshes}
              pickingEnabled={displayState === "current"}
              orbit={orbit}
              orbitPivot={stage.orbitPivot}
              wheelHost={pictureHost}
              selected={selectedMeshKeys}
              hoverGroup={hoverGroup}
              paintOf={paintOf}
              contextMode={
                page.context === "off"
                  ? "off"
                  : preset === "nearby-structure"
                    ? "lines"
                    : page.context
              }
              kinds={content.kinds}
              colour={content.colour}
              contextRadiusFt={page.contextRadiusFt}
              preset={preset}
              clipVolume={clipVolume}
              plane={plane}
              onPlane={(viewport) => {
                if (axis) setAxisPose({ axis, viewport });
              }}
              thumbs={thumbs}
              isolated={layers.has("meshes") ? null : NONE}
              layers={pictureLayers}
              hoveredIssue={hoveredIssue ?? hoveredStrand}
              focusedIssue={page.issue || selectedStrand}
              onIssueHover={hoverMark}
              onIssuePick={pickMark}
              onProject={(project, at, _ray, moving) => {
                lastFrame.current = { project, size: at };
                if (moving || orbit.moving()) sticky.follow(annotations.current, project);
                else setFramed(lastFrame.current);
              }}
              onDoubleClick={(hit) => frameAt(hit?.instance.key ?? null)}
              onPick={(hit, event) => {
                if (event.detail > 1) return;
                if (!hit) return clearPick();
                if (hit.instance.revitId === null) return setSaid("linked element, not selectable");
                setSaid(null);
                pick(hit.instance.revitId);
              }}
            />
            <Docked corner="tr" label="section and context">
              <div className="flex max-w-112 flex-col items-start gap-1 p-1">
                {sectionSubject && (
                  <SectionControls
                    view={shownView}
                    subject={sectionSubject}
                    padding={look.section.paddingFt}
                    proximity={{
                      radiusFt: page.contextRadiusFt,
                      onChange: (radius) => setPage({ contextRadiusFt: radius }),
                    }}
                    onChange={(next) => {
                      editor.cancel();
                      setSectionDraft(undefined);
                      setPage({ sceneView: next });
                    }}
                    onEdit={() => {
                      editor.cancel();
                      setSectionDraft(undefined);
                      setEditing(!editing);
                      setAxis(editing ? null : "top");
                    }}
                  />
                )}
                <Switcher
                  label="Context style"
                  value={page.context ?? "off"}
                  options={[
                    { value: "off", label: "off", hint: "Hide context" },
                    { value: "lines", label: "lines", hint: "Context edges" },
                    { value: "glass", label: "glass", hint: "Transparent context" },
                  ]}
                  onChange={(style) => setPage({ context: style as ContextMode })}
                />
                <OutcomeLine
                  kind="advisory"
                  text={[
                    contextRepresentation === "meshes" ? "Detailed context" : "Overview",
                    read.notice ?? "",
                    read.contextError
                      ? `context: ${read.contextError instanceof Error ? read.contextError.message : JSON.stringify(read.contextError)}`
                      : "",
                    read.completeness?.complete === false
                      ? (CONTEXT_LIMITS[read.completeness.limitReason ?? ""] ?? "Context limited")
                      : "",
                    read.completeness?.deferredCandidates === null
                      ? "Additional context deferred"
                      : read.completeness?.deferredCandidates
                        ? `${read.completeness.deferredCandidates} deferred`
                        : "",
                    read.completeness?.acquisitionLimitedElements
                      ? `${read.completeness.acquisitionLimitedElements} geometry limited`
                      : "",
                    read.omittedElements
                      ? `${read.omittedElements} omitted at the geometry limit`
                      : "",
                    read.unavailableElements ? `${read.unavailableElements} unavailable` : "",
                  ]
                    .filter(Boolean)
                    .join(" / ")}
                />
                <DetailedRead
                  refusal={detailRefusal}
                  metadata={read.metadata}
                  pending={!detailRefusal && contextRepresentation === "meshes" && read.pending}
                  overview={contextRepresentation === "meshes"}
                  onRead={() =>
                    setContextRepresentation(
                      contextRepresentation === "meshes" ? CONTEXT_DEFAULT : "meshes",
                    )
                  }
                />
              </div>
            </Docked>
            {overlayFrame && annotationProject ? (
              <div
                inert={read.pending || undefined}
                ref={annotations}
                className="pointer-events-none absolute inset-0"
              >
                {meshes && (
                  <svg className="pointer-events-none absolute inset-0 size-full">
                    <ContinuationMarks meshes={meshes} project={annotationProject} />
                  </svg>
                )}
                {content.overlay?.({
                  project: annotationProject,
                  camera: overlayFrame.project,
                  size: overlayFrame.size,
                  meshes,
                  paintOf,
                  selected,
                  pick: (id) => pick(id),
                  frame: (id) =>
                    frameAt(meshes?.instances.find((i) => i.revitId === id)?.key ?? null),
                })}
                {meshes &&
                  sectionSubject &&
                  shownView.section &&
                  shownView.section.kind !== "cuts" &&
                  !axis && (
                    <SectionHandles
                      section={shownView.section}
                      subject={sectionSubject}
                      project={overlayFrame.project}
                      onPreview={setSectionDraft}
                      onCommit={commitSection}
                    />
                  )}
              </div>
            ) : null}
            {editing && bounds && (
              <SectionEditor
                controller={editor}
                section={sceneView.section}
                bounds={bounds.scene}
                axis={axis}
                viewport={plane?.viewport ?? null}
                onAxis={setAxis}
                thumbnail={thumbnail}
              />
            )}
          </div>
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
              <SelectionProbe onChange={setAttentionSelected} />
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

import { sceneViewSchema, type PicturePage, type PlaneViewport } from "@pe/host-contracts/agent";
import { OutcomeLine, Switcher } from "@pe/ui/write";
import { subscribe as knobsChanged } from "@pe/web-kernel/knobs/knobs";
import type { PictureBounds } from "@pe/web-kernel/scene/framing";
import { LOOK } from "@pe/web-kernel/scene/grounds";
import { boundsOfInstances } from "@pe/web-kernel/scene/orbit";
import { fitPlane, type PlaneAxis } from "@pe/web-kernel/scene/plane";
import type { Size } from "@pe/web-kernel/scene/projection";
import { fitSection, sectionVolume, type Section } from "@pe/web-kernel/scene/section";
import type { Bounds, ContextMode, PaintOf, SceneMeshes } from "@pe/web-kernel/scene/types";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { CONTEXT_DEFAULT, type PictureContext } from "./navigation";
import { SectionControls } from "#/scene/section-controls";
import { SectionEditorController } from "#/scene/section-editor-controller";
import { DetailedRead } from "./detail";
import { Docked } from "./docks";
import type { usePictureRead } from "./read";

const CONTEXT_LIMITS: Record<string, string> = {
  "output-budget": "Context limited by geometry budget",
  "acquisition-budget": "Context limited by geometry budget",
  "memory-growth": "Context limited to protect Revit memory",
  "memory-headroom": "Context limited to protect Revit memory",
  "element-acquisition-limit": "Some context elements exceed the geometry limit",
};

export function usePictureSections<L extends string, F extends string>(opts: {
  page: PicturePage<L, F>;
  setPage: (next: Partial<PicturePage<L, F>>) => void;
  pictureKey: string | null;
  meshes: SceneMeshes | null;
  paintOf: PaintOf | undefined;
  bounds: PictureBounds | null;
  pictureSize: Size | null;
}) {
  const { page, setPage, pictureKey, meshes, paintOf, bounds, pictureSize } = opts;

  const sceneView = useMemo(() => sceneViewSchema.parse(page.sceneView), [page.sceneView]);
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
  const onPlane = (viewport: PlaneViewport) => {
    if (axis) setAxisPose({ axis, viewport });
  };
  const commitSection = (next: Section) => {
    setSectionDraft(undefined);
    setPage({ sceneView: { ...sceneView, section: next } });
  };

  return {
    sceneView,
    sectionSubject,
    look,
    preset,
    editor,
    draft,
    setSectionDraft,
    section,
    editing,
    setEditing,
    axis,
    setAxis,
    thumbs,
    thumbnail,
    clip,
    clipVolume,
    shownView,
    plane,
    onPlane,
    commitSection,
  };
}

export function SectionAndContextDock<L extends string, F extends string>(opts: {
  page: PicturePage<L, F>;
  setPage: (next: Partial<PicturePage<L, F>>) => void;
  sectionSubject: Bounds | null;
  shownView: ReturnType<typeof usePictureSections<L, F>>["shownView"];
  paddingFt: number;
  editor: SectionEditorController;
  editing: boolean;
  setEditing: (editing: boolean) => void;
  setAxis: (axis: PlaneAxis | null) => void;
  setSectionDraft: (draft: Section | undefined) => void;
  contextRepresentation: PictureContext;
  setContextRepresentation: (representation: PictureContext) => void;
  detailRefusal: string | null;
  read: ReturnType<typeof usePictureRead>["read"];
}) {
  const {
    page,
    setPage,
    sectionSubject,
    shownView,
    paddingFt,
    editor,
    editing,
    setEditing,
    setAxis,
    setSectionDraft,
    contextRepresentation,
    setContextRepresentation,
    detailRefusal,
    read,
  } = opts;

  return (
    <Docked corner="tr" label="section and context">
      <div className="flex max-w-112 flex-col items-start gap-1 p-1">
        {sectionSubject && (
          <SectionControls
            view={shownView}
            subject={sectionSubject}
            padding={paddingFt}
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
            read.omittedElements ? `${read.omittedElements} omitted at the geometry limit` : "",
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
  );
}

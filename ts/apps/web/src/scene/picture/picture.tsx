/**
 * The one route-level 3D picture composition root. Wires capture/retention (`read.ts`),
 * navigation/orbit (`navigation.ts`), attention selection (`selection.ts`), layers/strands
 * (`layers.ts`), sections/context (`sections.tsx`), overlay (`overlay.tsx`), corner docks
 * (`docks.tsx`), floaters (`floaters.tsx`), and toolbar/chords (`toolbar.tsx`).
 */
import { RegistryContext } from "@effect/atom-react";
import type { DocumentKey, PicturePage } from "@pe/host-contracts/agent";
import { useBusy } from "@pe/ui/pane";
import { OutcomeLine } from "@pe/ui/write";
import { AttentionDocument, holdCitation, type SubjectKey } from "@pe/web-kernel/attention";
import { useElementIndex } from "@pe/web-kernel/element-index";
import { useNativeObservation } from "@pe/web-kernel/revit/observation";
import { boundsOfInstances } from "@pe/web-kernel/scene/orbit";
import type { PictureContent } from "@pe/web-kernel/scene/picture/content";
import { useContext, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { PictureReadout } from "#/scene/readout";
import { Scene3D } from "#/scene/scene3d";
import { SectionEditor } from "#/scene/section-editor";
import { PictureStage } from "#/scene/stage-controller";
import { Docked, DockHosts, Docks, usePictureDocks } from "./docks";
import { usePictureFloaters } from "./floaters";
import { usePictureLayers, usePictureStrands } from "./layers";
import { boundsOfIds, usePictureCapture, usePictureHost, usePictureNavigation } from "./navigation";
import { PictureOverlay, usePictureOverlay } from "./overlay";
import { SectionAndContextDock, usePictureSections } from "./sections";
import { SelectionProbe, usePictureSelection } from "./selection";
import { PictureToolbarActions, usePictureChords } from "./toolbar";
import "./picture.css";

const NONE: ReadonlySet<string> = new Set();

/** What the route's pane frame draws around the picture: a head (title, help, actions) and the body. */
export type PicturePane = (
  body: ReactNode,
  head: { title?: ReactNode; help: string; actions: ReactNode },
) => ReactNode;

export function Picture<L extends string, F extends string>({
  source,
  page,
  setPage,
  renderPane,
  content,
  jump,
}: {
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
  jump?: RefObject<((key: SubjectKey) => void) | null>;
}) {
  const doc = useContext(AttentionDocument);
  if (!doc) throw new Error("Picture requires an AttentionScope (attention document)");
  const registry = useContext(RegistryContext);
  const elements = useElementIndex();
  const observation = useNativeObservation();
  const { pictureHost, setPictureHost, pictureSize } = usePictureHost();

  const {
    contextRepresentation,
    setContextRepresentation,
    capture,
    pictureKey,
    read,
    holding,
    displayState,
    meshes,
    bounds,
  } = usePictureCapture({ source, page, content, pictureSize });
  const paintOf = useMemo(() => content.paint?.(meshes), [content.paint, meshes]);

  const { strands, strandLines, overSubjects, members } = usePictureStrands({
    strands: content.strands,
    lines: content.lines,
    over: content.over,
    members: content.members,
    meshes,
  });

  const { pose, orbit, pictureJump, landed, setLanded, absent, setAbsent, jumpTo } =
    usePictureNavigation({
      pictureKey,
      pictureHost,
      pictureSize,
      bounds,
      meshes,
      lines: content.lines,
      members,
      elements,
      page,
      setPage,
      jump,
    });

  const selection = usePictureSelection({
    doc,
    elements,
    meshes,
    members,
    strands,
    page,
    setPage,
    content,
    onClearAbsent: () => setAbsent(null),
  });

  const sections = usePictureSections({
    page,
    setPage,
    pictureKey,
    meshes,
    paintOf,
    bounds,
    pictureSize,
  });

  const { visibleLayers, layersSet, toggleLayerKey, pictureLayers } = usePictureLayers({
    pageLayers: page.layers,
    layerOptions: content.layerOptions,
    setPage,
    strands,
    strandLines,
    overSubjects,
    members,
    contentLayers: content.layers,
    meshes,
    paintOf,
    elements,
    editing: sections.editing,
    section: sections.section,
    bounds,
    sectionRefused: Boolean(sections.draft?.refusal || sections.clip.refusal),
  });

  const overlay = usePictureOverlay({
    orbit,
    meshes,
    bounds,
    pictureSize,
    overlaySection: sections.clip.refusal ? null : sections.shownView.section,
  });

  const picture = page.picture;
  const flat = content.flat;
  const swap = () => setPage({ picture: picture === "model" && flat ? flat.key : "model" });

  const [said, setSaid] = useState<string | null>(null);
  const { docks, dockRefs } = usePictureDocks();
  const stageScope = useRef<HTMLElement | null>(null);
  stageScope.current = pictureHost;

  const floaters = usePictureFloaters({
    picture,
    pose,
    bounds,
    lines: content.lines,
    meshes,
    orbit,
    hoverGroup: selection.hoverGroup,
    swap,
    flat: flat && { key: flat.key, label: flat.label, small: () => flat.render("inset") },
    legend: content.furniture?.legend,
  });
  const chords = usePictureChords({
    flat,
    swap,
    layerOptions: content.layerOptions,
    toggleLayerKey,
    floaters,
    stageScope,
  });

  const status =
    (sections.clip.refusal
      ? `Section refused: ${sections.clip.refusal}. Clear or edit the cut; showing the unsectioned scene.`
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
      selectedBounds={boundsOfIds(meshes, content.lines, selection.selected, elements)}
      clearSelection={selection.clearPick}
    >
      {(stage) => {
        pictureJump.current = (key) => jumpTo(stage, key);
        const frameAt = (key: string | null) =>
          stage.frameOn(key && meshes ? boundsOfInstances(meshes, (i) => i.key === key) : null);
        const detailRefusal = source.native
          ? null
          : "Choose a current Revit document to read detailed geometry";
        const readout = (
          <PictureReadout
            title={
              selection.pickedKey == null
                ? undefined
                : content.name(selection.pickedKey)?.trim() || "unnamed element"
            }
            pending={read.pending ? "refreshing" : undefined}
            retained={
              holding
                ? `showing ${holding.system}`
                : read.pending
                  ? "the last read stays drawn"
                  : undefined
            }
            summary={selection.pickedKey != null ? undefined : content.readout.summary}
            onClear={selection.pickedKey == null ? undefined : () => selection.pick(null)}
          >
            {selection.pickedKey != null
              ? content.readout.facts?.(selection.pickedKey)
              : content.readout.idle}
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
              selected={selection.selectedMeshKeys}
              hoverGroup={selection.hoverGroup}
              paintOf={paintOf}
              contextMode={
                page.context === "off"
                  ? "off"
                  : sections.preset === "nearby-structure"
                    ? "lines"
                    : page.context
              }
              kinds={content.kinds}
              colour={content.colour}
              contextRadiusFt={page.contextRadiusFt}
              preset={sections.preset}
              clipVolume={sections.clipVolume}
              plane={sections.plane}
              onPlane={sections.onPlane}
              thumbs={sections.thumbs}
              isolated={layersSet.has("meshes") ? null : NONE}
              layers={pictureLayers}
              hoveredIssue={selection.hoveredIssue ?? selection.hoveredStrand}
              focusedIssue={page.issue || selection.selectedStrand}
              onIssueHover={selection.hoverMark}
              onIssuePick={selection.pickMark}
              onProject={overlay.onProject}
              onDoubleClick={(hit) => frameAt(hit?.key ?? null)}
              onPick={(hit, event) => {
                if (event.detail > 1) return;
                if (!hit) return selection.clearPick();
                if (hit.revitId === null) return setSaid("linked element, not selectable");
                setSaid(null);
                selection.pick(hit.revitId);
              }}
            />
            <SectionAndContextDock
              page={page}
              setPage={setPage}
              sectionSubject={sections.sectionSubject}
              shownView={sections.shownView}
              paddingFt={sections.look.section.paddingFt}
              editor={sections.editor}
              editing={sections.editing}
              setEditing={sections.setEditing}
              setAxis={sections.setAxis}
              setSectionDraft={sections.setSectionDraft}
              contextRepresentation={contextRepresentation}
              setContextRepresentation={setContextRepresentation}
              detailRefusal={detailRefusal}
              read={read}
            />
            <PictureOverlay
              pending={read.pending}
              annotations={overlay.annotations}
              overlayFrame={overlay.overlayFrame}
              annotationProject={overlay.annotationProject}
              meshes={meshes}
              paintOf={paintOf}
              selected={selection.selected}
              pick={selection.pick}
              frameAt={frameAt}
              overlay={content.overlay}
              sectionSubject={sections.sectionSubject}
              shownSection={sections.shownView.section}
              axis={sections.axis}
              onPreviewSection={sections.setSectionDraft}
              onCommitSection={sections.commitSection}
            />
            {sections.editing && bounds && (
              <SectionEditor
                controller={sections.editor}
                section={sections.sceneView.section}
                bounds={bounds.scene}
                axis={sections.axis}
                viewport={sections.plane?.viewport ?? null}
                onAxis={sections.setAxis}
                thumbnail={sections.thumbnail}
              />
            )}
          </div>
        );

        return renderPane(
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
            <SelectionProbe onChange={selection.setAttentionSelected} />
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
            <DockHosts dockRefs={dockRefs} />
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
          </div>,
          {
            title: content.furniture?.title,
            help: [stage.help, ...chords.map((c) => `${c.chord}: ${c.says}`)].join(" · "),
            actions: (
              <PictureToolbarActions
                pickedId={selection.pickedId}
                observation={observation}
                goTo={stage.goTo}
                extraActions={content.furniture?.actions}
                flat={flat}
                picture={picture}
                onPicture={(next) => setPage({ picture: next })}
                layerOptions={content.layerOptions}
                visibleLayers={visibleLayers}
                toggleLayerKey={toggleLayerKey}
                floaters={floaters}
              />
            ),
          },
        );
      }}
    </PictureStage>
  );
}

import { toggleLayer, type PicturePage, type SceneSection } from "@pe/host-contracts/agent";
import type { Members, SubjectKey } from "@pe/web-kernel/attention";
import { elementUniqueId, type ElementIndex } from "@pe/web-kernel/element-index";
import { alarmLayers } from "@pe/web-kernel/scene/damage";
import type { PictureBounds } from "@pe/web-kernel/scene/framing";
import {
  layersOn,
  type LayerOption,
  type PictureLayer,
  type PictureLine,
  type PictureStrand,
} from "@pe/web-kernel/scene/picture/content";
import type { PaintOf, SceneMeshes } from "@pe/web-kernel/scene/types";
import { browserHasDocument } from "@pe/web-kernel/shell/browser-address";
import { useEffect, useMemo, useState } from "react";
import { browserAddress } from "#/route/url";
import { cutCurtain } from "#/scene/cut-curtain";
import { strandLayers } from "#/scene/strands";
import { leavesOf, membersWithStrands } from "./selection";

const NO_MEMBERS: Members = new Map();
const NO_STRANDS: readonly PictureStrand[] = [];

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

export function usePictureStrands(opts: {
  strands?: readonly PictureStrand[];
  lines: readonly PictureLine[];
  over?: ReadonlySet<SubjectKey>;
  members?: Members;
  meshes: SceneMeshes | null;
}) {
  const { strands: contentStrands, lines, over, members: contentMembers, meshes } = opts;
  const devStrands = useDevStrands(!!contentStrands, lines, meshes);
  const strands = contentStrands ?? devStrands?.strands ?? NO_STRANDS;
  const strandLines = devStrands?.lines ?? lines;
  const overSubjects = over ?? devStrands?.over;
  const members = useMemo(
    () => membersWithStrands(contentMembers ?? NO_MEMBERS, strands),
    [contentMembers, strands],
  );
  return { strands, strandLines, overSubjects, members };
}

export function usePictureLayers<L extends string, F extends string>(opts: {
  pageLayers: PicturePage<L, F>["layers"];
  layerOptions: readonly LayerOption<L>[];
  setPage: (next: Partial<PicturePage<L, F>>) => void;
  strands: readonly PictureStrand[];
  strandLines: readonly PictureLine[];
  overSubjects?: ReadonlySet<SubjectKey>;
  members: Members;
  contentLayers?: readonly PictureLayer[];
  meshes: SceneMeshes | null;
  paintOf: PaintOf | undefined;
  elements: ElementIndex;
  editing: boolean;
  section: SceneSection | null;
  bounds: PictureBounds | null;
  sectionRefused: boolean;
}) {
  const {
    pageLayers,
    layerOptions,
    setPage,
    strands,
    strandLines,
    overSubjects,
    members,
    contentLayers,
    meshes,
    paintOf,
    elements,
    editing,
    section,
    bounds,
    sectionRefused,
  } = opts;

  // By content: the page hands a fresh array for the same layers on every route render, and a
  // fresh array here would rebuild every drawn layer below.
  const layersKey = layersOn(pageLayers, layerOptions).join("\n");
  const visibleLayers = useMemo(
    () => layersOn(pageLayers, layerOptions),
    [layersKey], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const layersSet = useMemo(() => new Set<string>(visibleLayers), [visibleLayers]);
  const toggleLayerKey = (key: L) =>
    setPage({
      layers: toggleLayer(
        layerOptions.map((option) => option.key),
        visibleLayers,
        key,
      ),
    });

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
    const overIds = new Set([...overKeys].map((k) => elements.idOf(k)));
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
      ...(contentLayers ?? []).filter((l) => !l.toggle || visibleLayers.includes(l.toggle as L)),
    ],
    [coreLayer, contentLayers, visibleLayers],
  );
  const baseLayers = useMemo(
    () => drawn.flatMap((layer) => layer.draw({ meshes, paintOf })),
    [drawn, meshes, paintOf],
  );
  const pictureLayers = useMemo(
    () => [
      ...baseLayers,
      ...(editing && section?.kind === "cuts" && bounds && !sectionRefused
        ? [cutCurtain(section.cuts, bounds.scene)]
        : []),
    ],
    [baseLayers, editing, section, bounds, sectionRefused],
  );

  return { visibleLayers, layersSet, toggleLayerKey, pictureLayers };
}

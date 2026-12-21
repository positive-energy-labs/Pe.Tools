import type { ReactNode } from "react";
import type { Members, SubjectKey } from "../../attention.tsx";
import type { Key } from "@pe/ui/write";
import type { PicturePage } from "@pe/host-contracts/agent";
import type { ColourMode, IssueTarget, Kinds, Layer3D, PaintOf, SceneMeshes } from "../types";
import type { Project, Size } from "../projection";

export type PictureLine = { key: SubjectKey; points: readonly (readonly number[])[] };
export type PictureStrand = {
  key: SubjectKey;
  path: readonly SubjectKey[];
  heavy?: boolean;
};
export type PictureOverlayFrame = {
  project: Project;
  camera: Project;
  size: Size;
  meshes: SceneMeshes | null;
  paintOf: PaintOf | undefined;
  selected: ReadonlySet<number>;
  pick: (id: number, at: { x: number; y: number }) => void;
  frame: (id: number) => void;
};
export type PictureLayer = {
  key: string;
  toggle?: string;
  draw: (ctx: { meshes: SceneMeshes | null; paintOf: PaintOf | undefined }) => readonly Layer3D[];
};

export interface PictureContent<L extends string = string, F extends string = string> {
  focus: { walked: readonly number[]; near: readonly number[] };
  members?: Members;
  hoverGroups?: (group: SubjectKey) => boolean;
  widen?: (key: SubjectKey) => readonly SubjectKey[];
  capture?: { maxTriangles?: number; cuts?: SceneMeshes["cuts"]; meshes?: SceneMeshes | null };
  lines: readonly PictureLine[];
  strands?: readonly PictureStrand[];
  over?: ReadonlySet<SubjectKey>;
  name: (key: SubjectKey) => string;
  paint?: (meshes: SceneMeshes | null) => PaintOf | undefined;
  kinds: Kinds;
  colour: ColourMode;
  layers?: readonly PictureLayer[];
  layerOptions: readonly LayerOption<L>[];
  overlay?: (frame: PictureOverlayFrame) => ReactNode;
  readout: {
    subject?: string;
    summary: ReactNode;
    idle?: ReactNode;
    facts?: (key: SubjectKey) => ReactNode;
  };
  flat?: {
    key: F;
    label: string;
    says?: string;
    render: (size: "main" | "inset", readout?: ReactNode) => ReactNode;
  };
  goTo?: (jump: (key: SubjectKey) => void) => ReactNode;
  furniture?: { title?: ReactNode; actions?: ReactNode; legend?: ReactNode };
  onIssuePick?: (target: IssueTarget) => void;
  onPick?: (key: SubjectKey | null) => void;
}

export type LayerOption<L extends string = string> = {
  key: L;
  label: string;
  chord?: Key["chord"];
  says?: string;
  off?: true;
};

export const layersOn = <L extends string>(
  layers: PicturePage["layers"],
  options: readonly LayerOption<L>[],
): L[] =>
  options.filter((o) => (layers === "default" ? !o.off : layers.includes(o.key))).map((o) => o.key);

export type PictureParts = Omit<PictureContent, "focus" | "layerOptions"> & {
  focus?: { readonly walked?: readonly number[]; readonly near?: readonly number[] };
  layerOptions?: readonly LayerOption[];
  source?: { readonly version: string; readonly current: boolean };
  label?: string;
  jump?: import("react").RefObject<((key: SubjectKey) => void) | null>;
};

export interface PictureOverlayProps<C> {
  readonly ctx: C;
  readonly scope: import("@pe/host-contracts/agent/slots").PictureScope;
  picture(parts: PictureParts): ReactNode;
}

import type * as THREE from "three";
import type { RevitDetailSpaceScene } from "@pe/host-contracts/generated";
import type { Look } from "./grounds.ts";

export type ScenePrimitive =
  | { kind: "oriented-box"; bounds: Bounds; box: RevitDetailSpaceScene.Artifact.SceneOrientedBox }
  | { kind: "run"; bounds: Bounds; run: RevitDetailSpaceScene.Artifact.SceneRun };

export type Bounds = {
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
};

export type SceneInstance = {
  key: string;
  revitId: number | null;
  sourceElementId?: number;
  sdkSource?: string;
  documentKey: string;
  linkInstanceId: number | null;
  uniqueId: string;
  categoryId: number | null;
  category: string;
  focus: boolean;
  firstVertex: number;
  vertexCount: number;
  primitive?: ScenePrimitive;
};

export type Tier = "subject" | "stub" | "envelope" | "obstacle" | "context";
export type Paint = {
  readonly kind?: string;
  readonly tier: Tier;
  readonly key?: string;
  readonly neighbour?: boolean;
  readonly variant?: number;
};
export type Kinds = Readonly<Record<string, string | { hue: string; l?: number }>>;
export type PaintOf = (instance: SceneInstance) => Paint | undefined;

export class SceneMeshes {
  readonly bounds: Bounds;
  // FOOTGUN: React's development inspector enumerates public geometry on every update, making large meshes expensive to inspect.
  #positions: Float32Array;
  #instances: readonly SceneInstance[];
  #cuts: ReadonlyMap<number, readonly { from: readonly number[]; at: readonly number[] }[]>;
  constructor(
    positions: Float32Array,
    bounds: Bounds,
    instances: readonly SceneInstance[],
    cuts: ReadonlyMap<
      number,
      readonly { from: readonly number[]; at: readonly number[] }[]
    > = new Map(),
  ) {
    this.bounds = bounds;

    this.#positions = positions;
    this.#instances = instances;
    this.#cuts = cuts;
  }
  get cuts() {
    return this.#cuts;
  }
  get positions(): Float32Array {
    return this.#positions;
  }
  get instances(): readonly SceneInstance[] {
    return this.#instances;
  }
}

export type IssueTarget = {
  key: string;
  elementId: number;
  subject?: true;
};
export type IssueState = "rest" | "reach" | "hover" | "focus";
export type LayerFrame = {
  ink?: THREE.Color;
  contains?: (point: readonly number[]) => boolean;
  shown?: (key: string) => boolean;
  look?: Look;
  seconds: number;
  reducedMotion: boolean;
  state: IssueState;
  landed: number;
  selected?: boolean;
  lit?: boolean;
};
export type Layer3D = {
  key: string;
  damage?: { meshes: SceneMeshes; instance: SceneInstance; born: number };
  build(group: THREE.Group): void;
  targets?: readonly IssueTarget[];
  findings?: readonly string[];
  frame?: (group: THREE.Group, at: LayerFrame) => boolean;
};

export type Pick = {
  instance: SceneInstance;
  point: [number, number, number];
  normal?: [number, number, number];
};

export type ClipVolume = {
  data: Float32Array;
  counts: number[];
  keepInside: boolean[];
  section?: import("./section.ts").Section;
  preview?: boolean;
};
export type ContextMode = "off" | "lines" | "glass";
export type ColourMode = "firm" | "mono";

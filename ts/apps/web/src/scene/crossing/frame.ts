import { z } from "zod";
import {
  type SceneSection,
  type spacePinInputSchema,
  type spacePinMeasurementSchema,
} from "@pe/host-contracts/agent";
import type { RevitDetailSpaceScene } from "@pe/host-contracts/generated";
import type { OpRequestOf } from "@pe/host-contracts/operation-types";
import type { OrbitViewport } from "@pe/web-kernel/scene/orbit";
import { sceneElementKey } from "#/scene/proposed";
import type { Psc1Metadata } from "#/scene/psc1";

export type Point = readonly [number, number, number];
export const pathLength = (path: readonly Point[]) =>
  path
    .slice(1)
    .reduce(
      (sum, p, i) => sum + Math.hypot(p[0] - path[i]![0], p[1] - path[i]![1], p[2] - path[i]![2]),
      0,
    );

export function pointAt(path: readonly Point[], station: number): Point {
  let left = station;
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1]!;
    const dx = path[i]![0] - a[0];
    const dy = path[i]![1] - a[1];
    const dz = path[i]![2] - a[2];
    const length = Math.hypot(dx, dy, dz);
    if (left <= length || i === path.length - 1) {
      const t = length ? Math.min(1, left / length) : 0;
      return [a[0] + dx * t, a[1] + dy * t, a[2] + dz * t];
    }
    left -= length;
  }
  return path[0]!;
}

export type PinContent = z.input<typeof spacePinInputSchema>;
export type PinSelection = PinContent["selection"];
export type SweptProfile = Extract<PinContent["measurement"], { derive: "clearance" }>["clearance"];
export type Omission = RevitDetailSpaceScene.Artifact.CoverageGap;
type SceneQuestion = Extract<OpRequestOf<"space.query">["question"], { kind: "scene" }>;

export type ViewState = {
  readonly hidden: ReadonlySet<string>;
  readonly isolated: ReadonlySet<string> | null;
};

type Names<T> = T extends readonly (infer U)[]
  ? Names<U>
  : T extends object
    ? { [K in keyof T & string]: K | Names<T[K]> }[keyof T & string]
    : never;
export type ViewLeak = Extract<
  Names<PinContent> | Names<SceneQuestion> | Names<SweepQuestion>,
  keyof ViewState
>;

export const sweepQuestion = (path: readonly Point[], profile: SweptProfile) => ({
  kind: "clearance" as const,
  clearance: { ...profile, polyline: path.map(([x, y, z]) => [x, y, z]) },
});
type SweepQuestion = ReturnType<typeof sweepQuestion>;

export const sweepAnswerSchema = z.looseObject({
  verdict: z.enum(["full-clear", "full-blocked", "sampled-gap", "unknown"]),
  minClearanceFt: z.number().nullish(),
  obstructions: z
    .array(
      z.looseObject({
        subject: z.looseObject({
          subjectUniqueId: z.string(),
          placement: z.looseObject({
            hostDocumentKey: z.string(),
            linkUniqueId: z.string().nullish(),
          }),
        }),
        handle: z.looseObject({ proposal: z.string().nullish() }).optional(),
        distanceFt: z.number(),
      }),
    )
    .default([]),
});
export type SweepAnswer = z.output<typeof sweepAnswerSchema>;
export type Measurement = z.output<typeof spacePinMeasurementSchema>;
export const sweptMeasurement = (answer: SweepAnswer, profile: SweptProfile): Measurement => ({
  by: "host",
  verdict: answer.verdict,
  valueFt: answer.minClearanceFt ?? null,
  method: "engine-sweep",
  clearance: profile,
  obstructions: answer.obstructions,
});

export const START_MARGIN_FT = 0.01;
export const freeAirStart = (
  face: { point: Point; normal: Point },
  { widthFt, heightFt, clearanceFt }: SweptProfile,
): Point => {
  const off = Math.hypot(widthFt, heightFt) / 2 + clearanceFt + START_MARGIN_FT;
  const [x, y, z] = face.point;
  const [nx, ny, nz] = face.normal;
  return [x + nx * off, y + ny * off, z + nz * off];
};

export const obstructionKey = ({ subject, handle }: SweepAnswer["obstructions"][number]) =>
  sceneElementKey(
    {
      uniqueId: subject.subjectUniqueId,
      linkInstanceUniqueId: subject.placement.linkUniqueId,
      proposal: handle?.proposal,
    },
    subject.placement.hostDocumentKey,
  );

const feet = (n: number) => `${n.toFixed(3)} ft`;
export const distanceWords = (ft: number | null) =>
  ft == null
    ? ""
    : ft < 0
      ? `; intrudes ${feet(-ft)}`
      : ft === 0
        ? "; touches the profile"
        : `; nearest surface ${feet(ft)}`;
const VERDICT_WORDS = {
  "full-clear": "clear, no surface within the profile and clearance anywhere along it",
  "full-blocked": "blocked",
  "sampled-gap": "no hit in what was read, but coverage is incomplete (not a verdict)",
  unknown: "undecided by the engine",
} as const;

export function measurementLabel(
  measurement: Measurement,
  path: readonly Point[],
): { tone: "caution" | "done"; text: string } {
  const along = `${feet(pathLength(path))} path`;
  if (measurement.by === "caller")
    return {
      tone: "caution",
      text: `${feet(measurement.valueFt)} sampled gap along the ${along} (${measurement.method}), not a clearance verdict`,
    };
  const { widthFt, heightFt, clearanceFt } = measurement.clearance;
  const nearest = distanceWords(measurement.valueFt);
  return {
    tone: measurement.verdict.startsWith("full-") ? "done" : "caution",
    text: `The ${along}, swept ${widthFt} × ${heightFt} ft with ${clearanceFt} ft clearance: ${VERDICT_WORDS[measurement.verdict]}${nearest}`,
  };
}

export const omissionsOf = (metadata: Psc1Metadata): Omission[] =>
  metadata.evidence.coverage.map((gap) => ({
    placement: {
      hostDocumentKey: gap.placement.hostDocumentKey,
      linkUniqueId: gap.placement.linkUniqueId ?? null,
    },
    ...(gap.subjectUniqueId ? { subjectUniqueId: gap.subjectUniqueId } : {}),
    reason: gap.reason,
    count: gap.count,
  }));

export function pinContent(frame: {
  selection: PinSelection;
  scene: string;
  subject: string;
  path: readonly Point[];
  stationFt: number;
  section: SceneSection;
  camera: OrbitViewport;
  profile: SweptProfile;
  omissions: readonly Omission[];
}): PinContent {
  const length = pathLength(frame.path);
  if (!(length > 0)) throw Error("Pick two different points for the crossing path");
  return {
    selection: frame.selection,
    scene: frame.scene,
    subject: frame.subject as PinContent["subject"],
    path: frame.path.map(([x, y, z]) => [x, y, z]),
    stationFt: Math.min(Math.max(0, frame.stationFt), length),
    section: frame.section,
    camera: frame.camera,
    measurement: { derive: "clearance", clearance: frame.profile },
    omissions: [...frame.omissions],
  };
}

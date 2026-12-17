/**
 * What a crossing pin saves and asks, and the view state that can never be part of either. A pin and
 * the engine's sweep question are built only from the host-bound selection, the scene digest, the
 * picked path and the swept profile; the viewer's local visibility (hidden, isolated) is a separate
 * type no builder takes. A compile-time check refuses any pin or question field that shares a name
 * with view state.
 */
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

/** The point `station` feet along the path. */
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
/** The swept profile the host derives a verdict with (pin `derive: "clearance"`). */
export type SweptProfile = Extract<PinContent["measurement"], { derive: "clearance" }>["clearance"];
export type Omission = RevitDetailSpaceScene.Artifact.CoverageGap;
type SceneQuestion = Extract<OpRequestOf<"space.query">["question"], { kind: "scene" }>;

/** What the person changes to see better. It never changes an answer or a pin. */
export type ViewState = {
  readonly hidden: ReadonlySet<string>;
  readonly isolated: ReadonlySet<string> | null;
};

/** Every property name reachable inside T (arrays and nested objects included). */
type Names<T> = T extends readonly (infer U)[]
  ? Names<U>
  : T extends object
    ? { [K in keyof T & string]: K | Names<T[K]> }[keyof T & string]
    : never;
/** Non-never when a question or pin could carry view state; `frame.test.ts` asserts it is never. */
export type ViewLeak = Extract<
  Names<PinContent> | Names<SceneQuestion> | Names<SweepQuestion>,
  keyof ViewState
>;

/**
 * The engine's clearance question for a crossing: the pin's own path swept with `profile`, the same
 * question the host asks when it derives the pin's verdict, and the one Pea asks for this path.
 */
export const sweepQuestion = (path: readonly Point[], profile: SweptProfile) => ({
  kind: "clearance" as const,
  clearance: { ...profile, polyline: path.map(([x, y, z]) => [x, y, z]) },
});
type SweepQuestion = ReturnType<typeof sweepQuestion>;

/** C# `SweepAnswer`, as far as the crossing shows it: verdict, nearest distance, what blocks. */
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
        /** The engine's handle; `proposal` names the proposed edit the obstruction comes from. */
        handle: z.looseObject({ proposal: z.string().nullish() }).optional(),
        distanceFt: z.number(),
      }),
    )
    .default([]),
});
export type SweepAnswer = z.output<typeof sweepAnswerSchema>;
/** What a pin keeps as its measurement; an unpinned sweep is shown in the same host shape. */
export type Measurement = z.output<typeof spacePinMeasurementSchema>;
export const sweptMeasurement = (answer: SweepAnswer, profile: SweptProfile): Measurement => ({
  by: "host",
  verdict: answer.verdict,
  valueFt: answer.minClearanceFt ?? null,
  method: "engine-sweep",
  clearance: profile,
  obstructions: answer.obstructions,
});

/**
 * Where a crossing's path starts: in free air off the subject's picked face, along its outward
 * normal, past half the profile's diagonal plus its clearance (and a hair), so the swept volume
 * never begins inside the subject (`w2-pin-self-blocked`). The engine still names the subject if
 * the path turns back through it.
 */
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

/** The scene's own element key for an obstruction the engine names, observed or proposed. */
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
/** The engine's signed distance: below zero the profile runs into the solid by that much (a buried
 * run intrudes by its burial depth); zero touches it; only above zero is there air between. */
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

/**
 * What was actually checked, said about the path: a sweep tests the path and its profile, never the
 * subject (a path need not touch the subject it was pinned from), so no label calls the subject clear.
 * A caller's stored sample (another client's) stays an estimate; only the engine's `full-*` answers
 * read as done.
 */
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

/** Omissions the scene itself records: missing sources stay visible and never read as clear. */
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

/** The one pin builder. It takes no view state, so visibility cannot reach the host. */
export function pinContent(frame: {
  selection: PinSelection;
  scene: string;
  subject: string;
  path: readonly Point[];
  stationFt: number;
  section: SceneSection;
  camera: OrbitViewport;
  /** The profile the person swept: the host derives the pin's verdict with it. */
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
    // The web never decides clearance (`r-ctr-verdict-asserted`): it names a profile, the host sweeps.
    measurement: { derive: "clearance", clearance: frame.profile },
    omissions: [...frame.omissions],
  };
}

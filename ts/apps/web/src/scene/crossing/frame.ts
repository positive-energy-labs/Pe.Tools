/**
 * What a crossing pin saves, and the view state that can never be part of it. A pin is built only from
 * the selection, the scene digest, the picked path and the sampled measurement; the viewer's local
 * visibility (hidden, isolated) is a separate type the builder does not take. A compile-time check
 * refuses any pin or scene-question field that shares a name with view state.
 */
import type { z } from "zod";
import type { SceneSection, spacePinInputSchema } from "@pe/host-contracts/agent";
import type { RevitDetailSpaceScene } from "@pe/host-contracts/generated";
import type { OpRequestOf } from "@pe/host-contracts/operation-types";
import type { OrbitViewport } from "@pe/web-kernel/scene/orbit";
import type { Psc1Metadata } from "#/scene/psc1";
import { pathLength, type CrossingSample, type Point } from "./measure";

export type PinContent = z.input<typeof spacePinInputSchema>;
export type PinSelection = PinContent["selection"];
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
export type ViewLeak = Extract<Names<PinContent> | Names<SceneQuestion>, keyof ViewState>;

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
  sample: CrossingSample;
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
    measurement: {
      valueFt: frame.sample.valueFt,
      method: frame.sample.method,
      // The web never asserts a full verdict (`r-ctr-verdict-asserted`).
      verdict: frame.sample.verdict,
    },
    omissions: [...frame.omissions],
  };
}

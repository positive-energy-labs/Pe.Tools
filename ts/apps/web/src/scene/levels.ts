import type { RevitDetailSpaceScene } from "@pe/host-contracts/generated";

const SOURCE_STATES = { loaded: true, unloaded: true, unavailable: true } satisfies Record<
  RevitDetailSpaceScene.Artifact.SceneSourceState,
  true
>;

export type SceneLevels = RevitDetailSpaceScene.Artifact.SceneLevels;

/** PSC1 is an external boundary; a corrupt datum must not put a plausible line in the picture. */
export function assertLevels(levels: SceneLevels) {
  const vector = (v: number[]) => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite);
  if (!levels || !Array.isArray(levels.sources) || !Array.isArray(levels.planes))
    throw Error("Scene levels are missing. Refresh the scene with the current Revit payload.");
  if (
    levels.sources.some(
      (s, i) =>
        s.source !== i ||
        typeof s.name !== "string" ||
        !Object.hasOwn(SOURCE_STATES, s.status) ||
        (s.countedLevels != null &&
          (!Number.isSafeInteger(s.countedLevels) || s.countedLevels < 0)),
    )
  )
    throw Error("Invalid level source metadata");
  for (const p of levels.planes) {
    if (
      !vector(p.point) ||
      !vector(p.normal) ||
      Math.abs(Math.hypot(...p.normal) - 1) > 1e-6 ||
      !Array.isArray(p.members) ||
      !p.members.length ||
      p.members.some(
        (m) =>
          !Number.isSafeInteger(m.source) ||
          !levels.sources[m.source] ||
          !Number.isSafeInteger(m.elementId) ||
          typeof m.name !== "string" ||
          !Number.isFinite(m.projectElevationFt) ||
          (m.scope != null &&
            (!Number.isSafeInteger(m.scope.elementId) || typeof m.scope.name !== "string")),
      )
    )
      throw Error("Invalid level plane metadata");
  }
}

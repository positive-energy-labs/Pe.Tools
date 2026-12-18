/**
 * Boundaries 1 and 3: the forkable engineering rules, plain TS data an engineer or agent edits and sees at once
 * (the edit-cycle benchmark rewrites AUTO_JOIN_GAP_IN here). Boundary 2 holds the same values in
 * lab/language-boundaries/dotnet/Lab.Engine/Rules.cs.
 */
export const AUTO_JOIN_GAP_IN = 3;
export const RULES = {
  autoJoinGapIn: AUTO_JOIN_GAP_IN,
  opposedCos: 0.9,
  candidateBoxIn: 36,
  fittingCDefault: 0.3,
  fittingC: { Transition: 0.15, Elbow: 0.25, Tee: 0.6 } as Record<string, number>,
  /** Unrated pass-through equipment (a filter chassis with no stated drop): an assumed range, in-wg. */
  componentDropBoundsInWg: [0.1, 0.5] as [number, number],
  /** FC-4 (Mortex MSVT18, 1.5 t) carries no fan flow in the capture: 400 cfm/t nominal +/- 100 cfm, assumed. */
  flowBoundsCfm: [500, 700] as [number, number],
};
export type Rules = typeof RULES;
export const withGap = (autoJoinGapIn: number, r: Rules = RULES): Rules => ({ ...r, autoJoinGapIn });

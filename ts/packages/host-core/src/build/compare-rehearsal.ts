import type { BuildReceipt } from "@pe/host-contracts/agent";
import type { PlacementBuild } from "@pe/host-contracts/generated";
import type { RehearsalRun } from "../rehearsal/outcome.ts";

/** PlacementBuildRules compares the native commit report. Revit can reuse trial element IDs,
 * so only counts cross this boundary. Restoration alone says nothing about placement. */
export function compareBuildToRehearsal(
  build: PlacementBuild.Res.Response,
  rehearsal: RehearsalRun,
): NonNullable<BuildReceipt["rehearsalComparison"]> {
  const differences: string[] = [];
  if (rehearsal.state !== "confirmed" || !rehearsal.restoration.confirmed)
    differences.push("Rehearsal restoration was not confirmed.");
  if (build.documentKey !== rehearsal.document)
    differences.push("The build and rehearsal concern different documents.");
  const built = build.state === "converted" || build.state === "kept";
  if (!built) differences.push(`Build was ${build.state} (${build.failureKind}).`);
  const comparable = differences.length === 0;
  const report = rehearsal.placementReport ?? "";
  const committed = /\bCOMMITTED\./i.test(report) && !/COMMIT REFUSED|NOT COMMITTED/i.test(report);
  const clear = committed && /VERDICT: clear\b/i.test(report) && !/BLOCKED|UNKNOWN/i.test(report);
  const joints = committed && !/elbow-connect|no physical connector chain/i.test(report);
  if (!clear) differences.push("Rehearsal did not prove clear placement.");
  if (!joints) differences.push("Rehearsal did not verify placement joints.");
  if (!build.clearanceVerified) differences.push("Build did not verify clearance.");
  if (!build.jointsVerified) differences.push("Build did not verify joints.");
  const created = rehearsal.createdElementIds.length;
  const placed = build.placedElementIds.length;
  if (created !== placed)
    differences.push(`Rehearsal created ${created} elements, build placed ${placed}.`);
  return {
    rehearsalRunId: rehearsal.run,
    matchesClearance: comparable && clear && build.clearanceVerified,
    matchesJoints: comparable && joints && build.jointsVerified,
    summary: differences.length
      ? differences.join(" ")
      : `Clearance, joints and placed count (${placed}) match the confirmed rehearsal.`,
    differences,
  };
}

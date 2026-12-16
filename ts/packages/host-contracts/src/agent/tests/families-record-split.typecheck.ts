import type { RevitMatrixLoadedFamilies } from "../../../generated/host-ops.generated.ts";

type Matrix = RevitMatrixLoadedFamilies.Res.Response;
type Request = RevitMatrixLoadedFamilies.Req.Request;
type MatrixFamily = Matrix["families"][number];
type SnapshotInput = NonNullable<Request["snapshots"]>[number];

export function familiesRecordSplitTypecheck(
  matrix: Matrix,
  snapshots: NonNullable<Request["snapshots"]>,
  matrixFamily: MatrixFamily,
  snapshotInput: SnapshotInput,
) {
  // Positive: Prepare/Extract authored snapshots feed Matrix request snapshots.
  const validRequest: Request = {
    snapshots: matrix.authoredSnapshots ?? snapshots,
  };
  void validRequest;

  // Negative (Matrix output -> authored input): feeding Matrix output back as snapshots must fail.
  // @ts-expect-error Matrix reading output (FamilySnapshotRecord) must not be assignable to authored snapshot input.
  const badRequest: Request = { snapshots: matrix.families };
  // @ts-expect-error Matrix output record must not be structurally assignable to AuthoredFamilySnapshot.
  const badSnapshot: SnapshotInput = matrixFamily;
  void [badRequest, badSnapshot];

  // Negative (authored input -> Matrix output): authored snapshots must not be assignable to Matrix families output.
  // @ts-expect-error Authored snapshots must not be assignable to Matrix output families.
  const badFamilies: Matrix["families"] = snapshots;
  // @ts-expect-error AuthoredFamilySnapshot must not be structurally assignable to FamilySnapshotRecord.
  const badFamily: MatrixFamily = snapshotInput;
  void [badFamilies, badFamily];
}

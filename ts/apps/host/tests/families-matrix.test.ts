import { scheduleGridSnapshotSchema } from "@pe/host-contracts/agent";
import type { RevitMatrixLoadedFamilies } from "@pe/host-contracts/generated";
import { ownerOf } from "@pe/host-core/selection";
import { expect, test } from "vite-plus/test";
import { matrixModel } from "../src/reads/families-matrix.ts";

const sharedGuid = "aafd5ea9-484e-47b6-8a01-90d60fd33044";
const key = `guid:${sharedGuid}`;
function family(
  familyId: number,
  scope: "instance" | "type",
): RevitMatrixLoadedFamilies.Res.FamilySnapshotRecord {
  const typeUniqueId = `symbol-${familyId}`;
  return {
    familyId,
    familyUniqueId: `family-${familyId}`,
    familyName: `Family ${familyId}`,
    isPartial: false,
    issues: [],
    placedInstanceCount: 1,
    typeNames: ["Standard"],
    types: [{ typeName: "Standard", typeId: familyId + 10, typeUniqueId, placedInstanceCount: 1 }],
    parameters: [
      {
        definition: {
          identity: { key, kind: "SharedGuid", sharedGuid, name: "Finish" },
          isInstance: scope === "instance",
        },
        kind: "SharedParameter",
        scope: "Family",
        storageType: "String",
        formulaState: "None",
        valuesPerType: { Standard: scope },
        cellsByTypeUniqueId: {
          [typeUniqueId]: {
            scope,
            parameterId: 90,
            rawValue: scope,
            isReadOnly: false,
            hasValue: true,
          },
        },
      },
    ],
  };
}

test.each(["type", "instance"] as const)(
  "shared GUID with %s first keeps only the type editable",
  (first) => {
    const { rows, params } = matrixModel([
      family(1, first),
      family(2, first === "type" ? "instance" : "type"),
    ]);
    expect(params).toHaveLength(1);
    expect(rows.map((row) => row.cells[key])).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ scope: "type", rawValue: "type", isReadOnly: false }),
        expect.objectContaining({ scope: "instance", rawValue: "instance", isReadOnly: true }),
      ]),
    );
  },
);

test("a related field preserves rendered text and explains why it cannot target equipment", () => {
  const blockerReason = "Space Comments belongs to the space.";
  const grid = scheduleGridSnapshotSchema.parse({
    scheduleId: 1,
    scheduleName: "Equipment",
    columns: [],
    rows: [
      {
        rowNumber: 1,
        values: ["Lobby"],
        bindings: [
          {
            columnNumber: 1,
            storageType: "None",
            targets: [],
            blocker: "RelatedElementField",
            blockerReason,
          },
        ],
      },
    ],
  });
  const row = grid.rows[0]!;
  expect(row.values[0]).toBe("Lobby");
  expect(ownerOf(row.bindings[0]!)).toEqual({
    kind: "refused",
    code: "read-only",
    message: blockerReason,
  });
});

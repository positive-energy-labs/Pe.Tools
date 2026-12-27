import { decisionSubject } from "@pe/host-contracts/agent";
import { loadsReportReading } from "@pe/loads-contract/imported-report";
import { expect, test } from "vite-plus/test";
import { reportChanges, type ReportRooms } from "./report-changes.ts";

const id = (n: number) => decisionSubject({ keyKind: "name", key: [String(n)] });
const cfm = (value: number) => ({ value, unit: "cfm" });
const rooms = (
  ...rows: [n: number, label: string, values: Record<string, { value: number; unit?: string }>][]
): ReportRooms => new Map(rows.map(([n, label, values]) => [id(n), { label, values }]));

const earlier = rooms(
  [1, "101 Den", { CFMSupplyActual: cfm(120), CFMSupplyHeating: cfm(90) }],
  [2, "102 Hall", { CFMSupplyActual: cfm(40) }],
  [3, "103 Attic", { CFMSupplyActual: cfm(15) }],
  [4, "104 Study", { EquipmentSensible: { value: 500, unit: "Btu/h" } }],
);
const current = rooms(
  [1, "101 Den", { CFMSupplyActual: cfm(135), CFMSupplyHeating: cfm(90) }],
  [2, "102 Hall", { CFMSupplyActual: cfm(40) }],
  [4, "104 Library", { PeopleNumber: { value: 2, unit: "people" } }],
  [5, "105 Loft", { CFMSupplyActual: cfm(60) }],
);

test("Two report revisions give each room's changed fields, added, removed and renamed rooms, and nothing for an unchanged room", () => {
  const same = { fields: [] };
  expect(reportChanges(loadsReportReading, earlier, current)).toEqual([
    {
      id: id(1),
      label: "101 Den",
      was: "101 Den",
      kind: "changed",
      fields: [{ field: "CFMSupplyActual", recorded: cfm(120), current: cfm(135) }],
    },
    { id: id(3), label: "103 Attic", was: "103 Attic", kind: "removed", ...same },
    {
      id: id(4),
      label: "104 Library",
      was: "104 Study",
      kind: "changed",
      fields: [
        {
          field: "PeopleNumber",
          recorded: { value: null, unit: "people" },
          current: { value: 2, unit: "people" },
        },
        {
          field: "EquipmentSensible",
          recorded: { value: 500, unit: "Btu/h" },
          current: { value: null, unit: "Btu/h" },
        },
      ],
    },
    { id: id(5), label: "105 Loft", was: "105 Loft", kind: "added", ...same },
  ]);
  expect(reportChanges(loadsReportReading, earlier, earlier)).toEqual([]);
});

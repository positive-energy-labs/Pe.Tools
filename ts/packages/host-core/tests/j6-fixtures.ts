import type { scheduleGridSnapshotSchema } from "@pe/host-contracts/agent";
import type { z } from "zod";

type ScheduleGridSnapshot = z.infer<typeof scheduleGridSnapshotSchema>;
type ScheduleCellBinding = ScheduleGridSnapshot["rows"][number]["bindings"][number];

const MCA = 9001;
const FILTER = 9002;
const TAG = 9003;
const NOTES = 9100;

const typeTarget = (elementId: number, uniqueId: string, parameterId: number, raw: string) => ({
  elementId,
  parameterId,
  parameterName: null,
  storageType: "String" as const,
  isReadOnly: false,
  hasValue: true,
  rawValue: raw,
  uniqueId,
  scope: "type",
  displayValue: raw,
});

const typeCell = (
  columnNumber: number,
  typeId: number,
  uniqueId: string,
  parameterId: number,
  parameterName: string,
  value: string,
): ScheduleCellBinding => ({
  columnNumber,
  targetElementIds: [typeId],
  parameterName,
  parameterId,
  storageType: "String",
  rawValue: value,
  displayValue: value,
  isTypeParameter: true,
  isEditable: true,
  blocker: "None",
  hasMixedValues: false,
  targets: [typeTarget(typeId, uniqueId, parameterId, value)],
});

const instanceCell = (
  columnNumber: number,
  elements: ReadonlyArray<number>,
  parameterId: number,
  parameterName: string,
  value: string,
  mixed = false,
): ScheduleCellBinding => ({
  columnNumber,
  targetElementIds: [...elements],
  parameterName,
  parameterId,
  storageType: "String",
  rawValue: mixed ? null : value,
  displayValue: mixed ? "<varies>" : value,
  isTypeParameter: false,
  isEditable: true,
  blocker: "None",
  hasMixedValues: mixed,
  targets: elements.map((id) => ({
    ...typeTarget(id, `e-${id}`, parameterId, value),
    scope: "instance",
  })),
});

const column = (columnNumber: number, fieldName: string) => ({
  columnNumber,
  headerText: fieldName,
  fieldName,
  isCalculated: false,
  isCombinedParameter: false,
});

export const groupedSchedule: ScheduleGridSnapshot = {
  scheduleId: 7001,
  scheduleUniqueId: "sched-grouped",
  scheduleName: "Mechanical Equipment Schedule (grouped)",
  documentTitle: "Fixture",
  columns: [column(1, "PE_E___MCA"), column(2, "PE_M_Fan_Filter"), column(3, "PE_G___TagInstance")],
  truncated: false,
  takenAt: "2026-12-17T09:00:00Z",
  rows: [
    {
      rowNumber: 1,
      kind: "Data",
      values: ["4.3 A", "MERV 13", "<varies>"],
      subjectIds: [101, 102, 103],
      bindings: [
        typeCell(1, 501, "type-svz24", MCA, "PE_E___MCA", "4.3 A"),
        typeCell(2, 501, "type-svz24", FILTER, "PE_M_Fan_Filter", "MERV 13"),
        instanceCell(3, [101, 102, 103], TAG, "PE_G___TagInstance", "", true),
      ],
    },
    {
      rowNumber: 2,
      kind: "Data",
      values: ["5.8 A", "MERV 13", "AHU-4"],
      subjectIds: [104],
      bindings: [
        typeCell(1, 502, "type-svz36", MCA, "PE_E___MCA", "5.8 A"),
        typeCell(2, 502, "type-svz36", FILTER, "PE_M_Fan_Filter", "MERV 13"),
        instanceCell(3, [104], TAG, "PE_G___TagInstance", "AHU-4"),
      ],
    },
    {
      rowNumber: 3,
      kind: "Data",
      values: ["", "", ""],
      subjectIds: [105],
      bindings: [
        {
          columnNumber: 1,
          targetElementIds: [],
          parameterName: "PE_M_HP_COP47",
          parameterId: null,
          storageType: "None",
          rawValue: null,
          displayValue: null,
          isTypeParameter: true,
          isEditable: false,
          blocker: "ParameterNotFound",
          hasMixedValues: false,
          targets: [],
        },
      ],
    },
  ],
};

const SVZ24 = [101, 102, 103, 108, 109, 110];
export const equipmentView: ScheduleGridSnapshot = {
  scheduleId: 7002,
  scheduleUniqueId: "sched-equipment",
  scheduleName: "Equipment by instance",
  documentTitle: "Fixture",
  columns: [column(1, "PE_E___MCA"), column(2, "PE_G___NotesInstance")],
  truncated: false,
  takenAt: "2026-12-17T09:00:00Z",
  rows: [
    ...SVZ24.map((id, i) => ({
      rowNumber: i + 1,
      kind: "Data",
      values: ["4.3 A", ""],
      subjectIds: [id],
      bindings: [
        typeCell(1, 501, "type-svz24", MCA, "PE_E___MCA", "4.3 A"),
        instanceCell(2, [id], NOTES, "PE_G___NotesInstance", ""),
      ],
    })),
    {
      rowNumber: SVZ24.length + 1,
      kind: "Data",
      values: ["5.8 A", ""],
      subjectIds: [104],
      bindings: [
        typeCell(1, 502, "type-svz36", MCA, "PE_E___MCA", "5.8 A"),
        instanceCell(2, [104], NOTES, "PE_G___NotesInstance", ""),
      ],
    },
  ],
};

export const SVZ24_INSTANCES = SVZ24;

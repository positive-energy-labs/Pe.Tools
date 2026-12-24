import { product as declare } from "@pe/host-contracts/agent/product";
import { Schema } from "effect";
import {
  importedLoadReportSchema,
  LOADS_REPORT,
  LOADS_SYSTEMS,
  loadsReportReading,
  loadsSystemsReading,
} from "./imported-report.ts";

export const product = declare({
  id: "loads",
  says: "Heating and cooling loads, read from an engineer's load report.",
  homes: {},
  cells: {},
  readings: {},
  commands: {},
  routes: {},
  preflights: [],
  publishTool: false,
  publishes: { [LOADS_REPORT]: loadsReportReading, [LOADS_SYSTEMS]: loadsSystemsReading },
  local: {
    [LOADS_REPORT]: {
      request: Schema.Struct({ path: Schema.String }),
      response: importedLoadReportSchema,
      displayName: "Read a load report",
      says: "Read an engineer's Elite RHVAC file (.r10, .rh10 or .rh9): each room's supply airflow, internal loads and system; each system's average and peak loads and which of them the report used, airflow, equipment capacity, and indoor and outdoor design conditions; and the building's totals, as the file states them and with units. The report is cited by the file's SHA-256. Rooms are told apart by identifier; numbers can repeat. A field the file lacks is listed under missing, never given as zero. The file holds no heating or cooling load per room, only per system. An equipment capacity of 0 means none was entered, so it is listed as missing. To make this the model's load report for the whole team, record it with decisions.record: key { product: loads, cell: report, subject: name:[\"project\"] }, label Load report, value the source this returns, and the path as a citation. Needs Windows; no Revit session.",
      costTier: "Bounded",
      requestTypeName: "LoadReportRequest",
      responseTypeName: "ImportedLoadReport",
      searchTerms: [
        "loads",
        "report",
        "rhvac",
        "r10",
        "rh9",
        "cfm",
        "airflow",
        "supply",
        "rooms",
        "systems",
      ],
    },
  },
});

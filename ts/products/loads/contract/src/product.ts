import { product as declare } from "@pe/host-contracts/agent/product";
import { Schema } from "effect";
import { importedLoadReportSchema, LOADS_REPORT, loadsReportReading } from "./imported-report.ts";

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
  publishes: { [LOADS_REPORT]: loadsReportReading },
  local: {
    [LOADS_REPORT]: {
      request: Schema.Struct({ path: Schema.String }),
      response: importedLoadReportSchema,
      displayName: "Read a load report",
      says: "Read an engineer's Elite RHVAC file (.r10, .rh10 or .rh9): each room's supply airflow and internal loads, as the file states them and with units. The report is cited by the file's SHA-256. Rooms are told apart by identifier; numbers can repeat. A field the file lacks is listed under missing, never given as zero. The file holds no heating or cooling load per room. Needs Windows; no Revit session.",
      costTier: "Bounded",
      requestTypeName: "LoadReportRequest",
      responseTypeName: "ImportedLoadReport",
      searchTerms: ["loads", "report", "rhvac", "r10", "rh9", "cfm", "airflow", "supply", "rooms"],
    },
  },
});

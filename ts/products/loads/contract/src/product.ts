import { cell, homeFile, product as declare } from "@pe/host-contracts/agent/product";
import { Schema } from "effect";
import { z } from "zod";
import { calculatedLoadsSchema, LOADS_CALCULATED } from "./calculated-loads.ts";
import {
  importedLoadReportSchema,
  LOADS_REPORT,
  LOADS_SYSTEMS,
  loadsReportReading,
  loadsSystemsReading,
} from "./imported-report.ts";

export const product = declare({
  id: "loads",
  says: "Heating and cooling loads, read from an engineer's load report or calculated with the firm's own Manual J tables.",
  homes: { settings: homeFile("loads", ["firm"], { manualJTables: ["manualJTables"] }) },
  cells: {
    manualJTables: cell({ kind: "text", shape: z.string().min(1).nullable() }, "route", {
      label: "Manual J tables path",
      default: null,
    }),
  },
  readings: {},
  commands: {},
  routes: {},
  preflights: [],
  publishTool: false,
  publishes: {
    [LOADS_REPORT]: loadsReportReading,
    [LOADS_SYSTEMS]: loadsSystemsReading,
    [LOADS_CALCULATED]: loadsSystemsReading,
  },
  local: {
    [LOADS_REPORT]: {
      request: Schema.Struct({ path: Schema.String }),
      response: importedLoadReportSchema,
      displayName: "Read a load report",
      title: "Read an Elite RHVAC load report",
      finds: [
        "load report",
        "rhvac report",
        "elite",
        "r10",
        "room cfm",
        "airflow from the load calc",
        "what does the load calc say",
        "report loads",
        "supply air",
      ],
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
    [LOADS_CALCULATED]: {
      request: Schema.Struct({ path: Schema.String }),
      response: calculatedLoadsSchema,
      displayName: "Calculate Manual J loads",
      title: "Calculate Manual J loads",
      finds: [
        "load calc",
        "load calculation",
        "manual j",
        "heating load",
        "cooling load",
        "btu",
        "tonnage",
        "heat loss",
        "heat gain",
        "calculate loads",
        "size the system",
      ],
      says: "Calculate each system's Manual J loads from a house file (JSON: conditions, systems, zones, rooms, surfaces, openings, infiltration and ventilation), under the same field names as loads.systems. These loads are not ACCA approved and are not the engineer's: show mark beside every number, and never present one as an imported load. Works only where the firm has set manualJTables in Settings/loads.json to the full path of its own tables file; otherwise it refuses. A field the calculation does not produce is listed under missing. To make this the model's house for the whole team, record it with decisions.record: key { product: loads, cell: house, subject: name:[\"project\"] }, label Manual J house, value the source this returns, and the path as a citation. No Revit session.",
      costTier: "Bounded",
      requestTypeName: "CalculatedLoadsRequest",
      responseTypeName: "CalculatedLoads",
      searchTerms: ["loads", "manual j", "calculate", "heating", "cooling", "acca", "systems"],
    },
  },
});

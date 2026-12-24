import { LOADS_REPORT } from "@pe/loads-contract/imported-report";
import { product } from "@pe/loads-contract/product";
import { implement } from "@pe/host-internal/product";
import { readRhvacFile, rhvacFileName } from "@pe/host-internal/rhvac-file";
import { Effect } from "effect";
import { importedLoadReport } from "./imported-report.ts";

export const host = implement(product, {
  readings: {},
  commands: {},
  local: {
    [LOADS_REPORT]: ({ path }, { cache }) =>
      readRhvacFile(path, cache).pipe(
        Effect.flatMap((file) => importedLoadReport(file, rhvacFileName(path))),
      ),
  },
});

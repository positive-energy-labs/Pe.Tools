import { LOADS_REPORT } from "@pe/loads-contract/imported-report";
import { product } from "@pe/loads-contract/product";
import { implement } from "@pe/host-internal/product";
import { readRhvacFile, rhvacFileName } from "@pe/host-internal/rhvac-file";
import { Effect } from "effect";
import { RhvacRunner, type HeavyReadCache } from "@pe/host-core";
import { importedLoadReport, publishedReport } from "./imported-report.ts";

const read = (path: string, cache?: HeavyReadCache["Service"]) =>
  readRhvacFile(path, cache).pipe(
    Effect.flatMap((file) => importedLoadReport(file, rhvacFileName(path))),
  );

export const host = implement(product, {
  readings: {},
  commands: {},
  local: {
    [LOADS_REPORT]: ({ path }, { cache }) => read(path, cache),
  },
  publishes: {
    [LOADS_REPORT]:
      ({ cache, rhvac }) =>
      (path) =>
        read(path, cache).pipe(
          Effect.map(publishedReport),
          rhvac
            ? Effect.provideService(RhvacRunner, rhvac)
            : Effect.provide(RhvacRunner.unavailable),
        ),
  },
});

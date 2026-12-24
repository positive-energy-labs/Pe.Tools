import { feedDep, type DocumentKey } from "@pe/host-contracts/agent";
import {
  chosenReport,
  LOADS_REPORT,
  LOADS_SYSTEMS,
  type ImportedLoadReport,
} from "@pe/loads-contract/imported-report";
import { product } from "@pe/loads-contract/product";
import { implement, type HostOffers } from "@pe/host-internal/product";
import { readRhvacCopy, readRhvacFile, rhvacFileName } from "@pe/host-internal/rhvac-file";
import { Effect, Option } from "effect";
import { HomeRead, Refused, RhvacRunner } from "@pe/host-core";
import type { PublishedReading, ReadingPublisher } from "@pe/host-core/readings";
import { recordFeedDep } from "@pe/host-core/reads";
import { importedLoadReport, publishedReport, publishedSystems } from "./imported-report.ts";

type Deps = Pick<HostOffers, "cache" | "rhvac" | "cited">;

const chosen =
  (publish: (report: ImportedLoadReport) => PublishedReading) =>
  ({ cache, rhvac, cited }: Deps): ReadingPublisher =>
    Effect.fn("Loads.chosenReport")(function* (subject) {
      const target = subject as DocumentKey;
      const homes = yield* HomeRead;
      const { problem, decisions } = yield* homes.decisions(target);
      const { source } = chosenReport(decisions);
      if (!source)
        return yield* new Refused({
          problem: "loads.no-report",
          status: 404,
          message: problem?.message ?? "no load report is chosen for this model",
        });
      const home = yield* homes.projectHome(target).pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isSome(home)) yield* recordFeedDep(feedDep.file(home.value.homeId, ".pe/blobs"));
      const { sha256, fileName } = source;
      const file = yield* readRhvacCopy(sha256, fileName, cited(target, sha256), cache).pipe(
        rhvac ? Effect.provideService(RhvacRunner, rhvac) : Effect.provide(RhvacRunner.unavailable),
      );
      return publish(yield* importedLoadReport(file, fileName));
    });

export const host = implement<typeof product, Deps>(product, {
  readings: {},
  commands: {},
  local: {
    [LOADS_REPORT]: ({ path }, { cache }) =>
      Effect.flatMap(readRhvacFile(path, cache), (file) =>
        importedLoadReport(file, rhvacFileName(path)),
      ),
  },
  publishes: {
    [LOADS_REPORT]: chosen(publishedReport),
    [LOADS_SYSTEMS]: chosen(publishedSystems),
  },
});

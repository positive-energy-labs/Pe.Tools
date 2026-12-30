import { feedDep, type DocumentKey } from "@pe/host-contracts/agent";
import {
  chosenReport,
  LOADS_REPORT,
  LOADS_SYSTEMS,
  type ImportedLoadReport,
} from "@pe/loads/contract/imported-report";
import {
  chosenHouse,
  isManualJEnabled,
  LOADS_CALCULATED,
  MANUAL_J_DISABLED,
} from "@pe/loads/contract/calculated-loads";
import { product } from "@pe/loads/product";
import {
  importedLoadReport,
  publishedReport,
  publishedSystems,
} from "@pe/loads/contract/read-report";
import { implement, type HostOffers } from "@pe/host-internal/product";
import { readRhvacCopy, readRhvacFile, rhvacFileName } from "@pe/host-internal/rhvac-file";
import { Effect, Option } from "effect";
import { HomeRead, Refused, RhvacRunner } from "@pe/host-core";
import type { PublishedReading, ReadingPublisher } from "@pe/host-core/readings";
import { recordFeedDep } from "@pe/host-core/reads";
import { calculatedLoads, manualJTables, publishedCalculation } from "./calculated-loads.ts";

type Deps = Pick<HostOffers, "cache" | "rhvac" | "cited" | "jsonFiles">;

const chosenFile = Effect.fn("Loads.chosenFile")(function* (
  { cited }: Deps,
  target: DocumentKey,
  chosen: typeof chosenReport,
  none: string,
) {
  const homes = yield* HomeRead;
  const { problem, decisions } = yield* homes.decisions(target);
  const { source } = chosen(decisions);
  if (!source)
    return yield* new Refused({
      next: { kind: "again" },
      problem: "loads.no-report",
      status: 404,
      message: problem?.message ?? none,
    });
  const home = yield* homes.projectHome(target).pipe(Effect.orElseSucceed(() => Option.none()));
  if (Option.isSome(home)) yield* recordFeedDep(feedDep.file(home.value.homeId, ".pe/blobs"));
  return { ...source, copy: cited(target, source.sha256) };
});

const readReport = (...from: Parameters<typeof importedLoadReport>) =>
  importedLoadReport(...from).pipe(
    Effect.mapError(
      ({ problem, message }) =>
        new Refused({ next: { kind: "again" }, problem, status: 422, message }),
    ),
  );
const imported =
  (publish: (report: ImportedLoadReport) => PublishedReading) =>
  (deps: Deps): ReadingPublisher =>
    Effect.fn("Loads.chosenReport")(function* (subject) {
      const { sha256, fileName, copy } = yield* chosenFile(
        deps,
        subject as DocumentKey,
        chosenReport,
        "no load report is chosen for this model",
      );
      const { rhvac, cache } = deps;
      const file = yield* readRhvacCopy(sha256, fileName, copy, cache).pipe(
        rhvac ? Effect.provideService(RhvacRunner, rhvac) : Effect.provide(RhvacRunner.unavailable),
      );
      return publish(yield* readReport(file, fileName));
    });

const manualJRefused = () =>
  new Refused({
    next: { kind: "person" },
    problem: "loads.no-tables",
    status: 403,
    message: MANUAL_J_DISABLED,
  });

const calculated = (deps: Deps): ReadingPublisher =>
  Effect.fn("Loads.calculated")(function* (subject) {
    if (!isManualJEnabled()) return yield* manualJRefused();
    const target = subject as DocumentKey;
    const tiers = yield* (yield* HomeRead).tiers("loads", target);
    const tables = yield* manualJTables(
      deps.jsonFiles.at,
      tiers.find(({ home }) => home.tier === "firm") ?? {},
    );
    const { fileName, copy } = yield* chosenFile(
      deps,
      target,
      chosenHouse,
      "no Manual J house is chosen for this model",
    );
    return publishedCalculation(
      yield* calculatedLoads(deps.jsonFiles.at, tables, yield* copy, fileName),
    );
  });

export const host = implement<typeof product, Deps>(product, {
  readings: {},
  commands: {},
  local: {
    [LOADS_REPORT]: ({ path }, { cache }) =>
      Effect.flatMap(readRhvacFile(path, cache), (file) => readReport(file, rhvacFileName(path))),
    [LOADS_CALCULATED]: ({ path }, { jsonFiles }) =>
      Effect.suspend(() => {
        if (!isManualJEnabled()) return Effect.fail(manualJRefused());
        const { json, error } = jsonFiles.firmSettings("loads");
        return Effect.flatMap(
          manualJTables(jsonFiles.at, { value: json, problem: error }),
          (tables) => calculatedLoads(jsonFiles.at, tables, path, rhvacFileName(path)),
        );
      }),
  },
  publishes: {
    [LOADS_REPORT]: imported(publishedReport),
    [LOADS_SYSTEMS]: imported(publishedSystems),
    [LOADS_CALCULATED]: calculated,
  },
});

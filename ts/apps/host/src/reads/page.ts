import type { DesktopReadRuntime } from "./desktop-reads.ts";
import { executionTargetScope } from "@pe/host-core";
import { defineRead, recordFeedDeps } from "@pe/host-core/reads";
import { Effect } from "effect";
import * as contracts from "@pe/host-contracts/agent/reads/page";
import { feedDep, pagesOf } from "@pe/host-contracts/agent";
import { productPathNames } from "@pe/host-contracts/contracts";
import { contentHomes } from "../content-roots.ts";
import { homeIdOf } from "../home-file-kind.ts";
import { readPromise } from "./read-promise.ts";

export const pageReads = (runtime: DesktopReadRuntime) => [
  defineRead(
    contracts.roster,
    Effect.fn("Pages.roster")(function* ({ target }) {
      const { pageSources } = runtime;
      const scope = executionTargetScope(target);
      const { pointer, rows, status } = yield* readPromise(async () => {
        if (!pageSources) throw Error("Page sources are unavailable.");
        const pointer = target.kind === "document" ? await pageSources.scopedPointer(scope) : null;
        return { pointer, ...(await pageSources.scopedPages(scope, pointer, true)) };
      });
      const homes = contentHomes(pointer);
      yield* recordFeedDeps([
        feedDep.home("pods"),
        ...(scope.documentKey ? [feedDep.inventory] : []),
        ...homes.map(({ tier, root }) =>
          feedDep.file(homeIdOf(tier, root), productPathNames.pagesDirectoryName),
        ),
      ]);
      const source =
        pointer === undefined || !homes.some((home) => home.tier === "user")
          ? { state: "unknown" as const, reason: "The Page location is unavailable." }
          : status;
      return { pages: pagesOf({ capabilities: rows }), source };
    }),
  ),
];

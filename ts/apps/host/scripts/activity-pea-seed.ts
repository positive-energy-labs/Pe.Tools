// Activity band seed (driven by tests/e2e/activity-band.ts): one Pea document read bound to its run,
// written by the Host's own receipt writer into this state's pe.db, with no PostHog client.
// The document is the sync fixtures' first model; run it against the drive's isolated product home.
//   PE_LANE=dev PE_TOOLS_PRODUCT_HOME=<home> node --import jiti/register apps/host/scripts/activity-pea-seed.ts
// Prints one JSON line: { thread, turn }.
import { ActionJournal, AuthorityDb } from "@pe/host-core";
import { Context, Effect, Layer } from "effect";
import { desktopHostLayer } from "../src/compose.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { createReceiptExport } from "../src/receipt-export.ts";
import { settle } from "../tests/settle.ts";
import { basis, local1 } from "../tests/sync-spool-fixtures.ts";

const run = { thread: "activity-drive-thread", turn: "activity-drive-turn" };
const target = { key: local1, fence: { ...basis(1).fence, openId: "open-today" } };

await settle(
  Effect.scoped(
    Effect.gen(function* () {
      const ctx = yield* Layer.build(
        desktopHostLayer(resolveDesktopHostConfig(), { readRuntime: {} }),
      );
      const receipts = createReceiptExport(
        Context.get(ctx, AuthorityDb),
        Context.get(ctx, ActionJournal),
        { host: null, web: null },
        0,
        undefined,
        settle,
      );
      yield* Effect.addFinalizer(() => Effect.promise(receipts.close));
      yield* receipts.recordTurnDocumentRead(
        { kind: "pea", context: "drive", thread: run.thread, run },
        target,
      );
    }),
  ),
);
process.stdout.write(`${JSON.stringify(run)}\n`);

import { sharedPeDb, peDbSchema } from "@pe/host-internal/sqlite";
import { basename, dirname, join } from "node:path";
import { stateFixture } from "../../../tests/isolated-home/storage.ts";
import { ledgerKind } from "../src/installed-pods.ts";

export const ledgerFixture = (path: string) =>
  ledgerKind.in(stateFixture(dirname(path)), basename(path));
/** Seed one stored Work row in the `pe.db` of `directory`, as a past host left it (test setup). */
export const seedWorkFixture = (
  directory: string,
  work: { route: string; address: string; doc: unknown },
) =>
  sharedPeDb(join(directory, "pe.db")).write("test.seed-work", (tx) =>
    tx
      .insert(peDbSchema.subject)
      .values({
        kind: work.route,
        scopeKey: work.address,
        revision: 1,
        schemaVersion: 1,
        sink: "work",
        docJson: JSON.stringify(work.doc),
        updatedMs: Date.now(),
      })
      .run(),
  );

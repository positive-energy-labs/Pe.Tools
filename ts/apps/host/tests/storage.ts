import { basename, dirname } from "node:path";
import { stateFixture } from "../../../tests/isolated-home/storage.ts";
import { journalKind } from "../src/action-journal.ts";
import { updateAdmissionKind } from "../src/update-reader.ts";
import { ledgerKind } from "../src/installed-pods.ts";

export const journalFixture = (path: string) =>
  journalKind.in(stateFixture(dirname(path)), basename(path));
export const updateFixture = (path: string) =>
  updateAdmissionKind.in(stateFixture(dirname(path)), basename(path));
export const ledgerFixture = (path: string) =>
  ledgerKind.in(stateFixture(dirname(path)), basename(path));

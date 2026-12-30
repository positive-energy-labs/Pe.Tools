import { documentKeySchema, type Machine, type MachineSession } from "@pe/host-contracts/agent";
import { expect, test } from "vite-plus/test";
import { readHoldings } from "../src/holdings-reading.ts";

const docKey = documentKeySchema.parse("doc:central-local-1");
const missingKey = documentKeySchema.parse("doc:central-local-2");
const observedAtUtc = "2026-12-30T12:00:00.000Z";
const okLeg = { observedAtUtc, attemptedAtUtc: observedAtUtc, error: null };
const unreadLeg = { observedAtUtc: null, attemptedAtUtc: null, error: null };

const session = (launchId: string, pid: number, key?: typeof docKey | null): MachineSession =>
  ({
    row: {
      launchId,
      process: { pid, startTimeUtcTicks: 639000000000000000 + pid },
      execution: { allowed: true, detail: null },
    },
    attachment: null,
    documents:
      key === null
        ? null
        : key
          ? [{ key: { id: key, title: "Model A" }, fence: { openSequence: 1 } }]
          : [],
    documentsLeg: key === null ? unreadLeg : okLeg,
    holdings: key
      ? [
          {
            documentKeyId: key,
            borrowedElementIds: [101],
            checkedOutWorksetIds: [],
            hasSavedNotSyncedChanges: true,
            hasUnsavedChanges: false,
            isWorkshared: true,
          },
        ]
      : [],
    holdingsLeg: okLeg,
  }) as unknown as MachineSession;

const machine = (
  sessions: MachineSession[],
  attachments: typeof okLeg | typeof unreadLeg = okLeg,
): Machine =>
  ({
    observedAtUtc,
    host: null,
    revit: { years: [2026], sessions, unclassifiedAttachments: [] },
    legs: { sessions: okLeg, attachments },
  }) as unknown as Machine;

const req = (key = docKey) => ({
  kind: "sdk" as const,
  read: "holdings" as const,
  key,
  section: "elements" as const,
  limit: 8,
});

test("readHoldings answers from a read session holding the key when another Revit is unread", () => {
  const m = machine([session("revit-read", 1001, docKey), session("revit-unread", 1002, null)]);
  expect(readHoldings(m, req())).toMatchObject({
    state: "ok",
    session: { id: "revit-read" },
    key: docKey,
    rows: [101],
  });
});

test("readHoldings still refuses holdings.documents-unavailable when the key is not found and a Revit is unread", () => {
  const m = machine([session("revit-read", 1001, docKey), session("revit-unread", 1002, null)]);
  expect(readHoldings(m, req(missingKey))).toMatchObject({
    state: "refused",
    code: "holdings.documents-unavailable",
  });
});

test("readHoldings keeps ambiguous and attachments checks", () => {
  const two = machine([session("revit-a", 1001, docKey), session("revit-b", 1002, docKey)]);
  expect(readHoldings(two, req())).toMatchObject({ state: "refused", code: "ambiguous" });
  const unreadAtt = machine([session("revit-read", 1001, docKey)], unreadLeg);
  expect(readHoldings(unreadAtt, req())).toMatchObject({
    state: "refused",
    code: "holdings.documents-unavailable",
  });
});

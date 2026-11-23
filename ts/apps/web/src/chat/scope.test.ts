import { fixtureDocumentKey } from "../../../../packages/agent-contracts/tests/document-fixture.ts";
import { machineFixture } from "../../../../packages/agent-contracts/tests/machine-fixture.ts";
import { expect, test } from "vite-plus/test";
import { documentRequestSchema, machineInventory } from "@pe/agent-contracts";

import { soleUserDocument } from "#/workbench/sole-user-document";
import { createShellKernel } from "#/shell/kernel";
import { parseTarget } from "#/route/target-codec";

const { frame } = createShellKernel({
  savePlaces: async () => ({ kind: "refused", reason: "closed" }),
});
const pinsDocument = (pin?: string | null) => parseTarget(pin) !== null;
const pinnedDocument = (inventory: ReturnType<typeof machineInventory>, pin?: string) => {
  const key = parseTarget(pin);
  const result = frame.target(frame.view(), { needs: "document", inventory, key, sole: null });
  return key && result.kind === "resolved" ? { kind: "document", key } : null;
};

const doc = (openId: string) => ({
  openId,
  title: `${openId}.rvt`,
  address: `C:/Jobs/${openId}.rvt`,
  isFamilyDocument: false,
  isActive: true,
});

test("one connected Revit with one user document defaults the draft to it", () => {
  const machine = machineFixture([{ session: "pe.app-26", documents: [doc("one")] }]);
  // The default is a wire-shaped request: the same schema the composer sends to PUT /pe/scope.
  expect(documentRequestSchema.parse(soleUserDocument(machine))).toEqual({
    kind: "document",
    key: fixtureDocumentKey({ session: "pe.app-26", openId: "one" }),
  });
});

test("two documents, two Revits, Pea's own document or no reading leave the draft unbound", () => {
  const twoDocs = machineFixture([{ session: "a", documents: [doc("one"), doc("two")] }]);
  const twoRevits = machineFixture([
    { session: "a", documents: [doc("one")] },
    { session: "b", documents: [doc("two")] },
  ]);
  const base = machineFixture([{ session: "a", documents: [doc("one")] }]);
  const peas = {
    ...base,
    revit: {
      ...base.revit,
      sessions: base.revit.sessions!.map((session) => ({
        ...session,
        attachment: {
          ...session.attachment!,
          documents: session.attachment!.documents!.map((document) => ({
            ...document,
            access: { kind: "pea" as const, acquisition: "acq-1" },
          })),
        },
      })),
    },
  };
  for (const machine of [twoDocs, twoRevits, peas, null])
    expect(soleUserDocument(machine)).toBeNull();
});

// Row 12 (owner ruling 2026-11-13): a thread binds to the document the URL's `?target` names.
test("a document key names one open document among several and refuses a duplicate", () => {
  const key = fixtureDocumentKey("project:file:c:/jobs/a.rvt");
  const row = { ...doc("A"), key };
  const machine = machineFixture([{ session: "a", documents: [row, doc("B")] }]);
  const inventory = machineInventory(machine);
  expect(soleUserDocument(machine)).toBeNull();
  expect(pinnedDocument(inventory, key)).toEqual({
    kind: "document",
    key,
  });
  // No pin, a pin no open document holds, and a document two Revits hold all bind nothing.
  expect(pinnedDocument(inventory, undefined)).toBeNull();
  expect(pinnedDocument(inventory, "C:/Jobs/Closed.rvt")).toBeNull();
  const twice = machineFixture([
    { session: "a", documents: [row] },
    { session: "b", documents: [row] },
  ]);
  expect(pinnedDocument(machineInventory(twice), key)).toBeNull();
});

test("an opaque pin only binds when its bytes match the roster", () => {
  const inventory = machineInventory(
    machineFixture([{ session: "a", documents: [doc("A"), doc("B")] }]),
  );
  const open = (openId: string) => fixtureDocumentKey({ session: "a", openId });
  expect(pinnedDocument(inventory, open("B"))).toEqual({
    kind: "document",
    key: fixtureDocumentKey({ session: "a", openId: "B" }),
  });
  expect(pinnedDocument(inventory, open("closed"))).toBeNull();
  expect([open("B"), "C:/Jobs/A.rvt"].map((target) => pinsDocument(target))).toEqual([true, true]);
  // Undiscovered strings remain opaque pins and do not name open documents.
  expect(["pe.app-26", "{broken", undefined, null].map((target) => pinsDocument(target))).toEqual([
    true,
    true,
    false,
    false,
  ]);
});

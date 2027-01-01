import { test } from "vite-plus/test";
import {
  holdExpectsEdits,
  verifyHoldSnapshot,
  type HoldSnapshot,
} from "../../src/hold-snapshot.ts";
import { prove } from "../../src/outcome.ts";

const before: HoldSnapshot = {
  model: {
    title: "sample-26",
    modified: false,
    elements: 100,
    equipment: [{ name: "AHU-1", count: 1 }],
  },
  pipes: [{ system: "Hydronic Supply", inches: 2, count: 4, feet: 40 }],
};

const edited: HoldSnapshot = {
  model: {
    title: "sample-26",
    modified: true,
    elements: 104,
    equipment: [{ name: "AHU-1", count: 2 }],
  },
  pipes: [{ system: "Hydronic Supply", inches: 2, count: 6, feet: 55 }],
};

test(
  "edited model",
  prove(
    async () => ({ before, after: edited }),
    async (snapshot) => {
      verifyHoldSnapshot(snapshot.before, snapshot.after, { expectEdits: holdExpectsEdits() });
    },
  ),
);

test(
  "edited model with wrong document",
  prove(
    async () => ({
      before,
      after: { ...edited, model: { ...edited.model, title: "other-26" } },
    }),
    async (snapshot) => {
      verifyHoldSnapshot(snapshot.before, snapshot.after, { expectEdits: holdExpectsEdits() });
    },
  ),
);

test(
  "edited model with cleanup failure",
  prove(
    async (scope) => {
      scope.cleanup("dispose copy", () => {
        throw Error("copy stayed locked");
      });
      return { before, after: edited };
    },
    async (snapshot) => {
      verifyHoldSnapshot(snapshot.before, snapshot.after, { expectEdits: holdExpectsEdits() });
    },
  ),
);

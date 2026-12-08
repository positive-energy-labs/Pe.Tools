// @vitest-environment jsdom
/**
 * Read waits for the scope pick to land (live 2026-12-08, D-FF-READY): a Read pressed 108 ms after
 * picking a family sent the pre-pick Work revision and was refused stale.
 */
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { familiesRouteState, familiesViewData, freezeData } from "@pe/agent-contracts";
import { FINDINGS_DOORS } from "@pe/agent-contracts/slots";
import type { OwnedCell, PlannedVerb, RunVerb } from "@pe/web-kernel/route";
import type { FamiliesDrawContext } from "./route";

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
const { FamiliesMatrix } = await import("./matrix");
afterEach(cleanup);

test("Read families is held until the picked scope is saved", async () => {
  const user = userEvent.setup();
  let land!: () => void;
  const stage = vi.fn(() => new Promise<null>((resolve) => (land = () => resolve(null))));
  const run = vi.fn(async () => ({}));
  const pose = vi.fn();
  // Typed through the real schemas and handle shapes: no cast stands in for the draw context.
  const runVerb: RunVerb = {
    label: "Read families",
    effect: "Read",
    pending: false,
    refusal: null,
    failure: null,
    run,
  };
  const plannedVerb: PlannedVerb = {
    label: "Apply families",
    effect: "ModelWrite",
    pending: false,
    refusal: null,
    failure: null,
    plan: async () => null,
    apply: async () => null,
    cancel: () => null,
    read: () => null,
  };
  const verbs = {
    read: runVerb,
    stop: runVerb,
    apply: plannedVerb,
    [FINDINGS_DOORS.say]: runVerb,
    [FINDINGS_DOORS.rule]: runVerb,
    [FINDINGS_DOORS.retract]: runVerb,
  };
  const data = freezeData(
    familiesViewData.parse({
      familiesWork: familiesRouteState.schema.parse({}),
      observation: null,
      catalog: {
        families: [
          {
            familyId: 7,
            familyUniqueId: "u-hru",
            familyName: "HeatRecoveryUnit",
            categoryName: "Mechanical Equipment",
            placedInstanceCount: 1,
            typeCount: 1,
            types: [{ typeId: 8, typeName: "HRU" }],
          },
        ],
        summary: {
          totalFamilies: 1,
          placedFamilies: 1,
          unplacedFamilies: 0,
          totalTypes: 1,
          totalPlacedInstances: 1,
          truncated: false,
        },
        issues: [],
        page: { totalCount: 1, returnedCount: 1, isTruncated: false },
      },
      categories: [],
      outcomes: [],
      rows: [],
      facts: {},
      params: [],
      pivotRows: [],
      pivotFamilies: [],
      activeReadId: null,
      editRefusal: null,
    }),
  );
  const scope: OwnedCell = {
    facts: {},
    freshness: "current",
    accept: async () => null,
    deny: async () => null,
    owner: { route: "families", label: "Work" },
    value: {},
    refusal: null,
    transitions: () => [],
    stage,
    clear: async () => null,
    delete: async () => null,
  };
  const value: FamiliesDrawContext["value"] = { state: "ready", value: data, publication: null };
  const ctx: FamiliesDrawContext = {
    target: null,
    read: () => ({ state: "not-yet-run" }),
    value,
    absent: () => null,
    page: {
      read: () => ({ readId: "", focus: "", selected: [] }),
      pose,
      query: vi.fn(),
      select: vi.fn(),
    },
    selection: { read: () => [], set: vi.fn() },
    cells: {
      doc: null,
      basis: null,
      state: { state: "not-yet-run" },
      owner: () => scope.owner,
      at: () => scope,
      label: (_input, label) => label,
      edit: async () => null,
      patch: async () => null,
    },
    refresh: vi.fn(),
    verb: (id) => verbs[id],
  };
  render(<FamiliesMatrix ctx={ctx} />);
  await user.click(screen.getByRole("option", { name: /HeatRecoveryUnit/ }));
  expect(stage).toHaveBeenCalledOnce();

  await user.click(screen.getByRole("button", { name: /^Read families/ }));
  expect(run).not.toHaveBeenCalled();

  await act(async () => land());
  await user.click(screen.getByRole("button", { name: /^Read families/ }));
  expect(run).toHaveBeenCalledOnce();
});

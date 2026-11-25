import { mkdtempSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vite-plus/test";
import { stateTree } from "@pe/host-contracts/service-identity";
import { notices, rested } from "@pe/host-contracts/kinds";
import { openShellState, placesKind } from "../src/places.ts";

const roots: string[] = [];
const machine = () => {
  const root = mkdtempSync(join(tmpdir(), "places-"));
  roots.push(root);
  return stateTree(root);
};
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const places = [
  {
    id: "00000000-0000-4000-8000-000000000001",
    route: "pumps",
    link: "/pumps",
    at: "2026-11-13T00:00:00Z",
  },
];

test("an existing tab-only file opens and the new state survives restart", () => {
  const root = machine();
  const shell = openShellState(root);
  expect(
    shell.act({
      kind: "replace-tabs",
      reads: { Places: shell.read().Places.basis },
      places,
    }).kind,
  ).toBe("committed");
  const file = placesKind.in(root).path;
  writeFileSync(file, JSON.stringify({ places }));
  const restarted = openShellState(root);
  expect(restarted.read().Places.outcome).toEqual({
    kind: "success",
    value: { places, fields: {} },
  });
  expect(restarted.read().Runs.outcome).toMatchObject({ value: { delivered: {} } });
  const current = restarted.read().Places.basis;
  expect(current.incarnation).toBeGreaterThan(shell.read().Places.basis.incarnation);
  expect(restarted.act({ kind: "replace-tabs", reads: { Places: current }, places: [] }).kind).toBe(
    "committed",
  );
  expect(openShellState(root).read().Places.outcome).toEqual({
    kind: "success",
    value: { places: [], fields: {} },
  });
});

test("the Register persists delivery and opening separately across host restarts", () => {
  const root = machine();
  const shell = openShellState(root);
  shell.project([], {
    directory: [],
    delivery: { tray: false, looking: [] },
    rows: [
      {
        key: "notice",
        revision: 1,
        group: "waits",
        verb: "held",
        what: "Work",
        where: "",
        says: null,
        at: null,
        url: null,
        act: null,
        author: null,
        basis: null,
        target: null,
        threadId: null,
        delivery: "ask",
      },
    ],
  });
  const mark = (mark: "delivered" | "seen") =>
    shell.act({
      kind: "see",
      mark,
      reads: { Runs: shell.read().Runs.basis },
      items: [{ id: "notice", revision: 1 }],
    }).kind;
  expect(mark("delivered")).toBe("committed");
  expect(openShellState(root).read().Runs.outcome).toEqual({
    kind: "success",
    value: { rows: [], delivered: { notice: 1 }, seen: {}, delivery: { tray: false, looking: [] } },
  });
  expect(mark("seen")).toBe("committed");
  expect(openShellState(root).read().Runs.outcome).toMatchObject({
    value: { delivered: { notice: 1 }, seen: { notice: 1 } },
  });
});

test("a retained acknowledgement survives migration from the notice disposition store", () => {
  const root = machine();
  openShellState(root);
  writeFileSync(
    placesKind.in(root).path,
    JSON.stringify({
      places,
      disposition: {
        confirmed: { kind: "ack", revision: 4 },
        postponed: { kind: "snooze", revision: 5, until: 100 },
      },
    }),
  );
  const shell = openShellState(root);
  expect(shell.read().Runs.outcome).toMatchObject({ value: { seen: { confirmed: 4 } } });
  expect(shell.read().Places.outcome).toMatchObject({ value: { places } });
  expect(shell.read().Runs.outcome).not.toMatchObject({ value: { seen: { postponed: 5 } } });
});

test("undecodable Places bytes are kept once", () => {
  const root = machine();
  const shell = openShellState(root);
  shell.act({ kind: "replace-tabs", reads: { Places: shell.read().Places.basis }, places });
  const file = placesKind.in(root).path;
  const bytes = Buffer.from('{"places":"broken"}');
  writeFileSync(file, bytes);
  expect(openShellState(root).read().Places.outcome).toEqual({
    kind: "success",
    value: { places: [], fields: {} },
  });
  expect(existsSync(file)).toBe(false);
  expect(notices(root)).toHaveLength(1);
  expect(rested(root, notices(root)[0]!.sha256!)).toEqual({ kind: "ok", bytes });
});

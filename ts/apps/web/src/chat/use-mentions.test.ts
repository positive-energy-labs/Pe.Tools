// @vitest-environment jsdom
import { capabilityCatalogSchema, documentRows } from "@pe/agent-contracts";
import { expect, test } from "vite-plus/test";
import { machineFixture } from "../../../../packages/agent-contracts/tests/machine-fixture.ts";

import { CHAT_SEEDS } from "#/design-system/chat-examples";
import { act, renderHook } from "@testing-library/react";
import { liveCatalog, mentionRows, useMentions } from "./use-mentions";

// What the composer's menu reads: the seed catalog with open documents from the seed inventory.
const seedCatalog = capabilityCatalogSchema.parse(CHAT_SEEDS.send.readings.capabilities);
const catalog = liveCatalog(seedCatalog, seedCatalog.machine);

test("open documents come from the live inventory, not the catalog's own rows", () => {
  const stale = {
    ...catalog,
    capabilities: [...documentRows(catalog), ...catalog.capabilities],
  };
  const inventory = seedCatalog.machine;
  const at = "2026-10-12T18:00:00.000Z";
  const live = liveCatalog(stale, { ...inventory, observedAtUtc: at });
  expect(mentionRows(live, "ope")[0]).toMatchObject({ key: documentRows(catalog)[0]?.key });
  expect(live.at).toBe(at);
  // The document closed: its row goes, though the catalog read at mount still carries it.
  const closed = liveCatalog(stale, { ...inventory, revit: { ...inventory.revit, sessions: [] } });
  expect(mentionRows(closed, "ope").map((row) => row.kind)).not.toContain("document");
  expect(
    mentionRows(
      liveCatalog(stale, { ...inventory, revit: { ...inventory.revit, sessions: null } }),
      "ope",
    ).map((row) => row.kind),
  ).not.toContain("document");
});

test("live mentions use the same bounded discovery projection as Pea", () => {
  const machine = machineFixture([{ session: "s1", documents: null }]);
  Object.assign(machine.revit.sessions![0]!, {
    holdings: [
      {
        openId: "o1",
        title: "Fixture",
        holdings: {
          elements: Array.from({ length: 53139 }, (_, id) => ({
            id,
            category: "fixture",
            name: "HELD_SENTINEL",
            changedSinceSync: null,
            requesters: [],
          })),
          empty: false,
          savedNotSynced: null,
          unsaved: false,
          worksets: [],
          workshared: true,
        },
      },
    ],
  });
  const projected = liveCatalog(seedCatalog, machine);
  expect(JSON.stringify(projected).includes("HELD_SENTINEL")).toBe(false);
  expect(JSON.stringify(projected.machine).length).toBeLessThan(65536);
  expect(projected.machine.revit.sessions![0]!.holdings![0]!.holdings.elementCount).toBe(53139);
});

// Review 2026-12-01: with an out-of-date census the menu stays open on zero matches, so its
// footer can say it is checking which models are open; with a current census it closes.
test("a stale census keeps the menu open on zero matches; stale rows never say open", () => {
  const draft = { text: "@zzzz-nothing", mentions: [], attachments: [] } as never;
  const menu = (explaining: boolean) => {
    const hook = renderHook(() => useMentions(draft, () => {}, catalog, null, false, explaining));
    act(() => hook.result.current.onCaret(13));
    return hook.result.current;
  };
  const stale = menu(true);
  expect(stale.rows).toEqual([]);
  expect(stale.open).toBe(true);
  expect(menu(false).open).toBe(false);
  // Stale: no document row claims to be open.
  expect(
    mentionRows(liveCatalog(seedCatalog, seedCatalog.machine, false), "ope").map((row) => row.kind),
  ).not.toContain("document");
});

// Review probe: with the census failing from the start there is no Machine reading at all; a tool
// the catalog already delivered must still be found.
test("a census that never answered hides no tool", () => {
  const delivered = seedCatalog.capabilities.filter(
    (row) => row.kind !== "document" && row.kind !== "recent",
  );
  const first = delivered[0]!;
  const found = mentionRows(liveCatalog(seedCatalog, undefined, false), first.title.slice(0, 4));
  expect(found.map((row) => row.key)).toContain(first.key);
  expect(found.map((row) => row.kind)).not.toContain("document");
});

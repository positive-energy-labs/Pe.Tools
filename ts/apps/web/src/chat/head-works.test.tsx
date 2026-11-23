import { routeRegistry } from "#/route/registry";
// @vitest-environment jsdom
import { fixtureDocumentKey } from "../../../../packages/agent-contracts/tests/document-fixture.ts";
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { regionCode, roomsWork } from "@pe/rooms-contract/product";
import { publicRoutes } from "../route/route-discovery";
import { registerBuiltinContributions } from "../shell/contributions";

registerBuiltinContributions(Object.values(routeRegistry));
import { useHeadWorks } from "./head-works";

const reads = vi.hoisted(() => ({
  entries: [] as { work: { route: string; schema: unknown }; key: unknown }[],
  doc: null as unknown,
  route: "rooms",
}));
vi.mock("#/shell/use-work-handles", () => ({
  useWorkHandles: (entries: typeof reads.entries) => {
    reads.entries = entries;
    return entries.map(({ work }) => ({
      doc: work.route === reads.route ? reads.doc : null,
      revision: 3,
      stale: false,
      pending: [],
      write: vi.fn(),
      reload: vi.fn(),
    }));
  },
}));
vi.mock("../routes/__root", async () => {
  const { createRootRoute } = await import("@tanstack/react-router");
  return { Route: createRootRoute() };
});
afterEach(cleanup);

test("the chat head reads executable graph Work and cell families for addressed and unsaved documents", () => {
  reads.route = "rooms";
  const key = regionCode("room-a");
  reads.doc = roomsWork.schema.parse({
    name: { [key]: { edit: { value: "Pantry", by: "human" } } },
  });
  const doc = { session: "session-one", openId: "unsaved-one" };
  const exits = { open: vi.fn(), planIn: vi.fn() };
  const rendered = renderHook(({ target }) => useHeadWorks(target, "Building", exits), {
    initialProps: {
      target: fixtureDocumentKey("C:/Models/Building.rvt"),
    },
  });
  expect(reads.entries.find((entry) => entry.work.route === "rooms")).toMatchObject({
    work: { schema: roomsWork.schema },
    key: {
      binding: "document",
      route: "rooms",
      target: fixtureDocumentKey("C:/Models/Building.rvt"),
    },
  });
  expect(
    reads.entries.some((entry) => entry.work.route === "pods" || entry.work.route === "open"),
  ).toBe(false);
  const head = rendered.result.current.find((head) => head.route === "Rooms")!;
  expect(head.cells[key]?.edit?.value).toBe("Pantry");
  head.open?.();
  expect(exits.open).toHaveBeenCalledWith(expect.objectContaining({ route: "rooms", ok: true }));
  rendered.rerender({ target: fixtureDocumentKey(doc) });
  expect(reads.entries.find((entry) => entry.work.route === "rooms")?.key).toEqual({
    binding: "document",
    route: "rooms",
    target: fixtureDocumentKey(doc),
  });
});

test("admitted Families contributes a head row with its typed focus and exact recorded target", () => {
  reads.route = "families";
  reads.doc = {
    cells: { 'name:["Family","Type"]#field:Parameter': { edit: { value: "changed" } } },
  };
  const document = { session: "original-session", openId: "original-open" };
  const exits = { open: vi.fn(), planIn: vi.fn() };
  const { result } = renderHook(() =>
    useHeadWorks(fixtureDocumentKey(document), "Building", exits),
  );
  expect(reads.entries.filter(({ work }) => work.route === "families")).toHaveLength(1);
  const head = result.current.find((row) => row.route === "Families")!;
  expect(head).toBeDefined();
  expect(head.groupOf('name:["Family","Type"]#field:Parameter')).toEqual(
    publicRoutes.get("families")!.work!.cells[0]!.groupOf('name:["Family","Type"]#field:Parameter'),
  );
  head.open?.('name:["Family","Type"]#field:Parameter');
  expect(exits.open).toHaveBeenCalledWith(
    expect.objectContaining({
      route: "families",
      page: expect.objectContaining({ focus: 'name:["Family","Type"]#field:Parameter' }),
      carry: expect.objectContaining({ target: fixtureDocumentKey(document) }),
    }),
  );
});

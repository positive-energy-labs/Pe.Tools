import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../../packages/agent-contracts/tests/document-fixture.ts";
import { targetInventory, retainTargetInventory } from "#/host/resource-state";
import { expect, test } from "vite-plus/test";
import {
  documentKeyCodec,
  resolveInventoryDocument,
  type TargetInventory,
} from "@pe/agent-contracts";
import { parseTarget } from "./route-target";
import { searchCodec } from "./address-transport";
import { routeAddress } from "@pe/agent-contracts";

test("a route key resolves the same document after a reopen", () => {
  const key = documentKeyCodec.decode("project:file:c:/models/review.rvt");
  const cut = (openId: string): Extract<TargetInventory, { kind: "ready" }> => ({
    kind: "ready",
    sessions: {
      revit: {
        kind: "ready",
        values: [{ key, openId, fence: fixtureFence({ openId }), address: null, kind: "project" }],
      },
    },
  });
  expect(parseTarget(key)).toBe(key);
  expect(resolveInventoryDocument(key, cut("before"))).toMatchObject({
    kind: "resolved",
    target: { key, fence: { openId: "before" } },
  });
  expect(resolveInventoryDocument(key, cut("after"))).toMatchObject({
    kind: "resolved",
    target: { key, fence: { openId: "after" } },
  });
  expect(
    resolveInventoryDocument(key, {
      kind: "ready",
      sessions: { ...cut("before").sessions, second: cut("after").sessions.revit },
    }),
  ).toEqual({ kind: "choose", reason: "ambiguous" });
});

test("an unavailable open-document list is checking, not a confirmed empty list", () => {
  const result = targetInventory({
    state: "ready",
    observation: { sessions: [{ sessionId: "one", connected: true, openDocuments: null }] },
  } as never);
  expect(result).toMatchObject({ kind: "ready", sessions: { one: { kind: "checking" } } });
});

test("target facts survive a refetch and an incomplete session but not a confirmed close", () => {
  const key = fixtureDocumentKey("doc");
  const ready = {
    kind: "ready" as const,
    sessions: {
      one: {
        kind: "ready" as const,
        values: [
          {
            key,
            openId: "doc",
            fence: fixtureFence({ openId: "doc" }),
            address: null,
            kind: "project" as const,
          },
        ],
      },
    },
  };
  expect(retainTargetInventory({ kind: "checking" }, ready)).toBe(ready);
  expect(
    retainTargetInventory({ kind: "ready", sessions: { one: { kind: "checking" } } }, ready),
  ).toEqual(ready);
  const closed = {
    kind: "ready" as const,
    sessions: { one: { kind: "ready" as const, values: [] } },
  };
  expect(retainTargetInventory(closed, ready)).toEqual(closed);
  expect(retainTargetInventory({ kind: "ready", sessions: {} }, ready)).toEqual({
    kind: "ready",
    sessions: {},
  });
});

test("a route link and router navigation encode the SDK key once", () => {
  const key = documentKeyCodec.decode(" project:file:c:/models/A %+?#雪.rvt ");
  const query = `?target=${encodeURIComponent(key)}`;
  const route = routeAddress("chat");
  expect(route.link({}, { target: key })).toBe("/pea" + query);
  expect(route.read(searchCodec.parseSearch(query)).carry.target).toBe(key);
  expect(searchCodec.stringifySearch({ target: key })).toBe(query);
  expect(parseTarget(searchCodec.parseSearch(query).target)).toBe(key);
});

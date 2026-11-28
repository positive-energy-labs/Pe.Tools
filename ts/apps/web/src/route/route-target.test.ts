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
import { machineFixture } from "../../../../packages/agent-contracts/tests/machine-fixture";
import { parseTarget } from "./route-target";
import { readSoleTarget } from "../shell/kernel";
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
    target: { key, ref: { openId: "before" } },
  });
  expect(resolveInventoryDocument(key, cut("after"))).toMatchObject({
    kind: "resolved",
    target: { key, ref: { openId: "after" } },
  });
  expect(
    resolveInventoryDocument(key, {
      kind: "ready",
      sessions: { ...cut("before").sessions, second: cut("after").sessions.revit },
    }),
  ).toEqual({ kind: "choose", reason: "ambiguous" });
});

test("an incomplete or failed census retains the exact fallback; a confirmed close clears it", () => {
  const machine = machineFixture([
    {
      session: "one",
      documents: [
        {
          openId: "doc",
          key: fixtureDocumentKey("doc"),
          title: "Project",
          address: "C:/Models/A.rvt",
          isActive: true,
          isFamilyDocument: false,
        },
      ],
    },
  ]);
  const first = readSoleTarget(machine, null);
  expect(first).toMatchObject({
    busy: false,
    request: { key: fixtureDocumentKey("one/doc") },
  });
  const slow = structuredClone(machine);
  Object.assign(slow.legs, { attachments: { ...slow.legs.attachments!, error: "Revit is busy" } });
  expect(readSoleTarget(slow, first.request)).toEqual({ request: first.request, busy: true });
  Object.assign(slow.legs, { attachments: machine.legs.attachments! });
  Object.assign(slow.revit.sessions![0]!.attachment!, { documents: null });
  expect(readSoleTarget(slow, first.request)).toEqual({ request: first.request, busy: true });
  expect(readSoleTarget(machineFixture(), first.request)).toEqual({
    request: null,
    busy: false,
  });
});

test("N4: a fresh page mid-read (machine census busy, nothing kept) binds the live inventory's only document", () => {
  const machine = machineFixture([
    {
      session: "one",
      documents: [
        {
          openId: "doc",
          key: fixtureDocumentKey("doc"),
          title: "Project",
          address: "C:/Models/A.rvt",
          isActive: true,
          isFamilyDocument: false,
        },
      ],
    },
  ]);
  const busy = structuredClone(machine);
  Object.assign(busy.revit.sessions![0]!.attachment!, { documents: null });
  const key = fixtureDocumentKey("one/doc");
  const live = {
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
  expect(readSoleTarget(busy, null)).toEqual({ request: null, busy: true });
  expect(readSoleTarget(busy, null, live)).toEqual({
    request: { kind: "document", key },
    busy: true,
  });
  // Two open documents name no sole one. A held lifetime wins only while it still exists.
  const two = {
    ...live,
    sessions: {
      one: {
        kind: "ready" as const,
        values: [
          ...live.sessions.one.values,
          { openId: "b", address: null, key: null, fence: null, kind: "project" as const },
        ],
      },
    },
  };
  expect(readSoleTarget(busy, null, two).request).toBeNull();
  const kept = { kind: "document" as const, key };
  expect(readSoleTarget(busy, kept, two).request).toBe(kept);
  const closed = { kind: "document" as const, key: fixtureDocumentKey("closed") };
  expect(readSoleTarget(busy, closed, live).request).toEqual(kept);

  // Live inventory does not carry access. Later evidence for this exact open can exclude it.
  Object.assign(machine.revit.sessions![0]!.attachment!.documents![0]!, {
    access: { kind: "pea", acquisition: "pea-open" },
  });
  expect(readSoleTarget(machine, kept, live).request).toBeNull();
});

test("a reconnecting attachment does not confirm that the automatic document closed", () => {
  const machine = machineFixture([
    {
      session: "one",
      documents: [
        {
          openId: "doc",
          key: fixtureDocumentKey("doc"),
          title: "Project",
          address: "C:/Models/A.rvt",
          isActive: true,
          isFamilyDocument: false,
        },
      ],
    },
  ]);
  const first = readSoleTarget(machine, null);
  const reconnecting = structuredClone(machine);
  Object.assign(reconnecting.revit.sessions![0]!, { attachment: null });
  expect(readSoleTarget(reconnecting, first.request)).toEqual({
    request: first.request,
    busy: true,
  });
});

test("an unavailable open-document list is checking, not a confirmed empty list", () => {
  const result = targetInventory({
    state: "ready",
    observation: { sessions: [{ sessionId: "one", connected: true, openDocuments: null }] },
  } as never);
  expect(result).toMatchObject({ kind: "ready", sessions: { one: { kind: "checking" } } });
});

test("target facts survive a refetch and an incomplete session but not a confirmed close", () => {
  const key = fixtureDocumentKey("one/doc");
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

test("an automatic target is tab memory while still open, even if preview opens another document", () => {
  const docs = [
    {
      openId: "project",
      key: fixtureDocumentKey("project"),
      title: "Project",
      address: "C:/A.rvt",
      isActive: true,
      isFamilyDocument: false,
    },
  ];
  const first = readSoleTarget(machineFixture([{ session: "one", documents: docs }]), null);
  const expanded = machineFixture([
    {
      session: "one",
      documents: [
        ...docs,
        {
          ...docs[0]!,
          openId: "family",
          key: fixtureDocumentKey("family"),
          isFamilyDocument: true,
        },
      ],
    },
  ]);
  expect(readSoleTarget(expanded, first.request)).toMatchObject({ request: first.request });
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

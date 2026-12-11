import { peRead, buildCapabilities } from "@pe/mcps";
import { withInvocationContext } from "@pe/runtime/context";
import { HttpRouter } from "effect/http";
import { Context } from "effect";
import { instancesReadingsRoute } from "../src/session-route.ts";
import { expect, test, vi } from "vite-plus/test";
import { machineFixture } from "../../../packages/host-contracts/tests/agent/machine-fixture.ts";
import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../packages/host-contracts/tests/agent/document-fixture.ts";
import { holdingsReadingSchema, discoveryMachine } from "@pe/host-contracts/agent";
import { readHoldings } from "../src/holdings-reading.ts";

const held = fixtureDocumentKey("C:/Fixture.rvt");
const processStartUtc = "2026-10-12T12:00:00.000Z";
function fixture(count = 7) {
  const machine = machineFixture([{ session: "s1", documents: null }]);
  const session = machine.revit.sessions![0]!;
  Object.assign(session, {
    documents: [
      {
        openId: "o1",
        title: "Fixture",
        sessionId: "s1",
        key: held,
        fence: fixtureFence({ openId: "o1" }),
        changeRevision: null,
        kind: "project",
        persistence: null,
        centralPath: null,
        path: null,
        modelGuid: null,
        projectGuid: null,
        region: null,
        isActive: true,
        isCloud: false,
        isDetached: false,
        isFamily: false,
        stamp: { saves: 0, isModified: false },
        source: null,
        hosts: null,
        isWorkshared: true,
        window: null,
      },
    ],
    holdingsLeg: { ...machine.legs.sessions },
    holdings: [
      {
        openId: "o1",
        title: "Fixture",
        holdings: {
          elements: Array.from({ length: count }, (_, id) => ({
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
  const request = holdingsReadingSchema.parse({
    kind: "sdk",
    read: "holdings",
    key: held,
    limit: 3,
  });
  return { machine, session, request };
}
test("holdings refuses a duplicate key in a different process", () => {
  const { machine, session, request } = fixture();
  const other = machineFixture([{ session: "s2", documents: null }]).revit.sessions![0]!;
  Object.assign(other, {
    documents: session.documents!.map((row) => ({
      ...row,
      openId: "o2",
      fence: fixtureFence({ incarnationId: "other-process", openId: "o2" }),
    })),
    documentsLeg: session.documentsLeg,
  });
  Object.assign(other.row, { process: { pid: 2, processStartUtc } });
  Object.assign(machine.revit, { sessions: [session, other] });
  expect(readHoldings(machine, request)).toMatchObject({ state: "refused", code: "ambiguous" });
});

test.each([true, false])(
  "holdings refuses a partial census (bridge shows duplicate: %s)",
  (duplicate) => {
    const { machine, session, request } = fixture();
    const other = machineFixture([{ session: "s2", documents: null }]).revit.sessions![0]!;
    Object.assign(other.row, { process: { pid: 2, processStartUtc } });
    Object.assign(other, {
      documents: null,
      documentsLeg: { ...session.documentsLeg, error: "probe failed" },
    });
    if (duplicate)
      Object.assign(other, { attachment: { documents: [{ key: held, openId: "o2" }] } });
    Object.assign(machine.revit, { sessions: [session, other] });
    expect(readHoldings(machine, request)).toMatchObject({
      state: "refused",
      code: duplicate ? "ambiguous" : "holdings.documents-unavailable",
    });
  },
);

test("exact holdings pages cover every element once, survive observation ticks and reject changed content or targets", () => {
  const f = fixture();
  const ids: number[] = [];
  let cursor: string | undefined;
  do {
    const page = readHoldings(f.machine, { ...f.request, cursor });
    expect(page.state).toBe("ok");
    if (page.state !== "ok") throw Error(page.detail);
    ids.push(...page.rows.map((r) => (typeof r === "string" ? -1 : r.id)));
    cursor = page.nextCursor ?? undefined;
    Object.assign(f.session.holdingsLeg, { observedAtUtc: "2026-10-12T12:01:00.000Z" });
  } while (cursor);
  expect(ids).toEqual([0, 1, 2, 3, 4, 5, 6]);
  const first = readHoldings(f.machine, f.request);
  if (first.state !== "ok") throw Error(first.detail);
  const element = f.session.holdings![0]!.holdings.elements[0]!;
  const { name } = element;
  Object.assign(element, { name: "changed" });
  expect(readHoldings(f.machine, { ...f.request, cursor: first.nextCursor! })).toMatchObject({
    code: "holdings.stale-cursor",
  });
  expect(readHoldings(f.machine, { ...f.request, key: fixtureDocumentKey("wrong") }).state).toBe(
    "refused",
  );
  Object.assign(element, { name });
  const openId = "reopened";
  Object.assign(f.session.documents![0]!, {
    openId,
    fence: fixtureFence({ incarnationId: "successor", openId }),
  });
  Object.assign(f.session.holdings![0]!, { openId });
  Object.assign(f.session.row, {
    process: { pid: 2, processStartUtc: "2026-10-12T12:02:00.000Z" },
  });
  expect(readHoldings(f.machine, f.request)).toMatchObject({ state: "ok", process: { pid: 2 } });
  expect(readHoldings(f.machine, { ...f.request, cursor: first.nextCursor! })).toMatchObject({
    code: "holdings.stale-cursor",
  });
  Object.assign(f.session, { holdings: null });
  expect(readHoldings(f.machine, f.request)).toMatchObject({ code: "holdings.unavailable" });
});

test("existing Instances HTTP reading pages exact holdings and refuses a wrong document", async () => {
  const f = fixture();
  const web = HttpRouter.toWebHandler(
    instancesReadingsRoute(() => f.machine),
    { disableLogger: true },
  );
  const request = async (changes: Record<string, string> = {}) => {
    const query = new URLSearchParams({
      read: "holdings",
      key: held,
      limit: "3",
      section: "elements",
      ...changes,
    });
    const response = await web.handler(
      new Request(`http://fixture/instances/readings?${query}`),
      Context.empty() as never,
    );
    expect(response.status).toBe(200);
    return response.json();
  };
  try {
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const req = new Request(input, init);
      if (new URL(req.url).pathname === "/pe/capabilities")
        return Response.json({
          at: f.machine.observedAtUtc,
          machine: discoveryMachine(f.machine),
          sources: {},
          diagnostics: [],
          capabilities: buildCapabilities({ ops: [], routes: [], packages: [], skills: [] }),
        });
      return web.handler(req, Context.empty() as never);
    });
    const { kind: _kind, ...detailInput } = f.request;
    const viaPea = await withInvocationContext({ hostBaseUrl: "http://127.0.0.1:5180" }, () =>
      peRead.execute(peRead.inputSchema.parse({ key: "op:instances.read", input: detailInput }), {
        agent: { toolCallId: "holdings-read" },
      }),
    );
    expect(viaPea).toMatchObject({ ok: true, result: { state: "ok", total: 7, offset: 0 } });
    const first = await request();
    expect(first).toMatchObject({ state: "ok", total: 7, offset: 0 });
    const second = await request({ cursor: first.nextCursor });
    expect(second).toMatchObject({ state: "ok", offset: 3 });
    expect(second.rows.map((row: { id: number }) => row.id)).toEqual([3, 4, 5]);
    expect(await request({ key: "wrong" })).toMatchObject({
      state: "refused",
      code: "holdings.document-missing",
    });
    expect(await request({ section: "worksets" })).toMatchObject({
      state: "ok",
      section: "worksets",
      rows: [],
      total: 0,
    });
  } finally {
    vi.unstubAllGlobals();
    await web.dispose();
  }
});

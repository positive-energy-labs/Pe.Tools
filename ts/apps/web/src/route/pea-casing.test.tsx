import { withInvocationContext } from "@pe/runtime/context";
// @vitest-environment jsdom
import { testAdmission, withTestHistory } from "#/shell/route-address.test-support";
import { stableFanKey } from "@pe/ducts-web/calc/model";
import { systemCode } from "@pe/ducts-web/identity";
import { useSyncExternalStore } from "react";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { placeSearch, workFingerprintSchema } from "@pe/agent-contracts";
import { patched, withView } from "../shell/typed-address";
import { hostList } from "../shell/kernel-places.test-support";
import { machineFixture } from "../../../../packages/agent-contracts/tests/machine-fixture";
import { ViewDeliveryBroker } from "@pe/runtime";
import { route, type TypedRoute } from "@pe/web-kernel/route/typed-route";
import { scrollBody } from "@pe/web-kernel/route";
import { module as ducts } from "@pe/duct-systems-web/route";
import { module as fans } from "@pe/fans-web/route";
import { mountTypedRoute } from "../shell/typed-mount";
import { useRouteViewBridge } from "./view-bridge";
import { peDo } from "../../../../packages/mcps/src/pea/capability-tools";
import { buildCapabilities } from "../../../../packages/mcps/src/pea/capabilities";
import { fakeRuntimeHost } from "../../../../packages/mcps/tests/runtime-host-fixture";
import { createPeClient } from "@pe/agent-contracts/pe-api";
import { fixture, ref } from "../../../host/tests/host-read-graph.test-support";
import { peClient } from "../host/pe-client";
import { module as rooms, plans } from "@pe/rooms-web/routes/rooms";
import { regionCode } from "@pe/rooms-contract/product";
import type { UseSource } from "@pe/agent-contracts/route";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

// A plan and a room by Revit UniqueId: the keys the address and the roster carry.
const PLAN = "8a0c1e3f-0000-4000-8000-000000000001-000026dc";
const PLAN_ROOM = "8a0c1e3f-0000-4000-8000-000000000001-00001001";
test.each([
  ["duct-systems", "encoded"],
  ["fans", "encoded"],
  ["rooms", "move"],
  ["fans", "cold"],

  ["fans", "unknown-id"],
] as const)("Pea patches %s subjects: %s", async (key, scenario) => {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  fakeRuntimeHost("http://127.0.0.1:19999");
  vi.stubEnv("PE_CONTEXT", "casing-context");
  // Retain the production fields and subject options. Native roster delivery is the only data adapter.
  // The kernel links layout ids to declared panes, so the one layout pane is declared and draws nothing.
  const options = {
    edits: undefined,
    commands: {},
    reads: {},
    panes: {
      unused: {
        title: "unused",
        purpose: "Casing fixture",
        body: "scroll",
        draw: () => scrollBody(null),
      },
    },
    picture: undefined,
    title: undefined,
  } as const;
  const module: TypedRoute =
    key === "duct-systems"
      ? route({ ...ducts.spec, ...options, core: ducts.spec.subject!.read! })
      : key === "rooms"
        ? route({ ...rooms.spec, ...options, verbs: {}, band: undefined })
        : route({ ...fans.spec, ...options, core: fans.spec.subject!.read! });
  const roster = module.spec.subject!.read ?? module.spec.core!;
  const field = module.spec.subject!.field;
  let search = new URLSearchParams();
  const listeners = new Set<() => void>();
  const updateSearch = (next: URLSearchParams) => {
    search = next;
    listeners.forEach((listener) => listener());
  };
  const host = await fixture(true);
  const packet =
    key !== "duct-systems"
      ? await host.send(0, [])
      : await (
          await host.probe({
            read: "ducts.overview",
            args: { target: ref },
            subscription: "casing-roster",
            generation: 1,
          })
        ).json();
  let rosterData: any = structuredClone(packet.value!.data);
  let deliverRoster = scenario !== "cold";
  let pendingRoster = () => {};
  if (key === "duct-systems")
    rosterData.rows = [{ ...rosterData.rows[0], name: "SA 19", key: "SA 19" }];
  else rosterData.rows = [{ ...rosterData.rows[0], mark: "MUAS-1" }];
  if (key === "rooms")
    rosterData = {
      missing: null,
      unreadable: [],
      regions: [
        {
          subject: regionCode(PLAN_ROOM),
          role: "room",
          zone: null,
          name: "Office",
          type: "",
          ceilingFt: null,
          people: null,
          lightingW: null,
          equipSensible: null,
          equipLatent: null,
          ventilationCfm: null,
          sqft: 100,
          outer: [
            [0, 0],
            [10, 0],
            [10, 10],
          ],
          holes: [],
          label: [5, 5],
          runId: "run-1",
          reason: null,
          touched: false,
          locked: false,
          stale: false,
        },
      ],
    };
  const fanIdentity = key === "fans" ? stableFanKey(rosterData.rows[0]) : "";
  const plansSource: UseSource = {
    kind: "use",
    open(_ctx, deliver) {
      deliver({
        kind: "complete",
        revision: 1,
        value: {
          ...packet,
          value: {
            ...packet.value,
            data: {
              levels: [
                {
                  name: "L2",
                  elevationFt: 0,
                  views: [{ view: PLAN, name: "L2", type: "FloorPlan" }],
                },
              ],
              trackedRegionIds: [PLAN_ROOM],
            },
          },
        },
      });
    },
  };
  const mount = mountTypedRoute(
    module,
    {
      admission: testAdmission,
      target: { kind: "document", key: ref },
      fixture: null,
      work: { address: null },
      custody: { current: () => true },
      address: withTestHistory({
        read: () => search,
        patch: (fields) => {
          search = patched(search, fields);
        },
        view: (next) => {
          search = withView(search, next);
        },
        subscribe(listener) {
          listeners.add(listener);
          return () => void listeners.delete(listener);
        },
      }),
    },
    workFingerprintSchema.parse(`builtin-closure:${"a".repeat(64)}`),
    {
      sources: {
        ...(key === "rooms" ? { [plans.key]: plansSource } : {}),
        [roster.key]: {
          kind: "use",
          open(_ctx, deliver) {
            pendingRoster = () =>
              deliver({
                kind: "complete",
                revision: 1,
                value: { ...packet, value: { ...packet.value, data: rosterData } },
              });
            if (deliverRoster) pendingRoster();
          },
        },
      },
    },
  );
  const registered = {
    key,
    title: module.spec.name,
    address: `/${key}`,
    fields: module.data.fields,
  };
  const store = new ViewDeliveryBroker(() => [registered]);
  const places = hostList();
  const id = crypto.randomUUID();
  places.seed([
    { id, route: key, document: ref, work: null, fields: {}, at: new Date().toISOString() },
  ]);
  const follow = places.readings.subscribe(() => updateSearch(placeSearch(places.read()[0]!)));
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(
      input instanceof Request ? input.url : String(input),
      "http://127.0.0.1:19999",
    );
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (url.pathname === "/pe/capabilities")
      return Response.json({
        at: new Date().toISOString(),
        machine: machineFixture([]),
        sources: { catalog: { state: "ready" } },
        diagnostics: [],
        capabilities: buildCapabilities({
          ops: [],
          routes: [],
          packages: [],
          skills: [],
          admittedRoutes: () => [registered],
        }),
      });
    const action = url.pathname.split("/").at(-1);
    if (init?.method === "POST" && action === key) return Response.json(store.mount(body));
    if (init?.method === "PUT") return Response.json(store.publish(body));
    if (action === "set") {
      const result = await places.sendPlace({
        kind: "patch-place",
        reads: {},
        id: body.place,
        on: ref,
        basis: 0,
        patch: body.patch,
        at: new Date().toISOString(),
      });
      return Response.json(
        result.kind === "place-saved" ? { ok: true, place: result.place } : result,
        { status: result.kind === "place-saved" ? 200 : 409 },
      );
    }
    if (init?.method === "DELETE") {
      store.remove(key, action ?? "", url.searchParams.get("mountEpoch"));
      return Response.json({ ok: true });
    }
    if (action === key) return Response.json(store.mounts.select("casing", key));
    throw Error(`Unexpected transport ${url}`);
  };
  vi.stubGlobal("fetch", transport);
  vi.spyOn(peClient, "call").mockImplementation(createPeClient("", transport).call);
  function Surface() {
    useSyncExternalStore(mount.subscribe, mount.revision, mount.revision);
    useRouteViewBridge({
      route: key,
      codec: mount.attention,
      thread: "casing",
      surface: "route",
      visible: true,
      page: mount.page.read(),
      context: {},
      facts: {},
    });
    return <output>{JSON.stringify(mount.page.read()[field])}</output>;
  }
  const router = createRouter({
    routeTree: createRootRoute({ component: Surface }),
    history: createMemoryHistory({ initialEntries: [`/${key}`] }),
  });
  const call = async (name: unknown, patch = {}) => {
    let result: any;
    await act(async () => {
      void withInvocationContext(
        {
          caller: { kind: "pea", thread: "casing", context: "casing-context" },
          hostBaseUrl: "http://127.0.0.1:19999",
        },
        () =>
          peDo.execute!(
            {
              key: `route:${key}.set`,
              input: {
                place: id,
                [field]: name,
                ...patch,
              },
            } as never,
            { agent: { toolCallId: "casing" } } as never,
          ),
      ).then((value) => {
        result = value;
      });
    });
    await waitFor(() => expect(result).toBeDefined(), { timeout: 6000 });
    return result;
  };
  try {
    render(<RouterProvider router={router} />);
    await waitFor(() => expect(store.mounts.select("casing", key)).toHaveProperty("instance"));
    const identity =
      key === "rooms"
        ? module.spec.subject!.options(rosterData)[0]!.id
        : key === "duct-systems"
          ? systemCode("SA 19")
          : fanIdentity;
    const choice = {
      kind: "ids",
      ids: [scenario === "unknown-id" ? "UniqueId:missing-roster-fan" : identity],
    };
    const encoded = JSON.stringify(choice);
    if (scenario === "move") deliverRoster = false;
    // Pea sets values; the page's address spells them by their codecs.
    const result = await call(choice, scenario === "move" ? { view: PLAN } : {});
    expect(result, JSON.stringify(result)).toMatchObject({
      ok: true,
      result: { place: { id, fields: { [field]: choice } } },
    });
    expect(search.get(field)).toBe(encoded);
    if (scenario === "move" || scenario === "cold") {
      expect(mount.value(roster).state).not.toBe("ready");
      await act(async () => pendingRoster());
    }
    if (scenario === "unknown-id") {
      expect(mount.page.read()[field]).toEqual({ kind: "ids", ids: [] });
    } else {
      await waitFor(() => expect(mount.page.read()[field]).toEqual(choice));
    }
  } finally {
    cleanup();
    follow();
    mount.dispose();
    await host.close();
  }
});

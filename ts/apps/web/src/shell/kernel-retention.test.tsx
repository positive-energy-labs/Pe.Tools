// @vitest-environment jsdom
import { createMemoryEntryHistory } from "@pe/web-kernel/shell/browser-address";
import { module as rooms } from "@pe/rooms-web/routes/rooms";
import { fixtureDocumentKey } from "../../../../packages/agent-contracts/tests/document-fixture.ts";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, expect, test } from "vite-plus/test";
import {
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
  useRouterState,
} from "@tanstack/react-router";
import { RetainedRoutes, ShellKernelRoot, useRouteAddress, useTargetReader } from "./kernel-root";
import { admittedRouterAddress } from "./typed-address";
import { hostList } from "./kernel-places.test-support";
import { shellReadings } from "#/host/resource-stream";
import { hostedRouteAddress } from "../workbench/hosted-route";
import { AdmissionScope } from "./admission-port";
import { testAddress } from "./route-address.test-support";
afterEach(cleanup);

test("target reads outside the shell wait for frame custody", () => {
  function Detached() {
    const reader = useTargetReader();
    const target = reader.target({ key: null, inventory: { kind: "checking" } });
    return <output>{target.kind}</output>;
  }
  expect(render(<Detached />).getByRole("status").textContent).toBe("checking");
});

test("a hosted Place owns its lease and a fixture router address inherits its lease", async () => {
  const ref = fixtureDocumentKey("primary/document");
  const key = ref;
  const hosted = hostedRouteAddress(rooms, { thread: "caller", target: key, visible: true });
  const history = createMemoryEntryHistory({ initialEntries: ["/?outside=1"] });
  const outside = admittedRouterAddress(history);
  const fixtureRouterAddress = testAddress({});
  const readings = shellReadings(hostList().stream);
  let parent: ReturnType<typeof useRouteAddress> | undefined;
  let child: ReturnType<typeof useRouteAddress> | undefined;
  let inherited: ReturnType<typeof useRouteAddress> | undefined;
  function Hosted() {
    child = useRouteAddress(rooms.spec.key, hosted);
    return null;
  }
  function Native() {
    inherited = useRouteAddress(rooms.spec.key, fixtureRouterAddress);
    return null;
  }
  function Parent() {
    parent = useRouteAddress(rooms.spec.key, outside);
    return (
      <AdmissionScope value={parent.admission ?? null}>
        <Hosted />
        <Native />
      </AdmissionScope>
    );
  }
  const route = createRootRoute({
    component: () => (
      <ShellKernelRoot
        readings={readings}
        sendPlace={async () => ({ kind: "refused", reason: "closed" })}
      >
        <Parent />
      </ShellKernelRoot>
    ),
  });
  const router = createRouter({ routeTree: route, history });
  await router.load();
  render(<RouterProvider router={router} />);
  await waitFor(() => expect(child?.admission?.current()).toBe(true));
  if (!child || !parent) throw Error("Expected both route addresses");
  const { address, admission } = child;
  expect(parent?.admission?.current()).toBe(true);
  expect(inherited?.admission).toBe(parent?.admission);
  expect(admission).not.toBe(parent?.admission);
  expect(admission?.work(key)).toEqual({ place: rooms.spec.key, document: key });
  address.patch({ panel: "rooms" });
  expect(address.read().get("panel")).toBe("rooms");
  expect(history.location.search).toBe("?outside=1");
});

test.each(["families", "fans", "duct-systems"])(
  "N-03 %s retains codec bytes before resolving Page or target on return",
  async (route) => {
    const query = new URLSearchParams({
      subject: JSON.stringify({ kind: "ids", ids: ["one"] }),
      selected: JSON.stringify([{ kind: "item", id: "one" }]),
      pose: JSON.stringify({ x: 21, y: 34 }),
      target: fixtureDocumentKey("primary/document"),
    });
    const path = `/${route}`;
    const tab = {
      id: "11111111-1111-4111-8111-111111111111",
      route,
      document: fixtureDocumentKey("primary/document"),
      work: null,
      fields: Object.fromEntries(query),
      at: "2026-11-07T03:00:00.000Z",
    };
    query.set("work", "work-one");
    const host = hostList();
    const address = testAddress(query);
    const href = `${path}?place=${tab.id}`;
    const readings = shellReadings(host.stream);
    let held: ReturnType<typeof useRouteAddress> | undefined;
    function Tool() {
      held = useRouteAddress(route, address);
      return <output>{held.address.read().toString()}</output>;
    }
    function Root() {
      const location = useRouterState({ select: (state) => state.location });
      return (
        <ShellKernelRoot
          readings={readings}
          sendPlace={async () => ({ kind: "refused", reason: "closed" })}
        >
          <RetainedRoutes
            route={location.pathname === path ? route : null}
            active={location.pathname === path ? { id: tab.id } : null}
            tabs={[tab]}
            opening={false}
            ready
            renderRoute={(body) => body}
          />
        </ShellKernelRoot>
      );
    }
    const root = createRootRoute({ component: Root });
    const router = createRouter({
      routeTree: root.addChildren([
        createRoute({ getParentRoute: () => root, path, component: Tool }),
        createRoute({ getParentRoute: () => root, path: "/" }),
      ]),
      history: createMemoryEntryHistory({ initialEntries: [href] }),
    });
    await router.load();
    render(<RouterProvider router={router} />);
    await waitFor(() => expect(held?.admission?.current()).toBe(true));
    const original = held?.address;
    expect(held!.address.read().toString()).toBe(query.toString());
    await act(() => router.navigate({ to: "/" }));
    // The hidden tree must retain all four inputs, before target/Work re-admission can run.
    held?.address.patch({ stale: "1" });
    expect(held?.address.read().toString()).toBe(query.toString());
    expect(router.state.location.pathname).toBe("/");
    expect(router.history.location.search).toBe("");
    await act(() => router.navigate({ href }));
    await waitFor(() => expect(held?.admission?.current()).toBe(true));
    expect(held?.address).toBe(original);
    expect(held!.address.read().toString()).toBe(query.toString());
  },
);

test("an opener has no retained pane until its Place is available", async () => {
  const root = createRootRoute({
    component: () => (
      <RetainedRoutes
        route="fans"
        active={null}
        opening
        tabs={[]}
        ready
        renderRoute={(body) => body}
      />
    ),
  });
  const router = createRouter({
    routeTree: root,
    history: createMemoryEntryHistory({ initialEntries: ["/fans?contextRadiusFt=15"] }),
  });
  await router.load();
  const view = render(<RouterProvider router={router} />);
  expect(view.getByRole("status").textContent).toBe("Opening this Place\u2026");
  expect(view.container.querySelector("[data-route-tab]")).toBeNull();
});

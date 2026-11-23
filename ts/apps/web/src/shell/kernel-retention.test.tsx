// @vitest-environment jsdom
import { createMemoryEntryHistory } from "#/shell/router-entry-history";
import { fixtureDocumentKey } from "../../../../packages/agent-contracts/tests/document-fixture.ts";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { useMemo } from "react";
import { afterEach, expect, test } from "vite-plus/test";
import {
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
  RouterContextProvider,
  useRouterState,
  useRouter,
} from "@tanstack/react-router";
import { useRouteActivity, type RouteActivityScope } from "@pe/web-kernel/route/activity";
import { RetainedRoutes, ShellKernelRoot, useRouteAddress } from "./kernel-root";
import { admittedRouterAddress } from "./typed-address";
import { hostList } from "./kernel-places.test-support";
import { shellReadings } from "#/host/resource-stream";
afterEach(cleanup);

test.each(["families", "fans", "duct-systems"])(
  "N-03 %s retains codec bytes before resolving Page or target on return",
  async (route) => {
    const query = new URLSearchParams({
      subject: JSON.stringify({ kind: "ids", ids: ["one"] }),
      selected: JSON.stringify([{ kind: "item", id: "one" }]),
      pose: JSON.stringify({ x: 21, y: 34 }),
      target: fixtureDocumentKey({ session: "primary", openId: "document" }),
    });
    const path = `/${route}`;
    const tab = {
      id: "11111111-1111-4111-8111-111111111111",
      route,
      link: `${path}?${query}`,
      at: "2026-11-07T03:00:00.000Z",
    };
    const host = hostList();
    const readings = shellReadings(host.stream);
    let held: ReturnType<typeof useRouteAddress> | undefined;
    function Tool() {
      const router = useRouter();
      const address = useMemo(() => admittedRouterAddress(router.history), [router]);
      held = useRouteAddress(route, address);
      return <output>{held.address.read().toString()}</output>;
    }
    function Root() {
      const location = useRouterState({ select: (state) => state.location });
      return (
        <ShellKernelRoot
          readings={readings}
          savePlaces={async () => ({ kind: "refused", reason: "closed" })}
        >
          <RetainedRoutes
            route={location.pathname === path ? route : null}
            active={location.pathname === path ? { id: tab.id } : null}
            tabs={[tab]}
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
      history: createMemoryEntryHistory({ initialEntries: [`${path}?${query}`] }),
    });
    await router.load();
    render(<RouterProvider router={router} />);
    await waitFor(() => expect(held?.admission?.current()).toBe(true));
    const original = held?.address;
    expect(held!.address.read().toString()).toBe(query.toString());
    await act(() => router.navigate({ to: "/" }));
    // The hidden tree must retain all four inputs, before target/Work re-admission can run.
    held?.address.write(new URLSearchParams("stale=1"), "replace");
    expect(held?.address.read().toString()).toBe(query.toString());
    expect(router.state.location.pathname).toBe("/");
    expect(router.history.location.search).toBe("");
    await act(() => router.navigate({ href: `${path}?${query}` }));
    await waitFor(() => expect(held?.admission?.current()).toBe(true));
    expect(held?.address).toBe(original);
    expect(held!.address.read().toString()).toBe(query.toString());
  },
);

test("retaining the tools index selects its leaf rather than the root with the same full path", async () => {
  const root = createRootRoute({ component: () => <output>root shell</output> });
  const index = createRoute({
    getParentRoute: () => root,
    path: "/",
    component: () => <output>tools index</output>,
  });
  const router = createRouter({
    routeTree: root.addChildren([index]),
    history: createMemoryEntryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  const view = render(
    <RouterContextProvider router={router}>
      <RetainedRoutes
        route="home"
        active={null}
        tabs={[]}
        ready={false}
        renderRoute={(body) => body}
      />
    </RouterContextProvider>,
  );
  expect(view.getByText("tools index")).toBeTruthy();
  expect(view.queryByText("root shell")).toBeNull();
});
test("an untabbed route keeps custody across its own history push, before the bank re-renders", async () => {
  let scope: RouteActivityScope | null = null;
  function Capture() {
    scope = useRouteActivity();
    return null;
  }
  function Root() {
    const location = useRouterState({ select: (state) => state.location });
    return (
      <RetainedRoutes
        route={location.pathname === "/duct-systems" ? "duct-systems" : null}
        active={null}
        tabs={[]}
        ready
        renderRoute={(body) => body}
      />
    );
  }
  const root = createRootRoute({ component: Root });
  const ducts = createRoute({
    getParentRoute: () => root,
    path: "/duct-systems",
    component: Capture,
  });
  const router = createRouter({
    routeTree: root.addChildren([ducts]),
    history: createMemoryEntryHistory({ initialEntries: ["/duct-systems?selected=1"] }),
  });
  await router.load();
  render(<RouterProvider router={router} />);
  await waitFor(() => expect(scope?.current()).toBe(true));
  // The route's address port pushes; history updates synchronously, the bank re-renders later.
  router.history.push("/duct-systems?selected=2");
  expect(scope!.current()).toBe(true);
});

// @vitest-environment jsdom
import { createMemoryEntryHistory } from "#/shell/router-entry-history";
import { module as rooms } from "@pe/rooms-web/routes/rooms";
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
import { RetainedRoutes, ShellKernelRoot, useRouteAddress, useTargetReader } from "./kernel-root";
import { admittedRouterAddress } from "./typed-address";
import { hostList } from "./kernel-places.test-support";
import { shellReadings } from "#/host/resource-stream";
import { hostedRouteAddress } from "../workbench/hosted-route";
import { createPageAdmission } from "./admission-store";
import { AdmissionScope } from "./admission-port";
import { placeInput, testAddress } from "./route-address.test-support";
afterEach(cleanup);

test("target reads outside the shell wait for frame custody", () => {
  function Detached() {
    const reader = useTargetReader();
    const target = reader.target({ key: null, sole: null, inventory: { kind: "checking" } });
    return <output>{target.kind}</output>;
  }
  expect(render(<Detached />).getByRole("status").textContent).toBe("checking");
});

test("a hosted Place owns its lease and a fixture router address inherits its lease", async () => {
  const ref = { session: "primary", openId: "document" };
  const key = fixtureDocumentKey(ref);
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
        savePlaces={async () => ({ kind: "refused", reason: "closed" })}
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
  const project = ({ address, admission }: ReturnType<typeof useRouteAddress>, fenced = true) =>
    createPageAdmission(
      rooms.spec,
      placeInput(address, {
        admission,
        target: fenced
          ? {
              kind: "document",
              ref,
              key,
              fence: { incarnationId: ref.session, openId: ref.openId, keyEpoch: 0 },
            }
          : { kind: "document", ref },
      }),
      {
        live: true,
        freeze: (page) => page,
        roster: () => null,
        bound: (page) => page,
        current: address.current,
      },
    ).project();
  expect(admission?.work(key)).toBeNull();
  project(child, false);
  expect(admission?.work(key)).toBeNull();
  project(child);
  expect(admission?.work(key)).toEqual({ place: rooms.spec.key, document: key });
  expect(parent?.admission?.work(key)).toBeNull();
  project(parent);
  expect(parent?.admission?.work(key)).toEqual({ place: rooms.spec.key, document: key });
  const entry = address.historyEntry();
  expect(entry.token).not.toBe(outside.historyEntry().token);
  expect(entry.position).toBe(0);
  address.write(new URLSearchParams("panel=rooms"), "push");
  expect(address.historyEntry()).toEqual(entry);
  expect(history.location.search).toBe("?outside=1");
});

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

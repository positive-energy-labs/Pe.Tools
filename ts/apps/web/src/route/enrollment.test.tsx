// @vitest-environment jsdom
import { Activity, useMemo, useSyncExternalStore } from "react";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, expect, test } from "vite-plus/test";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { RouteVisibility } from "@pe/web-kernel/route/activity";
import { AdmissionScope } from "#/shell/admission-port";
import { testAdmission } from "#/shell/route-address.test-support";
import { useRouteAddress } from "#/shell/kernel-root";
import { admittedRouterAddress, type AdmittedAddressPort } from "#/shell/typed-address";

afterEach(cleanup);

async function mount(current = false) {
  const history = createMemoryHistory({ initialEntries: ["/", "/space"] });
  const source = admittedRouterAddress(history);
  const admission = { ...testAdmission, current: () => current };
  let address: AdmittedAddressPort;
  function Probe() {
    address = useRouteAddress("space", source).address;
    const read = useMemo(() => () => address.read().get("mode") ?? "3d", []);
    const mode = useSyncExternalStore(address.subscribe, read);
    return <output aria-label="mode">{mode}</output>;
  }
  const root = createRootRoute();
  const routeTree = root.addChildren([
    createRoute({ getParentRoute: () => root, path: "/", component: Probe }),
    createRoute({ getParentRoute: () => root, path: "/space", component: Probe }),
  ]);
  const router = createRouter({ routeTree, history });
  await router.load();
  const tree = (hidden = false) => (
    <AdmissionScope value={admission}>
      <RouteVisibility value={!hidden}>
        <Activity mode={hidden ? "hidden" : "visible"}>
          <RouterProvider router={router} />
        </Activity>
      </RouteVisibility>
    </AdmissionScope>
  );
  const view = render(tree());
  return {
    address: () => address,
    history,
    mode: () => view.getByLabelText("mode").textContent,
    admit: () => {
      current = true;
    },
    loseCustody: () => {
      current = false;
    },
    hide: () => {
      current = false;
      view.rerender(tree(true));
    },
    show: () => {
      current = true;
      view.rerender(tree());
    },
  };
}

test("a stable scope accepts fields when it gains custody and replaces the address", async () => {
  const probe = await mount();
  expect(probe.mode()).toBe("3d");
  act(() => probe.address().patch({ mode: "north" }));
  expect(probe.mode()).toBe("3d");
  probe.admit();
  act(() => probe.address().patch({ mode: "top" }));
  await waitFor(() => expect(probe.mode()).toBe("top"));
  expect(probe.history.location.href).toBe("/space?mode=top");
  act(() => probe.address().view(new URLSearchParams("at=point&mode=north")));
  expect(probe.history.location.href).toBe("/space?mode=top&at=point");
  act(() => probe.history.back());
  expect(probe.history.location.href).toBe("/space?mode=top");
  act(() => probe.history.back());
  expect(probe.history.location.pathname).toBe("/");
});

test("hidden owners cannot write the address and reactivation admits new moves", async () => {
  const probe = await mount(true);
  await act(async () => probe.hide());
  act(() => probe.address().patch({ mode: "top" }));
  expect(probe.history.location.href).toBe("/space");
  await act(async () => probe.show());
  act(() => probe.address().patch({ mode: "north" }));
  await waitFor(() => expect(probe.mode()).toBe("north"));
});

test("callbacks lose external custody immediately before Activity disconnects effects", async () => {
  const probe = await mount(true);
  probe.loseCustody();
  act(() => probe.address().patch({ mode: "top" }));
  expect(probe.history.location.href).toBe("/space");
  expect(probe.mode()).toBe("3d");
  probe.admit();
  act(() => probe.address().patch({ mode: "north" }));
  await waitFor(() => expect(probe.mode()).toBe("north"));
});

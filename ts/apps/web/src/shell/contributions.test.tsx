// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { createRootRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { createMemoryEntryHistory } from "#/shell/router-entry-history";
import {
  PrimaryRouteControls,
  RouteControlsOutlet,
  RouteControlsProvider,
  useRouteControlPresence,
} from "../navigation/route-controls";
import { setRuntimeTraceSink, type RuntimeTraceEvent } from "@pe/runtime/trace-port";
import {
  attachLeaseChild,
  createContributionRegistry,
  PaneActions,
  PaneActionSlots,
  usePaneActionSlot,
  type BandAction,
  type ContributionLease,
  type RoutePublication,
} from "./contributions";
import {
  acquireRouteContribution,
  leasedRouteAt,
  retireRouteContribution,
  type RouteContribution,
} from "./builtin-contributions";
import { routeRegistry } from "../route/registry";
import { publicRoutes } from "../route/route-discovery";

afterEach(cleanup);

const declaration = () => ({});

function publish(lease: ContributionLease, withdraw = vi.fn()) {
  lease.loaded();
  expect(lease.publish(() => withdraw)).toBe(true);
  return withdraw;
}

test("initial disposal: retire withdraws once, settles retired, and disposes", async () => {
  const registry = createContributionRegistry();
  const lease = registry.acquire("tool", declaration());
  const withdraw = publish(lease);
  const active: RoutePublication = lease.publication();
  expect(active).toEqual({ key: "tool", generation: 1, state: "active", verdict: "none" });
  expect(registry.executable("tool")).toBe(lease);
  lease.retire();
  expect(withdraw).toHaveBeenCalledTimes(1);
  expect(lease.state()).toBe("unloading");
  expect(lease.verdict()).toBe("retired");
  expect(registry.executable("tool")).toBeNull();
  await lease.whenDisposed;
  expect(lease.state()).toBe("disposed");
  // Duplicate retire and late cleanup cannot re-settle or rewrite the verdict.
  lease.retire();
  lease.retireAgain();
  lease.lateCleanup();
  expect(withdraw).toHaveBeenCalledTimes(1);
  expect(lease.verdict()).toBe("retired");
  expect(lease.state()).toBe("disposed");
});

test("stale action refs are refused after retire and never execute", async () => {
  const registry = createContributionRegistry();
  const lease = registry.acquire("tool", declaration());
  publish(lease);
  const run = vi.fn();
  const ref: BandAction = lease.action("go", run)!;
  expect(lease.dispatch(ref)).toBe(true);
  expect(run).toHaveBeenCalledTimes(1);
  lease.retire();
  expect(lease.dispatch(ref)).toBe(false);
  await lease.whenDisposed;
  expect(lease.dispatch(ref)).toBe(false);
  expect(run).toHaveBeenCalledTimes(1);
});

test("replacement may activate over an unloading predecessor, never over an active one", async () => {
  const registry = createContributionRegistry();
  const first = registry.acquire("tool", declaration());
  publish(first);
  const second = registry.acquire("tool", declaration());
  second.loaded();
  expect(second.publish(() => () => {})).toBe(false);
  first.retire();
  expect(first.state()).toBe("unloading");
  // Generation-fenced handoff: the withdrawn predecessor is still unloading.
  expect(second.publish(() => () => {})).toBe(true);
  expect(second.state()).toBe("active");
  expect(first.state()).toBe("unloading");
  await first.whenDisposed;
  expect(second.state()).toBe("active");
});

test("late cleanup of the old lease cannot clobber the replacement's outlets", async () => {
  const registry = createContributionRegistry();
  const first = registry.acquire("tool", declaration());
  publish(first);
  first.attachChild("header");
  const staleRef = first.action("go", vi.fn())!;
  first.retire();
  const second = registry.acquire("tool", declaration());
  publish(second);
  second.attachChild("header");
  const run = vi.fn();
  const liveRef = second.action("go", run)!;
  await first.whenDisposed;
  first.lateCleanup();
  first.retireAgain();
  expect(second.state()).toBe("active");
  expect(second.ownsChildOutlet("header")).toBe(true);
  expect(second.dispatch(liveRef)).toBe(true);
  expect(run).toHaveBeenCalledTimes(1);
  expect(first.dispatch(staleRef)).toBe(false);
  expect(registry.executable("tool")).toBe(second);
});

test("detach clears the child outlet in the same step", () => {
  const registry = createContributionRegistry();
  const lease = registry.acquire("tool", declaration());
  publish(lease);
  expect(lease.attachChild("portal")).toBe(true);
  expect(lease.ownsChildOutlet("portal")).toBe(true);
  lease.detachChild("portal");
  expect(lease.hasChild("portal")).toBe(false);
  expect(lease.ownsChildOutlet("portal")).toBe(false);
});

test("retire and load failure collapse children recursively; late attach is refused", async () => {
  const registry = createContributionRegistry();
  const lease = registry.acquire("tool", declaration());
  const cleaned = vi.fn();
  lease.loaded();
  lease.attachChild("options", cleaned);
  lease.publish(() => () => {});
  expect(lease.ownsChildOutlet("options")).toBe(true);
  lease.retire();
  expect(cleaned).toHaveBeenCalledTimes(1);
  expect(lease.hasChild("options")).toBe(false);
  expect(lease.attachChild("late")).toBe(false);
  await lease.whenDisposed;

  const failed = registry.acquire("tool", declaration());
  const failedCleaned = vi.fn();
  expect(failed.attachChild("options", failedCleaned)).toBe(true);
  failed.fail();
  expect(failed.state()).toBe("failed");
  expect(failed.verdict()).toBe("failed");
  expect(failedCleaned).toHaveBeenCalledTimes(1);
  expect(failed.hasChild("options")).toBe(false);
  failed.retire();
  expect(failed.verdict()).toBe("failed");
  await failed.whenDisposed;
});

test("a late load completion after retire cannot publish or resurrect the lease", async () => {
  const registry = createContributionRegistry();
  const lease = registry.acquire("tool", declaration());
  lease.retire();
  lease.loaded();
  expect(lease.publish(() => () => {})).toBe(false);
  await lease.whenDisposed;
  expect(lease.state()).toBe("disposed");
  lease.loaded();
  expect(lease.state()).toBe("disposed");
  expect(registry.executable("tool")).toBeNull();
});

test("a withdrawn route is not executable through the leased lookup or discovery", async () => {
  const home: RouteContribution = routeRegistry.home!;
  const lease = acquireRouteContribution(home);
  expect(leasedRouteAt("/")).toBe(home);
  expect(publicRoutes.typed("home")).not.toBeNull();
  retireRouteContribution("home");
  expect(leasedRouteAt("/")).toBeUndefined();
  expect(publicRoutes.typed("home")).toBeNull();
  await lease.whenDisposed;
  expect(leasedRouteAt("/")).toBeUndefined();
});

test("pane action slot detaches its outlet node when the pane header goes away", () => {
  function Harness({ showSlot }: { showSlot: boolean }) {
    const slot = usePaneActionSlot();
    return (
      <div>
        {showSlot ? <header>{slot("pane")}</header> : null}
        <PaneActions pane="pane">
          <span>Go to</span>
        </PaneActions>
      </div>
    );
  }
  const view = render(
    <PaneActionSlots>
      <Harness showSlot={true} />
    </PaneActionSlots>,
  );
  expect(screen.getByText("Go to")).toBeTruthy();
  view.rerender(
    <PaneActionSlots>
      <Harness showSlot={false} />
    </PaneActionSlots>,
  );
  expect(screen.queryByText("Go to")).toBeNull();
});

test("producer claims attached to a route lease collapse when the route retires", async () => {
  const lease = acquireRouteContribution(routeRegistry.settings!);
  const cleaned = vi.fn();
  const detach = attachLeaseChild("settings", "options:probe", cleaned);
  expect(detach).not.toBeNull();
  retireRouteContribution("settings");
  expect(cleaned).toHaveBeenCalledTimes(1);
  detach?.();
  expect(cleaned).toHaveBeenCalledTimes(1);
  expect(attachLeaseChild("settings", "options:late", vi.fn())).toBeNull();
  await lease.whenDisposed;
});

test("retiring a route releases its mounted primary-controls claim axis-wide", async () => {
  const lease = acquireRouteContribution(routeRegistry.home!);
  function Presence() {
    return <output>{useRouteControlPresence("controls") ? "claimed" : "released"}</output>;
  }
  const root = createRootRoute({
    component: () => (
      <RouteControlsProvider>
        <RouteControlsOutlet />
        <PrimaryRouteControls route="home">
          <span>Probe control</span>
        </PrimaryRouteControls>
        <Presence />
      </RouteControlsProvider>
    ),
  });
  const router = createRouter({ routeTree: root, history: createMemoryEntryHistory() });
  await router.load();
  render(<RouterProvider router={router} />);
  expect(await screen.findByText("claimed")).toBeTruthy();
  act(() => retireRouteContribution("home"));
  expect(await screen.findByText("released")).toBeTruthy();
  await lease.whenDisposed;
});

test("nested publish inside the producer cannot leave two active generations", () => {
  const registry = createContributionRegistry();
  const first = registry.acquire("tool", declaration());
  const second = registry.acquire("tool", declaration());
  first.loaded();
  second.loaded();
  let nestedSame: boolean | undefined;
  let nestedOther: boolean | undefined;
  let stateDuringProduce: string | undefined;
  const published = first.publish(() => {
    stateDuringProduce = first.state();
    nestedSame = first.publish(() => () => {});
    nestedOther = second.publish(() => () => {});
    return () => {};
  });
  expect(published).toBe(true);
  expect(stateDuringProduce).toBe("active");
  expect(nestedSame).toBe(false);
  expect(nestedOther).toBe(false);
  expect(registry.executable("tool")).toBe(first);
  expect(second.state()).toBe("loading");
});

test("re-entrant retire from inside cleanups never runs withdrawal or child cleanup twice", async () => {
  const registry = createContributionRegistry();
  const lease = registry.acquire("tool", declaration());
  const cleaned = vi.fn(() => lease.retire());
  const withdraw = vi.fn(() => lease.retire());
  publish(lease, withdraw);
  lease.attachChild("kid", cleaned);
  lease.retire();
  expect(withdraw).toHaveBeenCalledTimes(1);
  expect(cleaned).toHaveBeenCalledTimes(1);
  expect(lease.state()).toBe("unloading");
  await lease.whenDisposed;
  expect(withdraw).toHaveBeenCalledTimes(1);
  expect(cleaned).toHaveBeenCalledTimes(1);
});

test("retiring a route clears its pane-header portal while the provider stays mounted", async () => {
  const lease = acquireRouteContribution(routeRegistry.ops!);
  function Harness() {
    const slot = usePaneActionSlot();
    return (
      <div>
        <header>{slot("pane")}</header>
        <PaneActions pane="pane">
          <span>Header action</span>
        </PaneActions>
      </div>
    );
  }
  render(
    <PaneActionSlots route="ops">
      <Harness />
    </PaneActionSlots>,
  );
  expect(screen.getByText("Header action")).toBeTruthy();
  act(() => retireRouteContribution("ops"));
  expect(screen.queryByText("Header action")).toBeNull();
  await lease.whenDisposed;
});

test("trace capture: the replacement-overlap sequence ContributionLease must accept", async () => {
  const events: RuntimeTraceEvent[] = [];
  const restore = setRuntimeTraceSink((event) => events.push(event));
  try {
    const registry = createContributionRegistry();
    const shared = declaration();
    const first = registry.acquire("tool", shared);
    first.loaded();
    first.attachChild("header");
    first.publish(() => () => {});
    const ref = first.action("go", () => {})!;
    first.dispatch(ref);
    first.retire();
    const second = registry.acquire("tool", shared);
    second.loaded();
    second.publish(() => () => {});
    const ref2 = second.action("go", () => {})!;
    second.dispatch(ref2);
    await first.whenDisposed;
    first.lateCleanup();
    first.retireAgain();
    second.retire();
    await second.whenDisposed;
  } finally {
    restore();
  }
  const sequence = events
    .filter((event) => event.kind === "contribution-lease")
    .map((event) => `${event.action}:${event.generation}`);
  expect(sequence).toEqual([
    "acquire:1",
    "complete-load:1",
    "attach:1",
    "publish:1",
    "dispatch:1",
    "retire:1",
    "acquire:2",
    "complete-load:2",
    "publish:2",
    "dispatch:2",
    "teardown:1",
    "finish-unload:1",
    "late-cleanup:1",
    "retire-again:1",
    "retire:2",
    "teardown:2",
    "finish-unload:2",
  ]);
});

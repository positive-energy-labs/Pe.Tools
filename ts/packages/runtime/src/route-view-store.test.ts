import { describe, expect, it, vi } from "vite-plus/test";
import type { RouteViewMount } from "@pe/agent-contracts";
import { ViewDeliveryBroker } from "./route-view-store.ts";

const view = (instance: string, thread = "t"): RouteViewMount => ({
  route: "families",
  thread,
  instance,
  surface: "chat",
  page: { readId: JSON.stringify("") },
  context: {
    stage: "history",
    readingId: "read-1",
    document: { session: "s", openId: "o" },
    work: { route: "families", binding: "host", target: null },
  },
  facts: { counts: { families: 2, types: 3, parameters: 4 }, ruleHelp: [] },
});
const id1 = "00000000-0000-4000-8000-000000000001";
const id2 = "00000000-0000-4000-8000-000000000002";

type Mounted = ReturnType<ViewDeliveryBroker["mount"]>;
const publish = (store: ViewDeliveryBroker, mount: Mounted, updates: Partial<RouteViewMount>) => {
  const { revision: _revision, ...snapshot } = mount;
  return store.publish({ ...snapshot, ...updates });
};

describe("mounted route views", () => {
  it.each([1, 42, 314159])("refuses traffic from previous mounts (seed %i)", (seed) => {
    const store = new ViewDeliveryBroker();
    const base = view(id1);
    let previous = store.mount(base);
    for (let step = 0; step < 16; step++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const next = store.mount({ ...base, page: { readId: JSON.stringify(String(seed)) } });
      expect(next.mountEpoch).not.toBe(previous.mountEpoch);
      expect(publish(store, previous, {})).toMatchObject({ ok: false });
      expect(store.remove(base.route, id1, previous.mountEpoch)).toBe(false);
      expect(store.mounts.select("t", base.route, id1)).toEqual(next);
      previous = next;
    }
  });

  it("selects by route, thread and instance and reports ambiguity", () => {
    const store = new ViewDeliveryBroker();
    const first = store.mount(view(id1));
    const second = store.mount(view(id2));
    expect(store.mounts.select("t", "families")).toMatchObject({
      ok: false,
      instances: [id1, id2],
    });
    expect(store.mounts.select("t", "families", id1)).toEqual(first);
    expect(store.mounts.select("t", "duct-systems")).toMatchObject({ ok: false });
    const next = store.mount(view(id1, "new-thread"));
    expect(store.mounts.select("t", "families", id1)).toBeNull();
    expect(store.mounts.select("t", "families")).toEqual(second);
    expect(store.remove(next.route, next.instance, next.mountEpoch)).toBe(true);
    expect(store.mounts.select("new-thread", "families", id1)).toBeNull();
  });

  it("revises changed readings and expires mounts", () => {
    vi.useFakeTimers();
    try {
      const store = new ViewDeliveryBroker();
      const first = store.mount(view(id1));
      expect(publish(store, first, {})).toEqual(first);
      const changed = publish(store, first, {
        context: { ...first.context, readingId: "read-2" },
        page: { readId: JSON.stringify("filled") },
      });
      expect(changed).toMatchObject({ revision: first.revision + 1 });
      expect(store.mounts.select("t", "families", id1)).toEqual(changed);
      vi.advanceTimersByTime(15_000);
      expect(store.mounts.select("t", "families", id1)).toBeNull();
      expect(publish(store, first, {})).toMatchObject({ ok: false, expired: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports agent-settable fields and notifies subscribers when a Place opens", () => {
    const field = {
      role: "pose",
      schema: "pose",
      codec: "json",
      url: "replace",
      share: true,
    } as const;
    const fields = {
      fan: { ...field, agent: "set" },
      viewport: { ...field, agent: "read" },
    } as const;
    const store = new ViewDeliveryBroker(() => [
      { key: "acme-fans", title: "Acme fans", address: "/tool/acme-fans", fields },
      {
        key: "acme-quiet",
        title: "Acme quiet",
        address: "/tool/acme-quiet",
        fields: { fan: { ...field, agent: "none" } },
      },
    ]);
    expect(store.leasesView("families")).toBe(true);
    expect(store.settable("acme-fans")).toEqual(["fan"]);
    expect(store.settable("acme-quiet")).toBeNull();
    expect(store.settable("acme-unregistered")).toBeNull();

    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    store.opened("families", "t", id1, "tutorial");
    unsubscribe();
    store.opened("families", "t", id2);
    expect(listener).toHaveBeenCalledExactlyOnceWith({
      type: "route-view-open",
      route: "families",
      thread: "t",
      place: id1,
      facing: "tutorial",
    });
  });
});

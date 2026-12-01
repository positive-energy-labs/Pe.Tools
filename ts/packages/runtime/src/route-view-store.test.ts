import { describe, expect, it, vi } from "vite-plus/test";
import { oneName, routeAddress } from "@pe/agent-contracts";
import type { RouteViewMount, RouteViewOpenIntent } from "@pe/agent-contracts";
import { ViewDeliveryBroker } from "./route-view-store.ts";

const wire = (value: string) => JSON.stringify(value);
const counts = { families: 2, types: 3, parameters: 4 };
const view = (instance: string, thread = "t"): RouteViewMount => ({
  route: "families",
  thread,
  instance,
  surface: "chat",
  page: { readId: wire("") },
  context: {
    stage: "history",
    readingId: "read-1",
    document: { session: "s", openId: "o" },
    work: { route: "families", binding: "host", target: null },
  },
  facts: { counts, ruleHelp: [] },
});
const ducts = (instance: string): RouteViewMount => ({
  route: "duct-systems",
  thread: "t",
  instance,
  surface: "route",
  page: routeAddress("duct-systems").agent.write(routeAddress("duct-systems").defaults),
  context: { document: { session: "s", openId: "o" } },
  facts: { systems: [{ name: "Supply 1" }] },
});
const id1 = "00000000-0000-4000-8000-000000000001";
const id2 = "00000000-0000-4000-8000-000000000002";

type Mounted = ReturnType<ViewDeliveryBroker["mount"]>;
const set = (
  store: ViewDeliveryBroker,
  route: string,
  mount: Mounted,
  patch: Record<string, string>,
) => {
  const { thread, instance, mountEpoch, revision } = mount;
  return store.set(route, { thread, instance, mountEpoch, revision, patch });
};
const publish = (store: ViewDeliveryBroker, mount: Mounted, updates: Partial<RouteViewMount>) => {
  const { revision: _revision, ...snapshot } = mount;
  return store.publish({ ...snapshot, ...updates });
};

describe("mounted route view custody", () => {
  it("refuses a second set while the same mount has a pending command", async () => {
    const broker = new ViewDeliveryBroker();
    const mount = broker.mount(view(id1));
    const patch = { readId: wire("next") };
    const first = set(broker, mount.route, mount, patch);
    const second = set(broker, mount.route, mount, patch);
    const outcome = await Promise.race([second, Promise.resolve("still pending")]);
    broker.remove(mount.route, mount.instance, mount.mountEpoch);
    expect(outcome).toEqual({ ok: false, error: "view command already pending" });
    await expect(first).resolves.toMatchObject({ outcome: "stale" });
  });

  it.each([1, 42, 314159])("refuses traffic from previous mounts (seed %i)", async (seed) => {
    const broker = new ViewDeliveryBroker();
    const base = view(id1);
    let previous = broker.mount(base);
    for (let step = 0; step < 16; step++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const page = { readId: wire(String(seed)) };
      const patch = step % 2 ? page : { readId: "invalid JSON" };
      const next = broker.mount({ ...base, page });
      expect(next.mountEpoch).not.toBe(previous.mountEpoch);
      const staleSet = () => set(broker, base.route, previous, patch);
      if (seed & 1) await expect(staleSet()).resolves.toMatchObject({ ok: false });
      const intents: string[] = [];
      const unsubscribe = broker.subscribe((event) => intents.push(event.commandId));
      const result = set(broker, base.route, next, patch);
      await Promise.resolve();
      expect(intents).toHaveLength(1);
      const ack = {
        ...next,
        commandId: intents[0] ?? "",
        outcome: "rendered" as const,
      };
      expect(broker.ack(base.route, { ...ack, mountEpoch: previous.mountEpoch }).ok).toBe(false);
      expect(publish(broker, previous, {})).toMatchObject({ ok: false });
      expect(broker.remove(base.route, id1, previous.mountEpoch)).toBe(false);
      if (!(seed & 1)) await expect(staleSet()).resolves.toMatchObject({ ok: false });
      expect(broker.mounts.select("t", base.route, id1)).toEqual(next);
      expect(broker.ack(base.route, ack).ok).toBe(true);
      expect(broker.ack(base.route, ack).ok).toBe(false);
      await expect(result).resolves.toMatchObject({ ok: true, page });
      unsubscribe();
      previous = next;
    }
  });

  it("fences an admitted route by agent policy and forwards its codec text undecoded", async () => {
    const fields = {
      fan: { role: "subject", agent: "set" },
      viewport: { role: "pose", agent: "read" },
    } as never;
    const store = new ViewDeliveryBroker(() => [
      { key: "duct-systems", title: "Ducts", address: "/duct-systems", fields },
    ]);
    const lease = store.mount({ ...ducts(id1), page: { fan: "", viewport: "" } });
    expect(await set(store, "duct-systems", lease, { viewport: "{}" })).toMatchObject({
      ok: false,
      error: expect.stringContaining("may not set"),
    });
    let patch: unknown;
    store.subscribe((value) => {
      if (value.type === "route-view-intent") patch = value.patch;
    });
    // Admitted JSON codec text that no legacy ducts codec reads; the owner decodes and settles it.
    const text = JSON.stringify({ kind: "ids", ids: [4] });
    void set(store, "duct-systems", lease, { fan: text });
    await Promise.resolve();
    expect(patch).toEqual({ fan: text });
    store.remove(lease.route, lease.instance, lease.mountEpoch);
  });

  it("leases only a builtin agent address or a registered opt-in Pod, through the owner codec", async () => {
    const pod = { fan: { role: "subject", agent: "set" } } as never;
    const silent = { fan: { role: "subject", agent: "none" } } as never;
    const registered = [
      { key: "acme-fans", title: "Acme fans", address: "/tool/acme-fans", fields: pod },
      { key: "acme-quiet", title: "Acme quiet", address: "/tool/acme-quiet", fields: silent },
    ];
    const store = new ViewDeliveryBroker(() => registered);
    expect(store.leasesView("families")).toBe(true);
    expect(store.leasesView("acme-unregistered")).toBe(false);
    expect(store.leasesView("acme-quiet")).toBe(false);
    expect(store.leasesView("acme-fans")).toBe(true);
    expect(store.open("acme-quiet", { thread: "t" }).ok).toBe(false);
    const lease = store.mount({ ...ducts(id1), route: "acme-fans", page: { fan: "" } });
    let intent: { commandId: string; patch: unknown } | undefined;
    store.subscribe((value) => {
      if (value.type === "route-view-intent") intent = value;
    });
    const text = JSON.stringify({ kind: "ids", ids: [7] });
    const result = set(store, "acme-fans", lease, { fan: text });
    await Promise.resolve();
    expect(intent?.patch).toEqual({ fan: text });
    publish(store, lease, { page: { fan: wire("normalized") } });
    store.ack("acme-fans", {
      outcome: "rendered",
      instance: id1,
      commandId: intent!.commandId,
      revision: lease.revision,
      mountEpoch: lease.mountEpoch,
      page: { fan: wire("normalized") },
      facts: ducts(id1).facts,
    });
    expect(await result).toMatchObject({ ok: true });
    registered.length = 0;
    await expect(set(store, "acme-fans", lease, { fan: text })).resolves.toMatchObject({
      ok: false,
    });
  });

  it("opens a builtin on its target and subject in one link; a Pod or a bad subject is refused", () => {
    const store = new ViewDeliveryBroker(() => [
      {
        key: "acme-fans",
        title: "Acme fans",
        address: "/tool/acme-fans",
        fields: {
          fan: { role: "subject", agent: "set" },
        } as never,
      },
    ]);
    const intents: RouteViewOpenIntent[] = [];
    store.subscribe((value) => {
      if (value.type === "route-view-open") intents.push(value);
    });
    const page = routeAddress("page");
    const subject = page.agent.write({ page: oneName("report") });
    expect(store.open("page", { thread: "t", target: "chadds", subject })).toMatchObject({
      ok: true,
    });
    expect(intents[0]).toHaveProperty("subject", true);
    expect(
      page.read(Object.fromEntries(new URL(intents[0]!.link, "http://x").searchParams)),
    ).toMatchObject({
      page: { page: oneName("report") },
      carry: { target: "chadds" },
    });
    expect(store.open("page", { thread: "t", target: "chadds" })).toMatchObject({ ok: true });
    expect(intents).toHaveLength(2);
    expect(intents[1]).not.toHaveProperty("subject");
    for (const [route, bad] of [
      ["page", { page: "not json" }],
      ["page", { nope: "x" }],
      ["acme-fans", { fan: JSON.stringify({ kind: "ids", ids: [7] }) }],
    ] as const)
      expect(store.open(route, { thread: "t", subject: bad }), route).toMatchObject({ ok: false });
    expect(intents).toHaveLength(2);
  });

  it("refuses ambiguity and only acknowledges the rendered patch on the exact context", async () => {
    const store = new ViewDeliveryBroker();
    const first = store.mount(view(id1));
    store.mount(view(id2));
    expect(store.mounts.select("t", "families")).toMatchObject({
      ok: false,
      instances: [id1, id2],
    });
    let intent: { commandId: string } | undefined;
    store.subscribe((value) => {
      intent = value;
    });
    const result = set(store, "families", first, { readId: wire("blank") });
    await Promise.resolve();
    const ack = (instance: string, readId: string) =>
      store.ack("families", {
        outcome: "rendered",
        instance,
        commandId: intent!.commandId,
        revision: first.revision,
        mountEpoch: first.mountEpoch,
        page: { readId: wire(readId) },
        facts: first.facts,
      }).ok;
    expect(ack(id2, "blank")).toBe(false);
    publish(store, first, { page: { readId: wire("blank") } });
    expect(ack(id1, "blank")).toBe(true);
    await expect(result).resolves.toMatchObject({ ok: true, page: { readId: wire("blank") } });
    const next = store.mounts.select("t", "families", id1)!;
    expect("revision" in next && next.revision).toBeGreaterThan(first.revision);
  });

  it("settles a correlated rendered mismatch immediately and keeps the other instance pending", async () => {
    vi.useFakeTimers();
    try {
      const store = new ViewDeliveryBroker();
      const first = store.mount(view(id1));
      const second = store.mount(view(id2));
      const commands = new Map<string, string>();
      store.subscribe((intent) => {
        if (intent.type === "route-view-intent") commands.set(intent.instance, intent.commandId);
      });
      const page = { readId: wire("blank") };
      const firstSettled = vi.fn();
      const secondSettled = vi.fn();
      void set(store, "families", first, page).then(firstSettled);
      const secondResult = set(store, "families", second, page);
      void secondResult.then(secondSettled);
      await Promise.resolve();
      const ack = (lease: typeof first) =>
        store.ack("families", {
          outcome: "rendered",
          instance: lease.instance,
          commandId: commands.get(lease.instance)!,
          revision: lease.revision,
          mountEpoch: lease.mountEpoch,
          page,
          facts: lease.facts,
        });

      // The rendered ack correlates, but the publication carries different facts.
      const moved = {
        ...view(id1),
        page,
        facts: { counts: { ...counts, families: 3 }, ruleHelp: [] },
      };
      const current = publish(store, first, moved);
      expect(ack(first).ok).toBe(false);
      await vi.advanceTimersByTimeAsync(0);
      expect(firstSettled).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ ok: false, outcome: "stale", view: current }),
      );
      expect(secondSettled).not.toHaveBeenCalled();
      expect(ack(first).ok).toBe(false);

      publish(store, second, { page });
      expect(ack(second).ok).toBe(true);
      await expect(secondResult).resolves.toMatchObject({ ok: true, outcome: "rendered", page });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps one lease per route and refuses keys the lease does not offer", async () => {
    const store = new ViewDeliveryBroker();
    const lease = store.mount(ducts(id1));
    expect(store.mounts.select("t", "families")).toMatchObject({ ok: false });
    await expect(set(store, "duct-systems", lease, { query: "x" })).resolves.toMatchObject({
      ok: false,
    });
    await expect(set(store, "duct-systems", lease, {})).resolves.toMatchObject({
      ok: false,
    });
    let commandId = "";
    store.subscribe((intent) => {
      commandId = intent.commandId;
    });
    const system = JSON.stringify({ kind: "ids", ids: ["system-name:Supply 1"] });
    const page = { ...ducts(id1).page, system };
    const result = set(store, "duct-systems", lease, { system });
    await Promise.resolve();
    publish(store, lease, { page });
    expect(
      store.ack("duct-systems", {
        outcome: "rendered",
        instance: id1,
        commandId,
        revision: lease.revision,
        mountEpoch: lease.mountEpoch,
        page,
        facts: lease.facts,
      }).ok,
    ).toBe(true);
    await expect(result).resolves.toMatchObject({ ok: true });
  });

  it("refuses a changed reading and retires an expired lease", async () => {
    vi.useFakeTimers();
    try {
      const store = new ViewDeliveryBroker();
      const first = store.mount(view(id1));
      let commandId = "";
      store.subscribe((intent) => {
        commandId = intent.commandId;
      });
      const result = set(store, "families", first, { readId: wire("filled") });
      await Promise.resolve();
      publish(store, first, {
        context: { ...view(id1).context, readingId: "read-2" },
        page: { readId: wire("filled") },
      });
      expect(
        store.ack("families", {
          outcome: "rendered",
          instance: id1,
          commandId,
          revision: first.revision,
          mountEpoch: first.mountEpoch,
          page: { readId: wire("filled") },
          facts: first.facts,
        }).ok,
      ).toBe(false);
      await expect(result).resolves.toMatchObject({ ok: false, outcome: "stale" });
      const current = store.mounts.select("t", "families", id1);
      if (!current || "ok" in current) throw Error("Expected a current mount");
      const unanswered = set(store, "families", current, { readId: wire("blank") });
      await vi.advanceTimersByTimeAsync(8_000);
      await expect(unanswered).resolves.toMatchObject({ ok: false, outcome: "unacknowledged" });
      await vi.advanceTimersByTimeAsync(7_000);
      expect(store.mounts.select("t", "families", id1)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not carry a pane command across thread or visibility changes", async () => {
    vi.useFakeTimers();
    try {
      const store = new ViewDeliveryBroker();
      const first = store.mount(view(id1, "old-thread"));
      let commandId = "";
      store.subscribe((intent) => {
        commandId = intent.commandId;
      });
      const result = set(store, "families", first, {
        readId: wire("blank"),
      });
      await Promise.resolve();
      const next = store.mount({ ...view(id1, "new-thread"), page: { readId: wire("blank") } });
      expect(store.mounts.select("old-thread", "families", id1)).toBeNull();
      expect(
        store.ack("families", {
          outcome: "rendered",
          instance: id1,
          commandId,
          revision: first.revision,
          mountEpoch: first.mountEpoch,
          page: { readId: wire("blank") },
          facts: first.facts,
        }).ok,
      ).toBe(false);
      store.remove(next.route, next.instance, next.mountEpoch);
      await expect(result).resolves.toMatchObject({ ok: false, outcome: "stale" });
      expect(store.mounts.select("new-thread", "families", id1)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

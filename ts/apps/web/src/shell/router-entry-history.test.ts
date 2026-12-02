// @vitest-environment jsdom
import { expect, test, vi } from "vite-plus/test";
import { createRouterEntryHistory, repairAddress } from "@pe/web-kernel/shell/browser-address";
import { captureVisit, commitAddress } from "#/route/address-transport";
import { createRootRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { act, render } from "@testing-library/react";
import { createElement } from "react";

test("a router canonicalization queued during a push cannot bring back the previous address", async () => {
  window.history.replaceState({}, "", "/?q=raw");
  const history = createRouterEntryHistory();
  const held = Promise.withResolvers<boolean>();
  const unblock = history.block({
    blockerFn: ({ action }) => (action === "PUSH" ? held.promise : false),
  });
  const router = createRouter({
    history,
    routeTree: createRootRoute({
      validateSearch: (search) => ("q" in search ? { q: "canonical" } : {}),
    }),
  });
  history.push("/?thread=person");
  const replace = vi.spyOn(history, "replace");
  const view = render(createElement(RouterProvider, { router }));
  try {
    await vi.waitFor(() =>
      expect(replace).toHaveBeenCalledWith("/?q=canonical", expect.anything(), expect.anything()),
    );
    await act(async () => held.resolve(false));
    expect(window.location.search).toBe("?thread=person");
  } finally {
    held.resolve(false);
    view.unmount();
    replace.mockRestore();
    unblock();
    history.destroy();
  }
});

test("destroy cancels held and waiting writes before a new adapter takes over", async () => {
  const history = createRouterEntryHistory();
  const held = Promise.withResolvers<boolean>();
  history.block({ blockerFn: () => held.promise });
  history.push("/?thread=held");
  history.replace("/?thread=waiting");
  history.destroy();
  const next = createRouterEntryHistory();
  try {
    next.push("/?thread=new");
    held.resolve(false);
    await held.promise;
    await Promise.resolve();
    expect(window.location.search).toBe("?thread=new");
  } finally {
    next.destroy();
  }
});

test("a throwing queued repair is logged once and the next write lands", async () => {
  const history = createRouterEntryHistory();
  const held = Promise.withResolvers<boolean>();
  const unblock = history.block({ blockerFn: () => held.promise });
  const failure = Error("repair failed");
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    history.push("/?thread=refused");
    repairAddress(history, () => {
      throw failure;
    });
    history.push("/?thread=next", {}, { ignoreBlocker: true });
    held.resolve(true);
    await vi.waitFor(() => expect(window.location.search).toBe("?thread=next"));
    expect(logged).toHaveBeenCalledExactlyOnceWith("Queued browser address change failed", failure);
  } finally {
    held.resolve(true);
    unblock();
    logged.mockRestore();
    history.destroy();
  }
});

test("a blocked repair cannot replace the address where a pending push landed", async () => {
  window.history.replaceState({ __TSR_index: 0 }, "", "/?thread=U&place=closed");
  const history = createRouterEntryHistory();
  const router = createRouter({ routeTree: createRootRoute(), history });
  await router.load();
  const push = Promise.withResolvers<boolean>();
  const repair = Promise.withResolvers<boolean>();
  const entered = Promise.withResolvers<void>();
  const unblock = history.block({
    blockerFn: ({ action }) => {
      if (action === "REPLACE") return repair.promise;
      entered.resolve();
      return push.promise;
    },
  });
  try {
    void commitAddress(captureVisit(history), router, "/", new URLSearchParams("thread=person"));
    await entered.promise;
    const draft = vi.fn(() => ({ href: "/?thread=U", state: {} }));
    repairAddress(history, draft);
    push.resolve(false);
    await vi.waitFor(() => expect(history.location.href).toBe("/?thread=person"));
    repair.resolve(false);
    await repair.promise;
    expect(window.location.search).toBe("?thread=person");
    expect(draft).not.toHaveBeenCalled();
  } finally {
    push.resolve(false);
    repair.resolve(false);
    unblock();
    history.destroy();
  }
});

test.each([
  ["back", false],
  ["back", true],
  ["forward", false],
  ["forward", true],
] as const)(
  "a held address write cannot overtake native %s (replace: %s)",
  async (direction, replace) => {
    window.history.replaceState({ __TSR_index: 0 }, "", "/?thread=T");
    const history = createRouterEntryHistory();
    history.push("/?thread=U", {}, { ignoreBlocker: true });
    if (direction === "forward") {
      window.history.back();
      await vi.waitFor(() => expect(history.location.href).toBe("/?thread=T"));
    }
    const destination = direction === "back" ? "T" : "U";
    const router = createRouter({ routeTree: createRootRoute(), history });
    await router.load();
    const landings: string[] = [];
    history.subscribe(({ location }) => landings.push(location.href));
    const entered = Promise.withResolvers<void>();
    const held = Promise.withResolvers<boolean>();
    const unblock = history.block({
      enableBeforeUnload: false,
      blockerFn: ({ action }) => {
        if (action !== "PUSH" && action !== "REPLACE") return false;
        entered.resolve();
        return held.promise;
      },
    });
    try {
      void commitAddress(captureVisit(history), router, "/", new URLSearchParams("thread=late"), {
        replace,
      });
      await entered.promise;
      const visit = captureVisit(history);
      window.history[direction]();
      await vi.waitFor(() => expect(history.location.href).toBe(`/?thread=${destination}`));
      expect(visit.current()).toBe(false);
      held.resolve(false);
      await held.promise;
      expect(window.location.search).toBe(`?thread=${destination}`);
      history.replace("/?thread=after", {}, { ignoreBlocker: true });
      await vi.waitFor(() => expect(window.location.search).toBe("?thread=after"));
      expect(landings).toEqual([`/?thread=${destination}`, "/?thread=after"]);
    } finally {
      held.resolve(false);
      unblock();
      history.destroy();
    }
  },
);

test.each(["person's push", "router's replace"])(
  "a closed-Place repair keeps a queued %s only if it still applies, without a popstate",
  async (source) => {
    window.history.replaceState({ __TSR_index: 0 }, "", "/?thread=U");
    const history = createRouterEntryHistory();
    history.push("/?thread=U&place=closed", {}, { ignoreBlocker: true });
    const router = createRouter({ routeTree: createRootRoute(), history });
    await router.load();
    const entered = Promise.withResolvers<void>();
    const held = Promise.withResolvers<boolean>();
    const unblock = history.block({
      enableBeforeUnload: false,
      blockerFn: ({ action }) => {
        if (action !== "PUSH") return false;
        entered.resolve();
        return held.promise;
      },
    });
    const cleanup = new AbortController();
    const landings: string[] = [];
    history.subscribe(({ location }) => landings.push(location.href));
    try {
      const visit = captureVisit(history);
      void commitAddress(visit, router, "/", new URLSearchParams("thread=person"));
      await entered.promise;
      const draft = vi.fn((at: { search: string }) => ({
        href: "/?thread=" + new URLSearchParams(at.search).get("thread"),
        state: {},
        ignoreBlocker: true,
      }));
      repairAddress(history, draft);
      const moved = vi.fn();
      window.addEventListener("popstate", moved, { signal: cleanup.signal });
      expect(draft).not.toHaveBeenCalled();
      expect(history.location.href).toBe("/?thread=U&place=closed");
      const person = source === "person's push";
      if (person)
        void commitAddress(captureVisit(history), router, "/", new URLSearchParams("thread=next"), {
          ignoreBlocker: true,
        });
      else history.replace("/?thread=canonical&place=closed", {}, { ignoreBlocker: true });
      held.resolve(true);
      await vi.waitFor(() =>
        expect(window.location.search).toBe(person ? "?thread=next" : "?thread=U"),
      );
      expect(landings).toEqual(person ? ["/?thread=U", "/?thread=next"] : ["/?thread=U"]);
      expect(draft).toHaveBeenCalledWith(
        expect.objectContaining({ search: "?thread=U&place=closed" }),
      );
      expect(moved).not.toHaveBeenCalled();
    } finally {
      cleanup.abort();
      held.resolve(false);
      unblock();
      history.destroy();
    }
  },
);

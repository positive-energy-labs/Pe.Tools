// @vitest-environment jsdom
import { expect, test, vi } from "vite-plus/test";
import {
  createRouterEntryHistory,
  repairAddress,
  repairClosedPlace,
  requestAddress,
} from "@pe/web-kernel/shell/browser-address";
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

test.each(["same entry", "earlier entry"])(
  "native Back to the %s wins while a repair Back is queued",
  async (destination) => {
    window.history.replaceState({ __TSR_index: 0 }, "", "/?thread=U");
    const history = createRouterEntryHistory();
    history.push("/?thread=U&step=2", {}, { ignoreBlocker: true });
    history.push("/?thread=U&place=closed", {}, { ignoreBlocker: true });
    const router = createRouter({ routeTree: createRootRoute(), history });
    await router.load();
    const go = vi.spyOn(window.history, "go").mockImplementation(() => {});
    const held = Promise.withResolvers<boolean>();
    const entered = Promise.withResolvers<void>();
    const unblock = history.block({
      blockerFn: ({ action }) => {
        if (action !== "PUSH") return false;
        entered.resolve();
        return held.promise;
      },
    });
    try {
      void commitAddress(captureVisit(history), router, "/", new URLSearchParams("thread=person"));
      await entered.promise;
      repairClosedPlace(history, "closed", "back", () => ({ href: "/?thread=U", state: {} }));
      const same = destination === "same entry";
      const href = same ? "/?thread=U&step=2" : "/?thread=U";
      window.history.replaceState({ __TSR_index: same ? 1 : 0 }, "", href);
      window.dispatchEvent(new PopStateEvent("popstate"));
      held.resolve(false);
      await vi.waitFor(() => expect(history.location.href).toBe(href));
      await held.promise;
      expect(window.location.pathname + window.location.search).toBe(href);
      expect(go).not.toHaveBeenCalled();
    } finally {
      held.resolve(false);
      unblock();
      go.mockRestore();
      history.destroy();
    }
  },
);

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
    repairClosedPlace(history, "closed", "replace", draft);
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

test("a pending Back blocker cannot publish an older address after a new navigation", async () => {
  const history = createRouterEntryHistory();
  const held = Promise.withResolvers<boolean>();
  const entered = Promise.withResolvers<void>();
  const unblock = history.block({
    enableBeforeUnload: false,
    blockerFn: () => {
      entered.resolve();
      return held.promise;
    },
  });
  try {
    history.push("/pea?thread=T", {}, { ignoreBlocker: true });
    const original = captureVisit(history);
    window.history.replaceState({ __TSR_index: 0 }, "", "/pea?thread=U");
    window.dispatchEvent(new PopStateEvent("popstate"));
    await entered.promise;
    expect(original.current()).toBe(false);
    requestAddress(history, captureVisit(history), () =>
      history.push("/pea?thread=V", {}, { ignoreBlocker: true }),
    );
    held.resolve(false);
    await held.promise;
    expect(history.location.href).toBe("/pea?thread=V");
    expect(window.location.search).toBe("?thread=V");
  } finally {
    held.resolve(false);
    unblock();
    history.destroy();
  }
});

test.each([false, true])(
  "a held address write cannot overtake Back (replace: %s)",
  async (replace) => {
    window.history.replaceState({ __TSR_index: 0 }, "", "/?thread=T");
    const history = createRouterEntryHistory();
    history.push("/?thread=U", {}, { ignoreBlocker: true });
    const router = createRouter({ routeTree: createRootRoute(), history });
    await router.load();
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
      window.history.replaceState({ __TSR_index: 0 }, "", "/?thread=T");
      window.dispatchEvent(new PopStateEvent("popstate"));
      await Promise.resolve();
      held.resolve(false);
      await held.promise;
      expect(history.location.href).toBe("/?thread=T");
      expect(window.location.search).toBe("?thread=T");
    } finally {
      held.resolve(false);
      unblock();
      history.destroy();
    }
  },
);

test.each(["replace", "back"] as const)(
  "closed-Place %s runs after an earlier push is refused",
  async (repair) => {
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
    try {
      const visit = captureVisit(history);
      void commitAddress(visit, router, "/", new URLSearchParams("thread=person"));
      await entered.promise;
      const draft = vi.fn((at: { search: string }) => ({
        href: "/?thread=" + new URLSearchParams(at.search).get("thread"),
        state: {},
        ignoreBlocker: true,
      }));
      repairClosedPlace(history, "closed", repair, draft);
      expect(draft).not.toHaveBeenCalled();
      expect(history.location.href).toBe("/?thread=U&place=closed");
      held.resolve(true);
      await vi.waitFor(() => expect(history.location.href).toBe("/?thread=U"));
      expect(draft).toHaveBeenCalledWith(
        expect.objectContaining({ search: "?thread=U&place=closed" }),
      );
      expect(visit.current()).toBe(true);
    } finally {
      held.resolve(false);
      unblock();
      history.destroy();
    }
  },
);

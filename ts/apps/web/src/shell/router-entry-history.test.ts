// @vitest-environment jsdom
import { expect, test } from "vite-plus/test";
import {
  backFromClosedPlace,
  createRouterEntryHistory,
  requestAddress,
} from "./router-entry-history";
import { captureVisit, commitAddress, commitClosedPlaceAddress } from "#/route/address-transport";
import { createRootRoute, createRouter } from "@tanstack/react-router";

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

test.each(["replace", "back"])(
  "closed-Place %s preserves a person's push waiting on a blocker",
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
      if (repair === "replace") {
        void commitClosedPlaceAddress(router, "/", new URLSearchParams("thread=U"), {
          replace: true,
          ignoreBlocker: true,
        });
      } else {
        const popped = Promise.withResolvers<void>();
        window.addEventListener("popstate", () => popped.resolve(), { once: true });
        expect(backFromClosedPlace(history)).toBe(true);
        await popped.promise;
      }
      expect(history.location.href).toBe("/?thread=U");
      held.resolve(false);
      await held.promise;
      expect(history.location.href).toBe("/?thread=person");
      expect(window.location.search).toBe("?thread=person");
    } finally {
      held.resolve(false);
      unblock();
      history.destroy();
    }
  },
);

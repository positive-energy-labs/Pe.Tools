// @vitest-environment jsdom
import { expect, test } from "vite-plus/test";
import { createRouterEntryHistory } from "./router-entry-history";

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
    window.history.replaceState({ __TSR_index: 0 }, "", "/pea?thread=U");
    window.dispatchEvent(new PopStateEvent("popstate"));
    await entered.promise;
    history.push("/pea?thread=V", {}, { ignoreBlocker: true });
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

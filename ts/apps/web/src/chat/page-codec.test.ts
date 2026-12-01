import { patched, withView } from "#/shell/typed-address";
// @vitest-environment jsdom
import { testAdmission, withTestHistory } from "#/shell/route-address.test-support";
import { expect, test } from "vite-plus/test";
import { routeAddress, workFingerprintSchema } from "@pe/agent-contracts";
import { mountTypedRoute } from "../shell/typed-mount";
import { module } from "./route";

function mounted(search = new URLSearchParams()) {
  const mount = mountTypedRoute(
    module,
    {
      admission: testAdmission,
      address: withTestHistory({
        read: () => new URLSearchParams(search),
        patch: (fields) => {
          const next = patched(new URLSearchParams(search), fields);
          search = new URLSearchParams(next);
        },
        view: (view) => {
          const next = withView(new URLSearchParams(search), view);
          search = new URLSearchParams(next);
        },
        subscribe: () => () => {},
      }),
      target: null,
      fixture: "send",
      work: { address: null },
      custody: { current: () => true },
    },
    workFingerprintSchema.parse(`builtin-closure:${"a".repeat(64)}`),
  );
  return { mount, search: () => search };
}

test("a copied thread link keeps title sort written by the kernel Page", () => {
  const { mount, search } = mounted();
  try {
    mount.page.query({ threadSort: "title" });
    const address = routeAddress("chat");
    const { page, carry } = address.read(Object.fromEntries(search()));
    const copied = address.link(page, { ...carry, thread: "t1" });
    expect(new URL(copied, "https://pe.test").searchParams.get("threadSort")).toBe("title");
  } finally {
    mount.dispose();
  }
});

test("a malformed thread search reloads as the inspectable refused search", () => {
  const { mount } = mounted(new URLSearchParams({ threadSearch: "broken" }));
  try {
    expect(mount.page.read().threadSearch).toEqual({ v: 0, keywords: "broken", pills: [] });
  } finally {
    mount.dispose();
  }
});

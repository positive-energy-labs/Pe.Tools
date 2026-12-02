import { expect, test, vi } from "vite-plus/test";
import { createPluginsHandler } from "../src/plugins-handler.ts";
test("GET Pod inventory requests background discovery without action reconciliation", async () => {
  const statuses = [{ id: "pod:pipes", status: "active" }];
  const refresh = vi.fn(() => {
    throw Error("Read attempted lifecycle setup");
  });
  const requestRefresh = vi.fn();
  const requireReadableChoices = vi.fn(async () => ({}));
  const content = {
    lifecycle: {
      ready: Promise.resolve(),
      initialized: () => true,
      inventory: () => statuses,
      requireReadableChoices,
      refresh,
      requestRefresh,
    },
  } as unknown as Parameters<typeof createPluginsHandler>[0];
  const response = await createPluginsHandler(content)(new Request("http://localhost/pe/plugins"));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(statuses);
  expect(requireReadableChoices).toHaveBeenCalledOnce();
  expect(refresh).not.toHaveBeenCalled();
  expect(requestRefresh).toHaveBeenCalledOnce();
});

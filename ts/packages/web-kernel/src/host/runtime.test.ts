import { afterEach, expect, test, vi } from "vite-plus/test";

vi.mock("./build-stamp.ts", () => ({
  webBuildStamp: { build: "old-web" },
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test("a different host build reloads a stale page without readmission", async () => {
  vi.stubEnv("PE_RUNTIME_SERVICE", "host-test");
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-07T00:00:00Z"));
  const reload = vi.fn();
  vi.stubGlobal("window", { location: { href: "http://127.0.0.1/", reload } });
  const storage = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  });
  const createElement = vi.fn();
  vi.stubGlobal("document", { createElement });
  const refused = () =>
    Response.json(
      { refusal: { code: "context.missing" } },
      { status: 403, headers: { "x-pe-web-build": "current-web" } },
    );
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(refused())
    .mockImplementation(async () =>
      Response.json({}, { headers: { "x-pe-web-build": "current-web" } }),
    );
  vi.stubGlobal("fetch", fetch);
  const { hostFetch } = await import("./runtime.ts");

  expect((await hostFetch("/pe/reads/value", { method: "POST" })).status).toBe(403);
  expect(reload).toHaveBeenCalledTimes(1);
  expect(createElement).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledTimes(1);
  expect((await hostFetch("/pe/history")).status).toBe(200);
  expect(reload).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(30_000);
  await hostFetch("/pe/history");
  expect(reload).toHaveBeenCalledTimes(2);
});

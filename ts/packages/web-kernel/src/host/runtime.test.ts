import { afterEach, expect, test, vi } from "vite-plus/test";

vi.mock("./build-stamp.ts", () => ({
  webBuildStamp: { build: "old-web" },
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test("each host build mismatch reloads once without readmission", async () => {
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
  let hostBuild = "current-web";
  const fetch = vi.fn(async () =>
    Response.json(
      { refusal: { code: "context.missing" } },
      { status: 403, headers: { "x-pe-web-build": hostBuild } },
    ),
  );
  vi.stubGlobal("fetch", fetch);
  const { hostFetch } = await import("./runtime.ts");

  expect((await hostFetch("/pe/reads/value", { method: "POST" })).status).toBe(403);
  expect(reload).toHaveBeenCalledTimes(1);
  expect(createElement).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(31_000);
  expect((await hostFetch("/pe/reads/value", { method: "POST" })).status).toBe(403);
  expect(reload).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledTimes(2);

  hostBuild = "next-web";
  await hostFetch("/pe/history");
  expect(reload).toHaveBeenCalledTimes(2);
  hostBuild = "current-web";
  await hostFetch("/pe/history");
  expect(reload).toHaveBeenCalledTimes(2);
  expect(createElement).not.toHaveBeenCalled();
  expect(JSON.parse(storage.get("pe.build-reload-pairs")!)).toEqual([
    "old-web->current-web",
    "old-web->next-web",
  ]);

  const { requestHostReload } = await import("./runtime.ts");
  requestHostReload();
  requestHostReload();
  expect(reload).toHaveBeenCalledTimes(3);
  vi.advanceTimersByTime(30_000);
  requestHostReload();
  expect(reload).toHaveBeenCalledTimes(4);
});

test("a build mismatch on the readmitted POST uses the remembered build pair", async () => {
  vi.stubEnv("PE_RUNTIME_SERVICE", "host-test");
  vi.useFakeTimers();
  const reload = vi.fn();
  vi.stubGlobal("window", { location: { href: "http://127.0.0.1/", reload } });
  const storage = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  });
  const remove = vi.fn();
  const createElement = vi.fn(() =>
    Object.assign(new EventTarget(), { remove, setAttribute: vi.fn() }),
  );
  vi.stubGlobal("document", {
    createElement,
    body: {
      append: (frame: EventTarget) => queueMicrotask(() => frame.dispatchEvent(new Event("load"))),
    },
  });
  const refused = (build: string) =>
    Response.json(
      { refusal: { code: "context.missing" } },
      { status: 403, headers: { "x-pe-web-build": build } },
    );
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const { hostFetch } = await import("./runtime.ts");

  for (let attempt = 1; attempt <= 2; attempt++) {
    const retry = refused("new-web");
    fetch.mockResolvedValueOnce(refused("old-web")).mockResolvedValueOnce(retry);
    expect(await hostFetch("/pe/reads/value", { method: "POST" })).toBe(retry);
    expect(createElement).toHaveBeenCalledTimes(attempt);
    expect(remove).toHaveBeenCalledTimes(attempt);
    expect(fetch).toHaveBeenCalledTimes(attempt * 2);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(storage.get("pe.build-reload-pairs")).toBe('["old-web->new-web"]');
    vi.advanceTimersByTime(31_000);
  }
});

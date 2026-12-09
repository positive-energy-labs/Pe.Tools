// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const host = window as { chrome?: { webview?: unknown } };
beforeEach(() => {
  const saved = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
  });
});
afterEach(() => {
  delete host.chrome;
  window.history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
  vi.resetModules();
});

it("the Revit pane follows Revit, not a saved or chosen theme", async () => {
  window.localStorage.setItem("theme", "dark");
  host.chrome = { webview: {} };
  const theme = await import("../src/theme");
  expect(theme.readTheme()).toBe("auto");
  theme.writeTheme("light");
  expect(theme.readTheme()).toBe("auto");
  expect(window.localStorage.getItem("theme")).toBe("dark");
});

it("the browser and the tray keep the saved choice", async () => {
  window.localStorage.setItem("theme", "dark");
  expect((await import("../src/theme")).readTheme()).toBe("dark");
  vi.resetModules();
  host.chrome = { webview: {} };
  window.history.replaceState(null, "", "/?shell=tray");
  expect((await import("../src/theme")).readTheme()).toBe("dark");
});

it("updates meta[name=color-scheme], compat classes, and notifies subscribers", async () => {
  const theme = await import("../src/theme");
  const listener = vi.fn();
  const stop = theme.subscribeTheme(listener);
  theme.writeTheme("dark");
  const meta = document.head.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
  expect(meta?.content).toBe("dark");
  expect(document.documentElement.classList.contains("dark")).toBe(true);
  expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
  expect(listener).toHaveBeenCalledTimes(1);

  theme.writeTheme("auto");
  expect(meta?.content).toBe("light dark");
  expect(document.documentElement.hasAttribute("data-theme")).toBe(false);
  stop();
});

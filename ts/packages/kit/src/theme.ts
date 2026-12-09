import { useSyncExternalStore } from "react";

declare global {
  interface PeBrowserChrome {}
  interface Window {
    chrome?: PeBrowserChrome;
  }
}

export type ThemeMode = "light" | "dark" | "auto";
const KEY = "theme";
const listeners = new Set<() => void>();
let detach: (() => void) | null = null;
const decode = (v: string | null): ThemeMode =>
  v === "light" || v === "dark" || v === "auto" ? v : "auto";

export function followsRevit(): boolean {
  try {
    return (
      typeof Element !== "undefined" &&
      Boolean(window.chrome && "webview" in window.chrome && window.chrome.webview) &&
      !new URL(document.URL).searchParams.has("shell")
    );
  } catch {
    return false;
  }
}

const readStorage = (): ThemeMode => {
  try {
    return decode(window.localStorage.getItem(KEY));
  } catch {
    return "auto";
  }
};

let mode: ThemeMode = followsRevit() ? "auto" : readStorage();

function applyTheme(next: ThemeMode): void {
  try {
    const root = document.documentElement;
    let meta = document.head?.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
    if (!meta && document.head) {
      meta = document.head.appendChild(document.createElement("meta"));
      meta.name = "color-scheme";
    }
    if (meta) meta.content = next === "auto" ? "light dark" : next;
    root.style.removeProperty("color-scheme");
    const dark =
      next === "dark" ||
      (next === "auto" && Boolean(window.matchMedia?.("(prefers-color-scheme: dark)").matches));
    root.classList.toggle("dark", dark);
    root.classList.toggle("light", !dark);
    if (next === "auto") root.removeAttribute("data-theme");
    else root.setAttribute("data-theme", next);
  } catch {
    /* non-DOM */
  }
}

const notify = () => listeners.forEach((fn) => fn());
applyTheme(mode);

export const readTheme = (): ThemeMode => (followsRevit() ? "auto" : mode);

export function writeTheme(next: ThemeMode): void {
  if (followsRevit()) return;
  mode = next;
  try {
    window.localStorage.setItem(KEY, next);
  } catch {
    /* blocked storage */
  }
  applyTheme(next);
  notify();
}

export function subscribeTheme(listener: () => void): () => void {
  if (listeners.size === 0) {
    try {
      const stored = followsRevit() ? "auto" : readStorage();
      if (stored !== mode) applyTheme((mode = stored));
      const onStorage = (e: StorageEvent) => {
        if (
          followsRevit() ||
          e.storageArea !== window.localStorage ||
          (e.key !== KEY && e.key !== null)
        )
          return;
        const next = decode(e.newValue);
        if (next !== mode) {
          applyTheme((mode = next));
          notify();
        }
      };
      const media = window.matchMedia?.("(prefers-color-scheme: dark)");
      const onMedia = () => {
        if (readTheme() === "auto") {
          applyTheme("auto");
          notify();
        }
      };
      window.addEventListener("storage", onStorage);
      media?.addEventListener("change", onMedia);
      detach = () => {
        window.removeEventListener("storage", onStorage);
        media?.removeEventListener("change", onMedia);
      };
    } catch {
      /* non-DOM */
    }
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      detach?.();
      detach = null;
    }
  };
}

export const useThemeMode = (): ThemeMode =>
  useSyncExternalStore(subscribeTheme, readTheme, () => "auto");

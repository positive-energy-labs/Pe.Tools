import { useSyncExternalStore } from "react";

export type Theme = "light" | "dark" | "auto";
export type Scheme = "light" | "dark";
type Words<S extends string> = S extends `${infer W} ${infer Rest}` ? W | Words<Rest> : S;
export type Token =
  Words<"page artifact recess desk scrim on ink ink-2 ink-mute edge line line-2 line-dim line-2-dim select hover indirect press pea alarm caution done commit viz-1 viz-2 viz-3 viz-4 viz-5 viz-6 shade lift cast-near cast-far contact inset shadow-raised shadow-sunk shadow-float shadow-modal shadow-well radius dash-seam dash-reference dash-void motion-control motion-release ease-settle">;

function apply(theme?: string | null): Theme {
  const revit =
    (window as { chrome?: { webview?: unknown } }).chrome?.webview &&
    !new URLSearchParams(location.search).has("shell");
  const t = revit ? "auto" : (theme ?? localStorage.getItem("pe.theme") ?? "auto");
  document.documentElement.style.colorScheme = t === "auto" ? "" : t;
  return t as Theme;
}
export const themeBoot = `(${apply.toString()})()`;

export function setTheme(theme: Theme): void {
  localStorage.setItem("pe.theme", theme);
  apply(theme);
  dispatchEvent(new StorageEvent("storage", { key: "pe.theme", newValue: theme }));
}

function subscribe(notify: () => void) {
  const stop = new AbortController();
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", notify, stop);
  addEventListener("storage", (e) => e.key === "pe.theme" && (apply(e.newValue), notify()), stop);
  return () => stop.abort();
}
const scheme = (): Scheme =>
  (document.documentElement.style.colorScheme as Scheme) ||
  (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");

export const useTheme = (): Theme => useSyncExternalStore(subscribe, apply, () => "auto");
export const useScheme = (): Scheme => useSyncExternalStore(subscribe, scheme, () => "light");

export const varOf = (token: Token): string => `var(--${token})`;

export function colorOf(token: Token, at: Element = document.documentElement): string {
  const probe = at.appendChild(document.createElement("i"));
  probe.style.color = varOf(token);
  const color = getComputedStyle(probe).color;
  probe.remove();
  return color;
}

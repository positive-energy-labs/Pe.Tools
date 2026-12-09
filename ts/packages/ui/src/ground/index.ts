import { useSyncExternalStore } from "react";

export type Theme = "light" | "dark" | "auto";
export type Scheme = "light" | "dark";
type Words<S extends string> = S extends `${infer W} ${infer Rest}` ? W | Words<Rest> : S;
/** Every `:root` token in ground.css, as a closed union (tests/ground.test.ts checks both ways). */
export type Token =
  Words<"page artifact recess desk scrim on ink ink-2 ink-mute edge line line-2 line-dim line-2-dim select hover indirect press pea alarm caution done commit viz-1 viz-2 viz-3 viz-4 viz-5 viz-6 shade lift cast-near cast-far contact inset shadow-raised shadow-sunk shadow-float shadow-modal shadow-well radius dash-seam dash-reference dash-void motion-control motion-release ease-settle">;

/* Self-contained: `themeBoot` is this function's source. Inside Revit's WebView (no `?shell`) the
   saved choice is ignored and the page follows Revit's scheme, which the host sets on the WebView. */
function apply(theme?: string | null): Theme {
  const revit =
    (window as { chrome?: { webview?: unknown } }).chrome?.webview &&
    !new URLSearchParams(location.search).has("shell");
  const t = revit ? "auto" : (theme ?? localStorage.getItem("pe.theme") ?? "auto");
  document.documentElement.style.colorScheme = t === "auto" ? "" : t;
  return t as Theme;
}
export const themeBoot = `(${apply.toString()})()`;

const listeners = new Set<() => void>();
export function setTheme(theme: Theme): void {
  localStorage.setItem("pe.theme", theme);
  apply(theme);
  listeners.forEach((notify) => notify());
}

function subscribe(notify: () => void) {
  const media = matchMedia("(prefers-color-scheme: dark)");
  const storage = (e: StorageEvent) => e.key === "pe.theme" && (apply(e.newValue), notify());
  listeners.add(notify);
  media.addEventListener("change", notify);
  addEventListener("storage", storage);
  return () => {
    listeners.delete(notify);
    media.removeEventListener("change", notify);
    removeEventListener("storage", storage);
  };
}
const scheme = (): Scheme =>
  (document.documentElement.style.colorScheme as Scheme) ||
  (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");

// apply() is idempotent, so it doubles as the snapshot read.
export const useTheme = (): Theme => useSyncExternalStore(subscribe, apply, () => "auto");
export const useScheme = (): Scheme => useSyncExternalStore(subscribe, scheme, () => "light");

export const varOf = (token: Token): string => `var(--${token})`;

/** The computed CSS colour of `token` where `at` sits, so a dim plane's remap is seen. */
export function colorOf(token: Token, at: Element = document.documentElement): string {
  const probe = at.appendChild(document.createElement("i"));
  probe.style.color = varOf(token);
  const color = getComputedStyle(probe).color;
  probe.remove();
  return color;
}

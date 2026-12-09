import { useEffect } from "react";
import { setTheme, useScheme, useTheme, type Theme } from "@pe/ui/ground";
import { Switcher } from "@pe/ui/write";
import "#/ui.css";
import { useSurfaceHost } from "./surface-host";

/**
 * Kit's CSS reads `.dark` and `data-theme` on <html>; ground's theme writes neither. Dated
 * exception (ADR 0069): kit routes follow ground's choice through this mirror and the boot script
 * in `__root.tsx`; both go at `ub-delete-kit`.
 */
export function KitThemeMirror() {
  const [theme, scheme] = [useTheme(), useScheme()];
  useEffect(() => {
    const root = document.documentElement;
    root.classList.remove("light", "dark");
    root.classList.add(scheme);
    if (theme === "auto") root.removeAttribute("data-theme");
    else root.setAttribute("data-theme", theme);
  }, [theme, scheme]);
  return null;
}

const THEMES = [
  { value: "light", label: "Light", hint: "Use the light theme" },
  { value: "dark", label: "Dark", hint: "Use the dark theme" },
  { value: "auto", label: "Auto", hint: "Follow the system theme" },
] as const;

/** The theme choice; the Revit pane follows Revit's own theme, so it offers none (ground row 3). */
export function AppearanceSettings() {
  const theme = useTheme();
  if (useSurfaceHost().surface.startsWith("revit")) return null;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span>Theme</span>
      <Switcher<Theme> label="Theme" value={theme} options={THEMES} onChange={setTheme} />
    </div>
  );
}

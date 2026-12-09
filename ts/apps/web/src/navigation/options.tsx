import { setTheme, useTheme, type Theme } from "@pe/ui/ground";
import { Switcher } from "@pe/ui/write";
import "#/ui.css";
import { useSurfaceHost } from "./surface-host";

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

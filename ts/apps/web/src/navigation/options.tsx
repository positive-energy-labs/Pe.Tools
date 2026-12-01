import { createContext, useContext, useState, useSyncExternalStore, type ReactNode } from "react";
import { Switch } from "@pe/kit/lang/switch";
import { Switcher } from "@pe/kit/lang/switcher";
import { useSurfaceHost } from "./surface-host";
import { createPageOptions, type SettingsOption, type PageOptions } from "./option-state";
import { readTheme, useThemeMode, writeTheme } from "@pe/kit/theme";
import { readGlobalOptions, subscribeGlobalOptions } from "./option-catalogue";
import { TooltipHint } from "@pe/kit/lang/tooltip";

const Context = createContext<PageOptions | null>(null);
export function SettingsProvider({ children }: { children: ReactNode }) {
  useThemeMode();
  const [store] = useState(createPageOptions);
  return <Context value={store}>{children}</Context>;
}
function useRouteOptions() {
  const store = useContext(Context);
  return useSyncExternalStore(
    store?.subscribe ?? emptySubscribe,
    store?.read ?? emptyRead,
    emptyRead,
  );
}
const emptySubscribe = () => () => {};
const emptyRead = () => null;

const appearanceOptions: readonly SettingsOption[] = [
  {
    id: "theme",
    label: "Theme",
    scope: "user",
    kind: "choice",
    surfaces: ["web", "pwa", "tray"], // the Revit pane copies Revit's theme: no choice there
    projections: ["quick", "form"],
    choices: [
      { value: "light", label: "Light", title: "Use the light theme" },
      { value: "dark", label: "Dark", title: "Use the dark theme" },
      { value: "auto", label: "Auto", title: "Follow the system theme" },
    ],
    binding: {
      read: readTheme,
      write: (value) => {
        if (value === "light" || value === "dark" || value === "auto") writeTheme(value);
      },
    },
  },
];

function OptionControl({ option }: { option: SettingsOption }) {
  const value = useSyncExternalStore<boolean | string>(
    option.binding.subscribe ?? emptySubscribe,
    option.binding.read,
    option.binding.read,
  );
  return (
    <div
      data-option={option.id}
      data-option-scope={option.scope}
      className="flex flex-wrap items-center justify-between gap-2"
    >
      <TooltipHint content={option.description}>
        <span>{option.label}</span>
      </TooltipHint>
      {option.kind === "boolean" ? (
        <Switch
          aria-label={option.label}
          checked={value === true}
          onCheckedChange={option.binding.write}
        />
      ) : (
        <Switcher
          ariaLabel={option.label}
          options={option.choices}
          value={String(value)}
          onChange={option.binding.write}
        />
      )}
    </div>
  );
}

export function useSettingsProjection({
  subject,
  quick = false,
  appearance = true,
}: {
  subject?: string;
  quick?: boolean;
  /** A tool's own settings face leaves the app's appearance to the app's settings. */
  appearance?: boolean;
} = {}) {
  const host = useSurfaceHost();
  const route = useRouteOptions();
  const relevant = route && (!subject || subject === route.route) ? route : null;
  const globals = useSyncExternalStore(
    subscribeGlobalOptions,
    readGlobalOptions,
    readGlobalOptions,
  );
  const globalSubject = subject ?? route?.route;
  const eligible = (option: SettingsOption) =>
    option.surfaces.includes(host.surface) && option.projections.includes(quick ? "quick" : "form");
  const sections: {
    key: string;
    name: string;
    label: string;
    options: readonly SettingsOption[];
  }[] = globals
    .filter((section) => (!globalSubject ? !quick : section.route === globalSubject))
    .map((section) => ({
      key: `global:${section.route}`,
      name: section.name,
      label: `${section.name} settings`,
      options: section.options.filter(eligible),
    }));
  if (relevant) {
    sections.push({
      key: `page:${relevant.route}`,
      name: relevant.name,
      label: `${relevant.name} options`,
      options: relevant.options.filter(eligible),
    });
  }
  return {
    quick,
    appearance: appearance ? appearanceOptions.filter(eligible) : [],
    sections: sections.filter((section) => section.options.length > 0),
  };
}

export function AppearanceSettings() {
  useThemeMode();
  return <SettingsProjection projection={useSettingsProjection()} />;
}

/** Quick and full projections render the same descriptors and bindings. */
export function SettingsProjection({
  projection: { quick, appearance, sections },
}: {
  projection: ReturnType<typeof useSettingsProjection>;
}) {
  return (
    <div className="flex flex-col gap-3" data-settings-projection={quick ? "quick" : "full"}>
      {appearance.map((option) => (
        <OptionControl key={option.id} option={option} />
      ))}
      {sections.map((section) => (
        <section
          key={section.key}
          className="flex flex-col gap-2 hairline-t pt-2"
          aria-label={section.label}
        >
          <h2 className="t-head">{section.name}</h2>
          {section.options.map((option) => (
            <OptionControl key={option.id} option={option} />
          ))}
        </section>
      ))}
    </div>
  );
}

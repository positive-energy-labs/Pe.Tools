import {
  createContext,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { Switch } from "@pe/kit/lang/switch";
import { Switcher } from "@pe/kit/lang/switcher";
import { useIsPrimaryRoute } from "./route-controls";
import { attachLeaseChild, routeLeaseBound } from "#/shell/contributions";
import { useSurfaceHost } from "./surface-host";
import {
  createPageOptions,
  type SettingsOption,
  type PageOptions,
  type PageOption,
} from "./option-state";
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

export function usePublishRouteOptions<P>(
  route: string,
  name: string,
  definitions: readonly PageOption<P>[] | undefined,
  page: P,
  setPage: (patch: Partial<P>) => void,
) {
  const store = useContext(Context);
  const primary = useIsPrimaryRoute(route);
  useEffect(() => {
    if (!store || !primary || !definitions?.length) return;
    // Each publication is one lease. Old controls cannot write after the Page changes.
    const owner = Symbol(route);
    const options: SettingsOption[] = definitions.map((definition): SettingsOption => {
      if (definition.kind === "boolean")
        return {
          ...definition,
          binding: {
            read: () => definition.read(page),
            write: (value: boolean) => store.write(owner, () => setPage(definition.patch(value))),
          },
        };
      return {
        ...definition,
        binding: {
          read: () => definition.read(page),
          write: (value: string) => store.write(owner, () => setPage(definition.patch(value))),
        },
      };
    });
    // Lease gate FIRST: attach before claiming, so a bound route whose
    // lease has retired publishes no options; while active, retire
    // releases the claim on the same collapse axis.
    const detach = attachLeaseChild(route, `options:${name}`, () => store.release(owner));
    if (!detach && routeLeaseBound(route)) return;
    store.claim({ owner, route, name, options });
    return () => {
      detach?.();
      store.release(owner);
    };
  }, [store, primary, definitions, page, setPage, route, name]);
}

const appearanceOptions: readonly SettingsOption[] = [
  {
    id: "theme",
    label: "Theme",
    scope: "user",
    kind: "choice",
    surfaces: ["web", "pwa", "tray"],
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

/** Quick and full projections render the same descriptors and bindings. */
export function SettingsProjection({
  subject,
  quick = false,
}: {
  subject?: string;
  quick?: boolean;
}) {
  useThemeMode();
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
  const globalSections = globals.filter(
    (section) =>
      (!globalSubject ? !quick : section.route === globalSubject) && section.options.some(eligible),
  );
  return (
    <div className="flex flex-col gap-3" data-settings-projection={quick ? "quick" : "full"}>
      {appearanceOptions.filter(eligible).map((option) => (
        <OptionControl key={option.id} option={option} />
      ))}
      {globalSections.map((section) => (
        <section
          key={section.route}
          className="flex flex-col gap-2 hairline-t pt-2"
          aria-label={`${section.name} settings`}
        >
          <h2 className="t-head">{section.name}</h2>
          {section.options.filter(eligible).map((option) => (
            <OptionControl key={option.id} option={option} />
          ))}
        </section>
      ))}
      {relevant && (
        <section
          className="flex flex-col gap-2 hairline-t pt-2"
          aria-label={`${relevant.name} options`}
        >
          <h2 className="t-head">{relevant.name}</h2>
          {relevant.options.filter(eligible).map((option) => (
            <OptionControl key={option.id} option={option} />
          ))}
        </section>
      )}
      {subject && !relevant && globalSections.length === 0 && (
        <p className="text-ink-mute">Page controls stay in the page's Settings menu.</p>
      )}
    </div>
  );
}

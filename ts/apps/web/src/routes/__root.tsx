import { browserHasDocument } from "@pe/web-kernel/shell/browser-address";
import { browserAddress } from "#/route/address-transport";
import { registerBuiltinContributions } from "../shell/builtin-contributions";

registerBuiltinContributions();
import { OpenControlsFactory } from "../machine/context";
import { OpenControls } from "../machine/open-controls";
import { ShellKernelRoot, ShellNavigation } from "../shell/kernel-root";
import { useEffect, useState } from "react";
import { WorkOwner } from "@pe/kit/lang/pane";
import { TeachPage, TeachReference, TeachTarget } from "@pe/kit/lang/use-teach";
import { TutorialWorld } from "#/route/help";
import { referenceTeaching, STARTUP_TEACHING } from "#/route/teaching";
import { PaneFaultProvider } from "@pe/kit/lang/pane";
import { reportFault } from "#/host/diagnostics";
import {
  HeadContent,
  Outlet,
  Scripts,
  createRootRouteWithContext,
  retainSearchParams,
  useRouterState,
} from "@tanstack/react-router";
import { RegistryContext } from "@effect/atom-react";
import { lazy, Suspense } from "react";

import { inspectAtomRegistry } from "../state/atom-inspect";
import { appAtomRegistry, routeSearch } from "#/shell/owner";
import { AppUtilities } from "../route/app-chrome";
import { NoticeShell } from "#/machine/notice-shell";
import { RouteControlsProvider } from "#/navigation/route-controls";
import { surfaceMountsPath, SurfaceHostProvider, useSurfaceHost } from "#/navigation/surface-host";
import { SettingsProvider } from "../navigation/options";
import { appRouteByPath } from "@pe/agent-contracts";
import { Button } from "@pe/kit/lang/button";
import { RemoteDeviceGate } from "#/machine/devices";

import { TooltipProvider } from "@pe/kit/lang/tooltip";
import { ElementMenu, ElementActionSubmission } from "@pe/web-kernel/revit/element-menu";
import { submitAction } from "@pe/mcps/actions";
import { R4Frame } from "#/frame/r4";
import { useRouteActivity } from "@pe/web-kernel/route/activity";
import { bindActionReadings } from "#/host/resource-stream";

import { startupWatch } from "#/route/startup-watch";

import appCss from "../styles.css?url";

declare global {
  interface Window {
    __PE_INSPECT__?: ReturnType<typeof inspectAtomRegistry>;
  }
}
if (import.meta.env.DEV && browserHasDocument())
  window.__PE_INSPECT__ = inspectAtomRegistry(appAtomRegistry);

const KnobsFloater = import.meta.env.DEV ? lazy(() => import("#/knobs/floater")) : null;

interface MyRouterContext {}

// The Revit pane ignores the saved theme and follows Revit; same check as followsRevit in @pe/kit/theme.
const THEME_INIT_SCRIPT = `(function(){try{var stored=window.chrome&&window.chrome.webview&&!new URL(document.URL).searchParams.has('shell')?'auto':window.localStorage.getItem('theme');var mode=(stored==='light'||stored==='dark'||stored==='auto')?stored:'auto';var prefersDark=window.matchMedia('(prefers-color-scheme: dark)').matches;var resolved=mode==='auto'?(prefersDark?'dark':'light'):mode;var root=document.documentElement;root.classList.remove('light','dark');root.classList.add(resolved);if(mode==='auto'){root.removeAttribute('data-theme')}else{root.setAttribute('data-theme',mode)}root.style.colorScheme=resolved;}catch(e){}})();`;

export const Route = createRootRouteWithContext<MyRouterContext>()({
  validateSearch: (
    search: Record<string, unknown>,
  ): ReturnType<typeof routeSearch> & { shell?: "tray" | "card" } => ({
    ...routeSearch(search),
    shell: search.shell === "tray" || search.shell === "card" ? search.shell : undefined,
  }),
  // Resource identity crosses links; shell presentation belongs to the local surface adapter.
  search: {
    middlewares: [
      retainSearchParams(["thread", "target", "work", "fixture", "at", "atInstance", "compare"]),
    ],
  },
  head: () => ({
    meta: [
      {
        charSet: "utf-8",
      },
      {
        name: "viewport",
        content: "width=device-width, initial-scale=1",
      },
      {
        title: "Positive Energy — Tools",
      },
    ],
    links: [
      { rel: "manifest", href: "/manifest.json" },
      {
        rel: "stylesheet",
        href: appCss,
      },
    ],
  }),
  shellComponent: RootDocument,
  component: RootComponent,
});

export function RootComponent() {
  useEffect(() => bindActionReadings(), []);
  const shell = useRouterState({ select: (state) => state.location.search.shell });
  const find = useRouterState({ select: (state) => state.location.pathname === "/find" });
  if (shell === "card") return <NoticeShell />;
  // One Find's overlay page: no frame chrome around it (frame/find.tsx).
  if (find) return <Outlet />;
  return (
    <>
      <ShellNavigation>
        <RouteControlsProvider>
          <SettingsProvider>
            <R4Frame renderRoute={renderSurfaceRoute}>
              <SurfaceOutlet />
            </R4Frame>
            <ElementMenu />
          </SettingsProvider>
        </RouteControlsProvider>
      </ShellNavigation>
    </>
  );
}

const renderSurfaceRoute = (body: React.ReactNode) => <SurfaceOutlet>{body}</SurfaceOutlet>;

function SurfaceOutlet({ children }: { children?: React.ReactNode }) {
  const host = useSurfaceHost();
  const pathnameNow = useRouterState({ select: (state) => state.location.pathname });
  const scope = useRouteActivity();
  const pathname = scope?.pathname ?? pathnameNow;
  if (surfaceMountsPath(host.surface, pathname))
    return (
      <TeachPage value={pathname}>
        {/* The route's work owner: a flex column, so a route root that fills by `flex-1` still fills. */}
        <WorkOwner owner="surface" className="flex size-full min-h-0 min-w-0 flex-col">
          {children ?? <Outlet />}
        </WorkOwner>
      </TeachPage>
    );
  return (
    <div className="flex flex-col gap-3 p-3">
      <p>{appRouteByPath(pathname)?.label ?? "This tool"} opens in a full window.</p>
      <Button
        kind="quiet"
        label="Open in full window"
        onClick={() => host.openFullWindow(browserAddress().href)}
      >
        Open in full window
      </Button>
    </div>
  );
}

function RootDocument({ children }: { children: React.ReactNode }) {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => {
    setHydrated(true);
    window.dispatchEvent(new Event("pe:hydrated"));
  }, []);
  const reference = hydrated ? referenceTeaching(pathname) : STARTUP_TEACHING;
  // The notice card and One Find's overlay page mount without the app shell around them.
  const bare = useRouterState({
    select: ({ location }) => location.search.shell === "card" || location.pathname === "/find",
  });
  return (
    <html lang="en" data-pe data-pe-app suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
        <HeadContent />
      </head>
      <body>
        <script dangerouslySetInnerHTML={{ __html: startupWatch }} />
        <RegistryContext.Provider value={appAtomRegistry}>
          <PaneFaultProvider onFault={(error) => reportFault({ code: "pane.failed" }, error)}>
            <ElementActionSubmission value={submitAction}>
              <WorkOwner owner="root" className="contents">
                {bare ? (
                  <TooltipProvider>{children}</TooltipProvider>
                ) : (
                  <ShellKernelRoot>
                    <SurfaceHostProvider>
                      <OpenControlsFactory value={OpenControls}>
                        <TooltipProvider>
                          <TeachTarget value={pathname}>
                            <TeachReference value={reference}>
                              <RemoteDeviceGate
                                name="Positive Energy Tools"
                                guidance={
                                  <TutorialWorld
                                    facts={reference}
                                    pathname={hydrated ? pathname : undefined}
                                  />
                                }
                              >
                                {children}
                                <AppUtilities />
                              </RemoteDeviceGate>
                            </TeachReference>
                          </TeachTarget>
                        </TooltipProvider>
                      </OpenControlsFactory>
                    </SurfaceHostProvider>
                  </ShellKernelRoot>
                )}
              </WorkOwner>
            </ElementActionSubmission>
          </PaneFaultProvider>
        </RegistryContext.Provider>
        {KnobsFloater && (
          <Suspense fallback={null}>
            <KnobsFloater />
          </Suspense>
        )}
        <Scripts />
      </body>
    </html>
  );
}

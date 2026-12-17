import { browserAddress } from "#/route/url";
import { OpenControlsFactory } from "../machine/context";
import { OpenControls } from "../machine/open-controls";
import { ShellNavigationProvider } from "../frame/navigation";
import { useEffect, useState } from "react";
import { FaultReport } from "@pe/ui/pane";
import { themeBoot } from "@pe/ui/ground";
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

import { appAtomRegistry } from "#/state/atom-registry";
import { AppUtilities } from "../route/app-chrome";
import { LoadingContext } from "#/route/loading-context";
import { NoticeShell } from "#/machine/notice-shell";
import { surfaceMountsPath, SurfaceHostProvider, useSurfaceHost } from "#/navigation/surface-host";
import { appRouteByPath } from "@pe/host-contracts/agent";
import { Button } from "@pe/ui/write";
import { HintHost } from "@pe/ui/overlay";
import { ElementMenu, ElementActionSubmission } from "@pe/web-kernel/revit/element-menu";
import { submitAction } from "@pe/product-catalog/client/actions";
import { R4Frame } from "#/frame/r4";
import { T3Absent } from "#/frame/t3-embed";
import { useRouteActivity } from "@pe/web-kernel/shell/activity";
import { bindActionFeed } from "#/work/action-feed";

import { startupWatch } from "#/route/startup-watch";

import appCss from "../styles.css?url";

interface RootSearch {
  thread?: string;
  target?: string;
  work?: string;
  fixture?: string;
  at?: string;
  atInstance?: string;
  /** The design alternative revision every Space read shows (`#/scene/design`); none is observed. */
  design?: string;
  compare?: string;
  shell?: "tray" | "card";
}

const routeSearch = (search: Record<string, unknown>): RootSearch => ({
  ...(typeof search.thread === "string" ? { thread: search.thread } : {}),
  ...(typeof search.target === "string" ? { target: search.target } : {}),
  ...(typeof search.work === "string" ? { work: search.work } : {}),
  ...(typeof search.fixture === "string" ? { fixture: search.fixture } : {}),
  ...(typeof search.at === "string" ? { at: search.at } : {}),
  ...(typeof search.atInstance === "string" ? { atInstance: search.atInstance } : {}),
  ...(typeof search.design === "string" ? { design: search.design } : {}),
  ...(typeof search.compare === "string" ? { compare: search.compare } : {}),
  ...(search.shell === "tray" || search.shell === "card" ? { shell: search.shell } : {}),
});

/** T3's own address space. Pe only ever draws here when no T3 server is in front of this host. */
const isT3Path = (pathname: string) => pathname === "/_t3" || pathname.startsWith("/_t3/");

const KnobsFloater = import.meta.env.DEV ? lazy(() => import("#/knobs/floater")) : null;

interface MyRouterContext {}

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
      retainSearchParams([
        "thread",
        "target",
        "work",
        "fixture",
        "at",
        "atInstance",
        "design",
        "compare",
      ]),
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

function RootComponent() {
  useEffect(() => bindActionFeed(), []);
  const shell = useRouterState({ select: (state) => state.location.search.shell });
  const find = useRouterState({ select: (state) => state.location.pathname === "/find" });
  const t3 = useRouterState({ select: (state) => isT3Path(state.location.pathname) });
  if (shell === "card") return <NoticeShell />;
  if (t3) return <T3Absent />;
  // One Find's overlay page: no frame chrome around it (frame/find.tsx).
  if (find) return <Outlet />;
  return (
    <>
      <ShellNavigationProvider>
        <R4Frame renderRoute={renderSurfaceRoute}>
          <SurfaceOutlet />
        </R4Frame>
        <ElementMenu />
      </ShellNavigationProvider>
    </>
  );
}

const renderSurfaceRoute = (body: React.ReactNode) => <SurfaceOutlet>{body}</SurfaceOutlet>;

function SurfaceOutlet({ children }: { children?: React.ReactNode }) {
  const host = useSurfaceHost();
  const pathnameNow = useRouterState({ select: (state) => state.location.pathname });
  const scope = useRouteActivity();
  const pathname = scope?.pathname ?? pathnameNow;
  // The route's work registers with the tools `Pane` around it (pane B21); this column only lays out.
  if (surfaceMountsPath(host.surface, pathname))
    return <div className="flex size-full min-h-0 min-w-0 flex-col">{children ?? <Outlet />}</div>;
  return (
    <div className="flex flex-col gap-3 p-3">
      <p>{appRouteByPath(pathname)?.label ?? "This tool"} opens in a full window.</p>
      <Button
        kind="quiet"
        label="Open in full window"
        onPress={() => host.openFullWindow(browserAddress().href)}
      />
    </div>
  );
}

const report = (error: unknown) => reportFault({ code: "pane.failed" }, error);

function RootDocument({ children }: { children: React.ReactNode }) {
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => {
    setHydrated(true);
    window.dispatchEvent(new Event("pe:hydrated"));
  }, []);
  // The notice card, One Find's overlay page and the absent-T3 note mount without the app shell.
  const bare = useRouterState({
    select: ({ location }) =>
      location.search.shell === "card" ||
      location.pathname === "/find" ||
      isT3Path(location.pathname),
  });
  return (
    <html lang="en" data-pe data-pe-app suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeBoot }} />
        <HeadContent />
      </head>
      <body>
        <script dangerouslySetInnerHTML={{ __html: startupWatch }} />
        <RegistryContext.Provider value={appAtomRegistry}>
          <FaultReport value={report}>
            <ElementActionSubmission value={submitAction}>
              {/* The app draws in the browser only. The prerendered page is its loading shell, the
              same for every address (it is prerendered once), which the startup watch reports into. */}
              {!hydrated ? (
                <LoadingContext name="Positive Energy Tools" says="Opening Tools…" />
              ) : bare ? (
                children
              ) : (
                <SurfaceHostProvider>
                  <OpenControlsFactory value={OpenControls}>
                    {children}
                    <AppUtilities />
                  </OpenControlsFactory>
                </SurfaceHostProvider>
              )}
              {/* @pe/ui's one hover controller. */}
              {hydrated && <HintHost />}
            </ElementActionSubmission>
          </FaultReport>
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

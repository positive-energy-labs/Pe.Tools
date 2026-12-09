import { Suspense, useContext, useLayoutEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { routeManifest } from "@pe/host-contracts/agent/route-manifest";
import { KeyScopeHost } from "@pe/kit/keys";
import { Button } from "@pe/kit/lang/button";
import { OutcomeDetails } from "@pe/kit/lang/outcome";
import { Pane, PaneSplit, type PaneItem } from "@pe/kit/lang/pane";
import { RouteVisibility } from "@pe/web-kernel/shell/activity";
import { browserHasDocument } from "@pe/web-kernel/shell/browser-address";
import { BandDestination } from "#/navigation/route-controls";
import { SituationBand } from "#/work/situation-band";

interface PlainRouteDecl {
  readonly panes: Readonly<Record<string, { readonly body: "scroll" | "fill" }>>;
}

const plainRoutes = {
  home: { panes: { main: { body: "scroll" } } },
  versions: { panes: { versions: { body: "scroll" } } },
  "design-system": { panes: { main: { body: "scroll" } } },
  page: { panes: { main: { body: "fill" } } },
  ops: { panes: { main: { body: "scroll" } } },
  "duct-loss": {
    panes: {
      wheel: { body: "scroll" },
      inputs: { body: "scroll" },
      charts: { body: "scroll" },
    },
  },
} as const satisfies Readonly<Record<string, PlainRouteDecl>>;

export type PlainRouteKey = keyof typeof plainRoutes;

interface RouteReading {
  readonly value: unknown;
  readonly error: string | null;
  readonly loading: boolean;
}

function readinessOf(name: string, reading: RouteReading | undefined) {
  const held = reading?.value !== undefined;
  if (reading?.error)
    return {
      kind: "blocked",
      says: held
        ? `Some information for ${name} may be out of date.`
        : `${name} couldn’t load the information it needs.`,
      detail: reading.error,
    } as const;
  if (reading?.loading)
    return {
      kind: "pending",
      says: held ? `${name} is waiting for updated results.` : `Loading ${name}…`,
      detail: null,
    } as const;
  return { kind: "ready", says: null, detail: null } as const;
}

function Band({ children }: { children: ReactNode }) {
  const node = useContext(BandDestination)?.node ?? null;
  const [host] = useState(() => (browserHasDocument() ? document.createElement("div") : null));
  useLayoutEffect(() => {
    if (!node || !host) return;
    host.className = "contents";
    node.replaceChildren(host);
    return () => host.remove();
  }, [node, host]);
  return node && host ? createPortal(children, host) : null;
}

/** Where a lazily loaded route surface suspends: `aria-busy` holds the page unsettled meanwhile. */
export const DrawingBoundary = ({ children }: { children: ReactNode }) => (
  <Suspense fallback={<div aria-busy aria-label="Loading drawing" />}>{children}</Suspense>
);

interface PaneContent {
  readonly node: ReactNode;
  readonly busy?: boolean;
  readonly head?: readonly PaneItem[];
}

/**
 * A plain file route's panes (ADR 0067, Contract 3): the Route Manifest's titles and purposes,
 * rendered directly with `Pane` / `PaneSplit`. Zero Route-Kernel mount.
 */
export function PlainRoute<K extends PlainRouteKey>({
  route,
  panes,
  reading,
}: {
  route: K;
  panes: Readonly<Record<keyof (typeof plainRoutes)[K]["panes"], PaneContent>>;
  reading?: RouteReading;
}) {
  const bodies: Readonly<Record<string, PaneContent>> = panes;
  const kinds: Readonly<Record<string, { readonly body: "scroll" | "fill" }>> =
    plainRoutes[route].panes;
  const visible = useContext(RouteVisibility);
  const busy = visible && Object.values(bodies).some((pane) => pane.busy);
  const entry = routeManifest.find((item) => item.key === route);
  const name = entry?.title ?? route;
  const words: Readonly<Record<string, { title: string; purpose: string }>> = entry?.panes ?? {};
  const status = readinessOf(name, reading);

  const renderPane = (id: string) => {
    const content = bodies[id];
    const meta = words[id];
    const fill = kinds[id]?.body === "fill";
    return (
      <Pane
        key={id}
        id={id}
        title={meta?.title ?? id}
        help={meta?.purpose}
        actions={
          content?.head?.length ? (
            <>
              {content.head.map((item) => (
                <Button
                  key={item.label}
                  kind="quiet"
                  label={item.label}
                  icon={item.icon}
                  refusal={item.refusal}
                  busy={item.busy}
                  onPress={item.press}
                >
                  {item.label}
                </Button>
              ))}
            </>
          ) : undefined
        }
        busy={visible && content?.busy}
        scroll={fill ? "clip" : "auto"}
        flush={fill}
      >
        {content?.node}
      </Pane>
    );
  };

  const layout =
    route === "duct-loss" ? (
      <PaneSplit
        id="duct-loss-root"
        axis="horizontal"
        grow
        resize={{ target: "end", defaultSize: 320, minSize: 260 }}
        start={
          <PaneSplit
            id="duct-loss-main"
            axis="vertical"
            grow
            resize={{ target: "end", defaultSize: 360, minSize: 220 }}
            start={renderPane("wheel")}
            end={renderPane("charts")}
          />
        }
        end={renderPane("inputs")}
      />
    ) : (
      renderPane(Object.keys(bodies)[0] ?? "main")
    );

  return (
    <section
      data-findings-route={route}
      data-url-settled=""
      aria-busy={busy || undefined}
      className="flex min-h-0 flex-1 flex-col"
    >
      <KeyScopeHost
        id={`route:${route}`}
        hidden={!visible}
        className="flex min-h-0 flex-1 flex-col"
      >
        <Band>
          <div className="min-w-0 [&>[data-slot=situation-band]]:flex-wrap [&_[data-slot=situation-alerts]]:min-w-0">
            <SituationBand
              context={null}
              verbs={[]}
              alerts={
                status.says ? (
                  <div className="min-w-0 whitespace-normal wrap-anywhere">
                    <span
                      role={status.kind === "blocked" ? "alert" : "status"}
                      aria-label="Route readiness"
                      data-readiness={status.kind}
                    >
                      {status.says}
                    </span>
                    <OutcomeDetails detail={status.detail} />
                  </div>
                ) : (
                  <span hidden aria-label="Route readiness" data-readiness="ready" />
                )
              }
            />
          </div>
        </Band>
        <div className="flex size-full min-h-0 min-w-0 flex-1 flex-col">{layout}</div>
      </KeyScopeHost>
    </section>
  );
}

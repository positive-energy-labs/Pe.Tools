import { Suspense, useContext, useLayoutEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { routeManifest } from "@pe/agent-contracts/route-manifest";
import { Loading, Pane, Split } from "@pe/ui/pane";
import { OutcomeDetails } from "@pe/ui/write";
import { RouteVisibility } from "@pe/web-kernel/shell/activity";
import { browserHasDocument } from "@pe/web-kernel/shell/browser-address";
import { BandDestination } from "#/navigation/route-controls";
import "#/ui.css";

/** Each plain route's panes and how their bodies lay out: a scroller, or a fill that owns its own. */
const plainRoutes = {
  versions: { versions: "scroll" },
  "design-system": { main: "scroll" },
  page: { main: "fill" },
  ops: { main: "scroll" },
  "duct-loss": { wheel: "scroll", inputs: "scroll", charts: "scroll" },
} as const satisfies Readonly<Record<string, Readonly<Record<string, "scroll" | "fill">>>>;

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

/** Draws into the frame's band slot (the line above the tool), wherever the route renders. */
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

/** Where a lazily loaded route surface suspends: busy on its owner meanwhile (pane B21). */
export const DrawingBoundary = ({ children }: { children: ReactNode }) => (
  <Suspense fallback={<Loading what="drawing" />}>{children}</Suspense>
);

interface PaneContent {
  readonly node: ReactNode;
  readonly busy?: boolean;
}

/**
 * A plain file route's panes (ADR 0067, Contract 3): the Route Manifest's titles and purposes,
 * rendered directly with pane's `Pane` / `Split`; each pane's purpose is its manual region's help.
 */
export function PlainRoute<K extends PlainRouteKey>({
  route,
  panes,
  reading,
}: {
  route: K;
  panes: Readonly<Record<keyof (typeof plainRoutes)[K], PaneContent>>;
  reading?: RouteReading;
}) {
  const bodies: Readonly<Record<string, PaneContent>> = panes;
  const kinds: Readonly<Record<string, "scroll" | "fill">> = plainRoutes[route];
  const visible = useContext(RouteVisibility);
  const entry = routeManifest.find((item) => item.key === route);
  const name = entry?.title ?? route;
  const words: Readonly<Record<string, { title: string; purpose: string }>> = entry?.panes ?? {};
  const status = readinessOf(name, reading);

  const pane = (id: string) => {
    const fill = kinds[id] === "fill";
    return (
      <Pane
        key={id}
        id={id}
        title={words[id]?.title ?? id}
        help={words[id]?.purpose}
        busy={visible && bodies[id]?.busy}
        scroll={fill ? "clip" : "auto"}
        body={fill ? "flush" : "inset"}
      >
        {bodies[id]?.node}
      </Pane>
    );
  };

  return (
    <section
      data-findings-route={route}
      data-url-settled=""
      className="flex min-h-0 min-w-0 flex-1 flex-col"
    >
      <Band>
        <span
          role={status.kind === "blocked" ? "alert" : "status"}
          aria-label="Route readiness"
          data-readiness={status.kind}
          hidden={!status.says}
          className="min-w-0 wrap-anywhere"
        >
          {status.says} <OutcomeDetails detail={status.detail} />
        </span>
      </Band>
      {route === "duct-loss" ? (
        <Split
          id="duct-loss-root"
          axis="row"
          sized={{ side: "end", px: 320 }}
          endSide={{ floor: 260 }}
          start={
            <Split
              id="duct-loss-main"
              axis="column"
              sized={{ side: "end", px: 360 }}
              endSide={{ floor: 220 }}
              start={pane("wheel")}
              end={pane("charts")}
            />
          }
          end={pane("inputs")}
        />
      ) : (
        pane(Object.keys(bodies)[0] ?? "main")
      )}
    </section>
  );
}

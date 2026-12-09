import { Suspense, useContext, useLayoutEffect, useMemo, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { routeManifest } from "@pe/agent-contracts/route-manifest";
import { GraphLayoutView } from "@pe/kit";
import { KeyScopeHost } from "@pe/kit/keys";
import { OutcomeDetails } from "@pe/kit/lang/outcome";
import type { PaneItem } from "@pe/kit/lang/pane";
import { RouteVisibility } from "@pe/web-kernel/route/activity";
import { browserHasDocument } from "@pe/web-kernel/shell/browser-address";
import { useFrameSolve } from "#/frame/pose";
import { BandDestination } from "#/navigation/route-controls";
import { AdmissionScope } from "#/shell/admission-port";
import { SituationBand } from "#/shell/situation-band";
import { plainLayout, plainRoutes, type PlainRouteKey } from "./plain-panes";

/** The part of a `useReading` result the band words. */
interface RouteReading {
  readonly value: unknown;
  readonly error: string | null;
  readonly loading: boolean;
}

/** What the band says of the route's reading: nothing once it is read and current. */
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

/** The route's line on the frame's band: its subject chooser, then what its reading is doing. */
function Band({ children }: { children: ReactNode }) {
  const node = useContext(BandDestination)?.node ?? null;
  const [host] = useState(() => (browserHasDocument() ? document.createElement("div") : null));
  // Layout lifetime: a hidden Place gives the band back, the shown one takes it.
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
  /** A reading this pane draws is in flight. */
  readonly busy?: boolean;
  readonly head?: readonly PaneItem[];
}

/**
 * A plain file route's panes (ADR 0067, Contract 3): the Route Manifest's titles and purposes, the
 * layout `plain-panes.ts` declares, and the bodies the route hands in. No Route-Kernel mount: the
 * route's own component reads its fields, readings and commands with plain hooks.
 */
export function PlainRoute<K extends PlainRouteKey>({
  route,
  panes,
  reading,
}: {
  route: K;
  panes: Readonly<Record<keyof (typeof plainRoutes)[K]["panes"], PaneContent>>;
  /** The host reading every pane waits on; the band says when it is loading or failed. */
  reading?: RouteReading;
}) {
  const declared = useMemo(() => plainLayout(route), [route]);
  const bodies: Readonly<Record<string, PaneContent>> = panes;
  const kinds: Readonly<Record<string, { readonly body: "scroll" | "fill" }>> =
    plainRoutes[route].panes;
  // The pose (sizes and folds) is the Place's while the frame opens one, else the route's.
  const place = useContext(AdmissionScope)?.place() ?? null;
  const frame = useFrameSolve(declared.layout, place ?? `route:${route}`);
  const visible = useContext(RouteVisibility);
  const busy = visible && Object.values(bodies).some((pane) => pane.busy);
  const name = routeManifest.find((entry) => entry.key === route)?.title ?? route;
  const status = readinessOf(name, reading);
  return (
    <section
      data-findings-route={route}
      // A plain route's fields are its address: there is no admission to wait for.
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
        <div ref={frame.host} className="flex size-full min-h-0 min-w-0 flex-1 flex-col">
          <GraphLayoutView
            layout={declared.layout}
            panes={declared.panes}
            verbs={declared.verbs}
            active={() => true}
            frame={frame}
            slots={Object.fromEntries(
              Object.entries(bodies).map(([id, pane]) => [id, { head: pane.head?.slice() }]),
            )}
            bodies={Object.fromEntries(
              Object.entries(bodies).map(([id, content]) => [
                id,
                (pane) =>
                  pane(content.node, {
                    ...(kinds[id]?.body === "fill" ? { scroll: "clip", flush: true } : {}),
                    busy: visible && content.busy,
                  }),
              ]),
            )}
          />
        </div>
      </KeyScopeHost>
    </section>
  );
}

// SPIKE (J-G0-S3, throwaway): dockview draws a route's declared panes in place of GraphLayoutView +
// PaneSplit + the frame solve. Enabled by localStorage `pe.spike.dock=1` (the typed address refuses unknown query fields). Not for merge.
import { createContext, useContext, useMemo, type ReactNode } from "react";
import {
  DockviewReact,
  themeLight,
  type DockviewApi,
  type DockviewReadyEvent,
  type IDockviewPanelProps,
} from "dockview-react";
import "dockview-react/dist/styles/dockview.css";
import { Pane } from "@pe/kit/lang/pane";
import type { PaneApi } from "@pe/kit";
import type { PaneSlots } from "@pe/kit/lang/pane-resize";
import type { PaneArrangement } from "@pe/agent-contracts";
import { orderedPanes } from "./arrange";

type Decl = PaneArrangement & { title?: string; label?: string; purpose?: string };
type Bodies = Readonly<Record<string, (pane: PaneApi) => ReactNode>>;
const DockBodies = createContext<(id: string) => ReactNode>(() => null);

/** One dockview panel: reads the current body from context, so route re-renders reach it. */
function DockPanel({ api }: IDockviewPanelProps) {
  return <div className="flex size-full min-h-0 flex-col">{useContext(DockBodies)(api.id)}</div>;
}
const components = { pane: DockPanel };

/** The declared columns become the initial dock: start | main (stacked by height) | end. */
function seed(api: DockviewApi, panes: Readonly<Record<string, Decl>>) {
  const entries = orderedPanes(panes);
  const main = entries.filter(([, p]) => (p.column ?? "main") === "main");
  const [first, ...below] = main;
  if (!first) return;
  const title = (id: string, p: Decl) => p.title ?? p.label ?? id;
  api.addPanel({ id: first[0], component: "pane", title: title(...first) });
  for (const [id, p] of below)
    api.addPanel({
      id,
      component: "pane",
      title: title(id, p),
      position: { referencePanel: first[0], direction: "below" },
      initialHeight: p.height,
    });
  for (const [id, p] of entries.filter(([, p]) => p.column === "start" || p.column === "end"))
    api.addPanel({
      id,
      component: "pane",
      title: title(id, p),
      position: { direction: p.column === "start" ? "left" : "right" },
      initialWidth: p.width,
    });
  // spike probe handle: one dock per mounted Place, so key by pane ids.
  const w = window as unknown as { __docks?: Record<string, DockviewApi> };
  w.__docks = { ...w.__docks, [Object.keys(panes).join()]: api };
}

export function DockFrame({
  panes,
  bodies,
  slots,
}: {
  panes: Readonly<Record<string, Decl>>;
  bodies: Bodies;
  slots?: Readonly<Record<string, PaneSlots>>;
}) {
  const render = useMemo(
    () => (id: string) => {
      const body = bodies[id];
      const decl = panes[id];
      if (!body || !decl) return null;
      // dockview's tab carries the title; the Pane keeps actions, scroll and the error boundary.
      return body((content, { legend: _legend, ...furniture } = {}) => (
        <Pane {...furniture} slots={slots?.[id]} id={id} title={furniture.title ?? decl.title}>
          {content}
        </Pane>
      ));
    },
    [bodies, panes, slots],
  );
  return (
    <DockBodies value={render}>
      <DockviewReact
        className="size-full"
        theme={themeLight}
        components={components}
        keyboardNavigation
        onReady={(event: DockviewReadyEvent) => seed(event.api, panes)}
      />
    </DockBodies>
  );
}

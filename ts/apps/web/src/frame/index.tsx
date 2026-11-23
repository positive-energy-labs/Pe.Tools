import { useLayoutEffect, useMemo, useState, type ReactNode } from "react";
import { useNavigate, useRouter, useRouterState } from "@tanstack/react-router";
import { pane, routeAddress, split } from "@pe/agent-contracts";
import { GraphLayoutView, type GraphFrameAct } from "@pe/kit";
import { EmptyState } from "@pe/kit/lang/empty";
import { Button } from "@pe/kit/lang/button";
import { chipRecipe } from "@pe/kit/lang/chip";
import { PaneFloorBoundary } from "@pe/kit/lang/pane-resize";
import { paneFrame } from "@pe/web-kernel/route/body";
import { TypedShell } from "#/shell/typed-shell";
import { leasedRoute } from "#/shell/builtin-contributions";
import { admittedRouterAddress } from "#/shell/typed-address";
import { RetainedRoutes, useKernelFrame, useShellNavigation } from "#/shell/kernel-root";
import { routeRegistry } from "#/route/registry";
import { dockChatAddress } from "#/workbench/hosted-route";
import { useThreadWorks } from "#/workbench/thread-work";
import { RouteTabActions, RouteTabs } from "#/workbench/route-tabs";
import { AppBar } from "#/navigation/app-bar";
import { BandDestination, SituationPinnedControl } from "#/navigation/route-controls";
import { useSurfaceHost } from "#/navigation/surface-host";
import { SHELL_REGIONS } from "#/route/teaching";
import { FrameCompact, useCaptionVariables } from "./measure";
import { DOCK_POSE, useFrameSolve } from "./pose";
import "./frame.css";

// The docked route declares Pea's floor (chat's composer), and the frame reads it through the
// registry, because a shared folder never imports a route folder (route closure, rule 2).
export const PEA_FLOOR =
  Object.values(routeRegistry).find((row) => row.dock)?.dock?.floor ??
  ((): never => {
    throw Error("no route declares the dock: its route.ts exports router.dock");
  })();
/** The baseline frame. It arranges the kernel's slots and nothing else: Pea starts, connected
 * tools end, and retained route bodies stay mounted behind the tools rail. A variant is one more
 * file beside this one that composes `FrameRoot` and `useDockParts`, picked in `variant.ts`. */
const DOCK = split(
  "route-dock",
  {
    axis: "h",
    sized: "start",
    size: 400,
    // Pea's floor before its content reports one, so a cold dock folds Pea where a warm one does
    // (DRIVER-J4-COLD-HANDOFF).
    minSize: PEA_FLOOR,
    minOtherSize: 420,
    rails: {
      start: { title: "pea", collapseBelow: PEA_FLOOR },
      end: { title: "tools", collapseBelow: 420 },
    },
  },
  pane("start"),
  pane("end"),
);
const DOCK_PANES = {
  start: { label: "pea", purpose: "Conversation", draws: [], verbs: [] },
  end: { label: "tools", purpose: "Retained tool routes", draws: [], verbs: [] },
};

export type FrameProps = { children: ReactNode; renderRoute: (body: ReactNode) => ReactNode };

/** Root furniture: the top chrome over the workspace. Caption clearance and compact are solved
 * here for every frame. `bar` is the frame's own top chrome (default the AppBar; `null` omits it);
 * whatever it draws in the caption row wears `pe-frame-caption` and reads `useCaptionOverflow`. */
export function FrameRoot({
  bar = <AppBar />,
  children,
}: {
  bar?: ReactNode;
  children: ReactNode;
}) {
  const host = useSurfaceHost();
  const root = useFrameSolve(null, "frame:root", host.titlebarArea);
  useCaptionVariables(root.solution.caption, root.viewport, host.overlay);
  return (
    <FrameCompact value={root.solution.compact}>
      <div ref={root.host} className="flex h-dvh min-h-0 min-w-0 flex-col">
        {bar}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <div
            className="flex min-h-0 min-w-0 flex-1 flex-col overflow-auto overscroll-none"
            data-app-content
          >
            <SituationPinnedControl />
            {children}
          </div>
        </div>
      </div>
    </FrameCompact>
  );
}

export function Frame(props: FrameProps) {
  return (
    <FrameRoot>
      <Dock {...props} />
    </FrameRoot>
  );
}

/** The kernel's slots as parts a frame places: Pea's body and head, the tools' body and head, and
 * the Places tabs and their actions. `tools` names the leaf the tools fold to in this frame's pose:
 * docking a route opens it and an empty dock folds it, and the person may still reopen it. */
export function useDockParts(
  { children, renderRoute }: FrameProps,
  dispatch: (act: GraphFrameAct) => void,
  tools = "end",
) {
  const shell = useKernelFrame();
  const tabs = useShellNavigation();
  if (!shell || !tabs) throw Error("The dock requires the shell root");
  const docked = shell.snapshot.slots.some(({ body }) => body === "end");
  useLayoutEffect(() => {
    dispatch({ kind: docked ? "expand" : "fold", leaf: tools });
  }, [docked, dispatch, tools]);
  const router = useRouter();
  const chatAddress = useMemo(
    () =>
      dockChatAddress(
        admittedRouterAddress(router.history),
        () => router.history.location.pathname !== routeAddress("chat").path,
      ),
    [router],
  );
  const chat = leasedRoute("chat");
  if (!chat) throw Error("The dock requires the registered chat route");
  const [peaHead, setPeaHead] = useState<HTMLDivElement | null>(null);
  const [toolHead, setToolHead] = useState<HTMLDivElement | null>(null);
  const pea = useRouterState({
    select: (state) => state.location.pathname === routeAddress("chat").path,
  });
  // A Work pressed on a closed document: its tool says what was kept and how to reconnect, while
  // the source row's remembered Work still finds that document closed. It follows the Place the
  // press opened, whatever conversation is selected.
  const navigate = useNavigate();
  const closed = tabs.closedWork;
  const works = useThreadWorks();
  const reconnect =
    closed &&
    closed.place !== undefined &&
    closed.place === tabs.active?.id &&
    works.of.get(closed.thread)?.documents.find((doc) => doc.id === closed.documentId)
      ?.availability !== "open"
      ? closed
      : null;
  const active = tabs.active?.id ?? null;
  return {
    pea:
      tabs.route || pea ? (
        <PaneFloorBoundary>
          <BandDestination value={{ node: peaHead }}>
            <TypedShell module={chat.module} fingerprint={chat.fingerprint} address={chatAddress} />
          </BandDestination>
        </PaneFloorBoundary>
      ) : (
        children
      ),
    peaHead: <div ref={setPeaHead} className="contents" />,
    tools: (
      <>
        {reconnect && (
          <ClosedWorkBand
            closed={reconnect}
            onOpen={() => void navigate({ to: "/$route", params: { route: "open" } })}
          />
        )}
        <BandDestination value={{ node: toolHead }}>
          <RetainedRoutes {...tabs} renderRoute={renderRoute} />
        </BandDestination>
      </>
    ),
    toolHead: <div ref={setToolHead} className="contents" />,
    tabs: (
      <RouteTabs
        tabs={tabs.tabs}
        active={active}
        onSelect={(tab) => void tabs.select(tab)}
        onClose={(tab) => void tabs.close(tab)}
      />
    ),
    actions: (
      <RouteTabActions
        tabs={tabs.tabs}
        active={active}
        failure={tabs.failure}
        onChat={() => void tabs.chat()}
        onDuplicate={tabs.active ? () => void tabs.duplicate() : null}
        onCloseActive={() => {
          if (tabs.active) void tabs.close(tabs.active);
        }}
      />
    ),
  };
}

export function Dock(props: FrameProps) {
  const frame = useFrameSolve(DOCK, DOCK_POSE);
  const parts = useDockParts(props, frame.dispatch);
  return (
    <div
      ref={frame.host}
      aria-label={SHELL_REGIONS.workspace.label}
      className="flex min-h-0 min-w-0 flex-1 flex-col"
    >
      {/* Pea and tool pages share this owner so navigation cannot destroy unsent drafts. */}
      <GraphLayoutView
        layout={DOCK}
        panes={DOCK_PANES}
        active={() => true}
        frame={frame}
        bodies={{
          start: (body) => body(parts.pea, { ...paneFrame("fill"), tabs: parts.peaHead }),
          end: (body) =>
            body(parts.tools, {
              ...paneFrame("fill"),
              tabs: (
                <>
                  {parts.tabs}
                  {parts.toolHead}
                </>
              ),
              actions: parts.actions,
            }),
        }}
      />
    </div>
  );
}

/** Retained Work for a closed document, saved or never saved: its name, what is kept, the one way
 *  back, and the host's reason. Nothing promises the same file reopens, and the Work never moves
 *  to a replacement document; the tool's verbs stay refused while it is closed. */
function ClosedWorkBand({
  closed,
  onOpen,
}: {
  closed: { document: string | null; intent: string; unfinished: number; reason: string | null };
  onOpen: () => void;
}) {
  return (
    <div data-closed-work="" className="flex shrink-0 flex-col gap-1 p-(--gutter) hairline-b">
      <EmptyState story="scope" exit="reconnect in Revit">
        {`${closed.document ?? "Its document"} is closed`}
      </EmptyState>
      <span className="flex min-w-0 flex-wrap items-center gap-1">
        {closed.unfinished ? (
          <span className={chipRecipe().base()}>{closed.unfinished} unfinished</span>
        ) : null}
        <span className="min-w-0 truncate">{closed.intent}</span>
        <Button label="Open or choose a document in Revit" onClick={onOpen}>
          Open in Revit…
        </Button>
      </span>
      <p className="m-0 t-small text-ink-mute">
        Work is kept, read-only, while its document is closed.
      </p>
      {closed.reason ? <p className="m-0 t-small text-ink-mute">{closed.reason}</p> : null}
    </div>
  );
}

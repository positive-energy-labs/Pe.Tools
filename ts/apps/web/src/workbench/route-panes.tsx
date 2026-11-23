import { useMemo, useState, type ReactNode } from "react";
import { useNavigate, useRouter, useRouterState } from "@tanstack/react-router";
import { routeAddress } from "@pe/agent-contracts";
import { TypedShell } from "../shell/typed-shell";
import { leasedRoute } from "../shell/builtin-contributions";
import { dockChatAddress } from "./hosted-route";
import { admittedRouterAddress } from "../shell/typed-address";
import { BandDestination } from "#/navigation/route-controls";
import { EmptyState } from "@pe/kit/lang/empty";
import { Button } from "@pe/kit/lang/button";
import { chipRecipe } from "@pe/kit/lang/chip";
import { PaneFloorBoundary } from "@pe/kit/lang/pane-resize";
import { useThreadWorks } from "#/workbench/thread-work";
import { GraphLayoutView } from "@pe/kit";
import { RetainedRoutes, useKernelFrame, useShellNavigation } from "#/shell/kernel-root";
import { RouteTabActions, RouteTabs } from "./route-tabs";
import { paneFrame } from "@pe/web-kernel/route/body";
import { writeLayoutState } from "#/shell/layout-state";

/** Where the dock keeps its device layout (the Pea fold); the Pea width keeps its own key. */
const DOCK_LAYOUT = "pe.dock";

/** Pea starts, connected tools end. Retained route bodies stay mounted behind the tools rail. */
export function RouteDock({
  children,
  renderRoute,
}: {
  children: ReactNode;
  renderRoute: (body: ReactNode) => ReactNode;
}) {
  const shell = useKernelFrame();
  const tabs = useShellNavigation();
  if (!shell || !tabs) throw Error("RouteDock requires the shell root");
  const { frame, view, snapshot } = shell;
  const layout = snapshot.layout;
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
  const strip = (
    <RouteTabs
      tabs={tabs.tabs}
      active={active}
      onSelect={(tab) => void tabs.select(tab)}
      onClose={(tab) => void tabs.close(tab)}
    />
  );
  return (
    <>
      {/* Pea and tool pages share this owner so navigation cannot destroy unsent drafts. */}
      <GraphLayoutView
        layout={layout.dock}
        panes={Object.fromEntries(
          layout.slots.map(({ body }) => [
            body,
            {
              label: body === "start" ? "pea" : "tools",
              purpose: body === "start" ? "Conversation" : "Retained tool routes",
              draws: [],
              verbs: [],
            },
          ]),
        )}
        active={() => true}
        state={{
          panes: layout.panes,
          onChange: (next) => {
            if (frame.dispatch(view, { kind: "layout", value: next }).kind === "applied")
              writeLayoutState(DOCK_LAYOUT, { pea: { folded: next.start?.folded === true } });
          },
        }}
        bodies={{
          start: (frame) =>
            frame(
              tabs.route || pea ? (
                <PaneFloorBoundary>
                  <BandDestination value={{ node: peaHead }}>
                    <TypedShell
                      module={chat.module}
                      fingerprint={chat.fingerprint}
                      address={chatAddress}
                    />
                  </BandDestination>
                </PaneFloorBoundary>
              ) : (
                children
              ),
              {
                ...paneFrame("fill"),
                tabs: <div ref={setPeaHead} className="contents" />,
              },
            ),
          end: (frame) =>
            frame(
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
              </>,
              {
                ...paneFrame("fill"),
                tabs: (
                  <>
                    {strip}
                    <div ref={setToolHead} className="contents" />
                  </>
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
              },
            ),
        }}
      />
    </>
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

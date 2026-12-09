import { historyOf } from "#/route/address-transport";
import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { GraduationCap, Settings2 } from "lucide-react";
import { useRouter, useRouterState } from "@tanstack/react-router";
import { routeAddress } from "@pe/agent-contracts";
import { routeManifest } from "@pe/agent-contracts/route-manifest";
import { EmptyState } from "@pe/kit/lang/empty";
import { Scroll } from "@pe/kit/lang/scroll";
import { Button } from "@pe/kit/lang/button";
import { OutcomeDetails } from "@pe/kit/lang/outcome";
import { chipRecipe } from "@pe/kit/lang/chip";
import { Pane, PaneFloorBoundary, PaneSplit, piece } from "@pe/kit/lang/pane";
import { fixtureName } from "@pe/web-kernel/shell/fixture-name";
import { TypedShell } from "#/shell/typed-shell";
import { leasedRoute } from "#/shell/builtin-contributions";
import { admittedRouterAddress } from "#/shell/typed-address";
import { RetainedRoutes, useShellNavigation } from "#/shell/kernel-root";
import { ShellLineScope, useShellLine } from "./line-scope";
import { noRunningRevit } from "#/machine/model";
import { useMachineSlice } from "#/machine/use-machine";
import { dockChatAddress } from "#/workbench/hosted-route";
import { useThreadWorks } from "#/workbench/thread-work";
import { BandDestination } from "#/navigation/route-controls";
import { useSurfaceHost } from "#/navigation/surface-host";
import { SHELL_REGIONS } from "#/route/teaching";
import { HELP_CHORD, TutorialFace } from "#/route/help";
import { SettingsProjection, useSettingsProjection } from "#/navigation/options";
import { useScopeKeys } from "@pe/kit/keys";
import { DeskDoors, useDeskDoor, useFace } from "./desk";
import { FrameCompact, useCaptionVariables } from "./measure";
import { useFrameSolve } from "./pose";
import { SentenceLine } from "./line-sentence";
import { Desk, DeskStateContext, useDeskState } from "./desk/desk";
import { RegisterFind } from "./find";
import { TrayChrome } from "#/navigation/window-chrome";
import { SHEETS } from "./sheets";
import "./frame.css";
import "./r4.css";

const manifestByKey = new Map<string, (typeof routeManifest)[number]>(
  routeManifest.map((entry) => [entry.key, entry]),
);

type FrameProps = { children: ReactNode; renderRoute: (body: ReactNode) => ReactNode };

export function R4Frame(props: FrameProps) {
  const host = useSurfaceHost();
  const navigation = useShellNavigation();
  const failure = navigation?.failure;
  const root = useFrameSolve(null, "frame:root", host.titlebarArea);
  useCaptionVariables(root.solution.caption, root.viewport, host.overlay);
  const face = useFace();
  const desk = useDeskState();
  // Alt+/ turns the front surface to its Tutorial and back, from anywhere, the composer included.
  useScopeKeys(
    [
      {
        hotkey: HELP_CHORD.hotkey,
        label: HELP_CHORD.label,
        callback: () => void face.toggle("tutorial"),
        options: { ignoreInputs: false },
      },
    ],
    document.documentElement,
  );
  return (
    <FrameCompact value={root.solution.compact}>
      <DeskStateContext value={desk}>
        <DeskDoors value={desk}>
          <ShellLineScope compact={root.solution.compact}>
            <div ref={root.host} className="flex h-dvh min-h-0 min-w-0 flex-col">
              <TrayChrome />
              <SentenceLine />
              <div
                className="relative isolate flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
                data-app-content
              >
                {failure && (
                  <div className="px-3 py-1">
                    <p role="alert" className="m-0">
                      {navigation?.retry ? failure : "This tool didn’t open."}
                    </p>
                    {!navigation?.retry && <OutcomeDetails detail={failure} />}
                    {navigation?.retry && (
                      <Button
                        kind="nav"
                        direction="forward"
                        label={navigation.retryLabel ?? "Try again"}
                        onPress={navigation.retry}
                      >
                        {navigation.retryLabel ?? "Try again"}
                      </Button>
                    )}
                  </div>
                )}
                <Page {...props} />
                <RegisterFind />
              </div>
            </div>
          </ShellLineScope>
        </DeskDoors>
      </DeskStateContext>
    </FrameCompact>
  );
}

function Page(props: FrameProps) {
  const frame = useFrameSolve(SHEETS, "frame:r4");
  const parts = useDockParts(props);
  const navigation = useShellNavigation();
  const place = navigation?.active?.id;
  const route = navigation?.route;
  const settings = useSettingsProjection({ subject: route ?? undefined, appearance: false });
  const hasSettingsFace = !!route && settings.sections.length > 0;
  const line = useShellLine();
  // A Place put up, or Pea's open of one, reveals a folded tools pane: the open asked for that
  // tool. With no tool the pane is the whole desk, so nothing folds it back.
  const opened = navigation?.peaOpens ?? 0;
  const { dispatch } = frame;
  // Once per Place put up and once per Pea open: StrictMode's second run never undoes the
  // person's own fold.
  const last = useRef<{ place?: string | null; opened: number }>({ opened: 0 });
  useLayoutEffect(() => {
    const seen = last.current;
    const fresh = opened !== seen.opened;
    seen.opened = opened;
    const moved = place !== seen.place;
    seen.place = place;
    if (place && (moved || fresh)) dispatch({ kind: "expand", leaf: "end" });
  }, [place, opened, dispatch]);
  const column = (content: ReactNode, block: ReactNode, id?: string | null, foot?: ReactNode) => (
    <div
      className="flex min-h-0 min-w-0 flex-1 flex-col"
      {...(id && piece(`tool:${id}`, { travel: "fade" }))}
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">{content}</div>
      <div data-r4-block="">
        <div data-r4-band="">{block}</div>
        {foot}
      </div>
    </div>
  );
  const dockSplit = frame.solution.splits["route-dock"];
  const dockFolded = frame.solution.folded.includes("end")
    ? ("start" as const)
    : frame.solution.folded.includes("start")
      ? ("end" as const)
      : null;
  const dockSolved = dockSplit
    ? ({
        mode: dockFolded ? "rail" : dockSplit.mode === "stack" ? "stack" : "fit",
        size: dockSplit.sizes[1],
        floor: dockSplit.minimums[1],
        folded: dockFolded,
      } as const)
    : undefined;
  return (
    <div
      data-r4-desk=""
      data-surface="desk"
      inert={!!line.state.find}
      className="flex min-h-0 min-w-0 flex-1 flex-col"
    >
      <div
        ref={frame.host}
        aria-label={SHELL_REGIONS.workspace.label}
        className="flex min-h-0 min-w-0 flex-1 flex-col"
      >
        <PaneSplit
          id="route-dock"
          axis="horizontal"
          grow
          ground="desk"
          resizeReveal="interaction"
          solved={dockSolved}
          resize={{
            target: "end",
            defaultSize: SHEETS.kind === "split" ? SHEETS.size : 420,
            minSize: SHEETS.kind === "split" ? (SHEETS.minSize ?? 320) : 320,
            minOtherSize: SHEETS.kind === "split" ? SHEETS.minOtherSize : 420,
            size: dockSplit?.sizes[1],
            onSizeChange: (size) => frame.dispatch({ kind: "size", split: "route-dock", size }),
            collapse: {
              start: { title: "tools", collapseBelow: 420 },
              end: { title: "pea" },
              collapsed: dockFolded,
              onCollapsedChange: (side) => {
                const leaf = (side ?? dockFolded) === "start" ? "end" : "start";
                frame.dispatch({ kind: side ? "fold" : "expand", leaf });
              },
            },
          }}
          start={
            <Pane scroll="clip" flush ground="desk" head={false}>
              <Desk
                sheet={column(
                  <ToolFaces
                    settings={hasSettingsFace ? <SettingsProjection projection={settings} /> : null}
                  >
                    {parts.tools}
                  </ToolFaces>,
                  parts.toolHead,
                  place,
                  <FaceDoors hasSettingsFace={hasSettingsFace} />,
                )}
                pane={frame.solution.splits["route-dock"]?.sizes[0] ?? 0}
                floor={frame.minimums.end?.width ?? 0}
              />
            </Pane>
          }
          end={
            <Pane scroll="clip" flush ground="sheet" head={false}>
              {column(parts.pea, parts.peaHead)}
            </Pane>
          }
        />
      </div>
    </div>
  );
}

function useDockParts({ children, renderRoute }: FrameProps) {
  const tabs = useShellNavigation();
  if (!tabs) throw Error("The dock requires the shell root");
  const router = useRouter();
  const chatAddress = useMemo(
    () =>
      dockChatAddress(
        admittedRouterAddress(historyOf(router)),
        () => historyOf(router).location.pathname !== routeAddress("chat").path,
      ),
    [router],
  );
  const chat = leasedRoute("chat");
  if (!chat) throw Error("The dock requires the registered chat route");
  const [peaHead, setPeaHead] = useState<HTMLDivElement | null>(null);
  const [toolHead, setToolHead] = useState<HTMLDivElement | null>(null);
  const { pea, standalone } = useRouterState({
    select: (state) => ({
      pea: state.location.pathname === routeAddress("chat").path || state.location.pathname === "/",
      standalone: fixtureName(state.location.search) !== null || state.location.search.at != null,
    }),
  });
  // A Work pressed on a closed document: its tool says what was kept and how to reconnect, while
  // the source row's remembered Work still finds that document closed. It follows the Place the
  // press opened, whatever conversation is selected.
  const { allDocuments } = useShellLine();
  const desk = useDeskDoor();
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
  const needs = tabs.route ? manifestByKey.get(tabs.route)?.needs : undefined;
  const noRevit = useMachineSlice(noRunningRevit);
  const missingDocument =
    !standalone &&
    !reconnect &&
    needs === "project" &&
    (noRevit || !tabs.document.busy) &&
    !tabs.document.bound &&
    !tabs.target &&
    !tabs.currentWork &&
    !allDocuments.some((doc) => !doc.family);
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
        {reconnect && <ClosedWorkBand closed={reconnect} onOpen={() => desk?.reveal()} />}
        {missingDocument && (
          <div className="grid flex-1 place-content-center justify-items-center gap-2 p-(--gutter) text-center">
            <p className="m-0">Open a Revit document to use this tool.</p>
            <Button label="Open in Revit" onClick={() => desk?.reveal()}>
              Open in Revit
            </Button>
          </div>
        )}
        <div className={missingDocument ? "hidden" : "contents"} inert={missingDocument}>
          <BandDestination value={{ node: toolHead }}>
            <RetainedRoutes {...tabs} renderRoute={renderRoute} />
          </BandDestination>
        </div>
      </>
    ),
    toolHead: <div ref={setToolHead} className="contents" />,
  };
}

/** The up tool's sheet shows its face: the tool, its Tutorial or its own settings. The tool stays
 *  mounted under a face, so turning back loses nothing. */
function ToolFaces({ children, settings }: { children: ReactNode; settings: ReactNode }) {
  const { face } = useFace();
  const route = useShellNavigation()?.route;
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const name = (route && manifestByKey.get(route)?.title) ?? "This tool";
  const shown = route && (face !== "settings" || settings) ? face : "tool";
  return (
    <>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col" hidden={shown !== "tool"}>
        {children}
      </div>
      {shown !== "tool" && (
        <Scroll className="flex-1">
          {shown === "tutorial" ? (
            <TutorialFace name={name} pathname={pathname} />
          ) : (
            <div data-tool-settings="" className="flex flex-col gap-3 px-8 py-6">
              <h1 className="t-title">{name} settings</h1>
              {settings}
            </div>
          )}
        </Scroll>
      )}
    </>
  );
}

/** The sheet's face doors, pressed while their face is shown. */
function FaceDoors({ hasSettingsFace }: { hasSettingsFace: boolean }) {
  const { face, toggle } = useFace();
  const route = useShellNavigation()?.route;
  if (!route) return null;
  const name = manifestByKey.get(route)?.title ?? "this tool";
  return (
    <span data-face-doors="" role="group" aria-label={`${name} views`}>
      <Button
        kind="quiet"
        icon={GraduationCap}
        pressed={face === "tutorial"}
        aria-keyshortcuts={HELP_CHORD.hotkey}
        label={face === "tutorial" ? `Back to ${name} (Alt+/)` : `Tutorial for ${name} (Alt+/)`}
        onClick={() => void toggle("tutorial")}
      />
      {hasSettingsFace && (
        <Button
          kind="quiet"
          icon={Settings2}
          pressed={face === "settings"}
          label={face === "settings" ? `Back to ${name}` : `${name} settings`}
          onClick={() => void toggle("settings")}
        />
      )}
    </span>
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
      <OutcomeDetails detail={closed.reason} />
    </div>
  );
}

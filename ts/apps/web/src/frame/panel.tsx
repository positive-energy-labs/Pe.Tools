import { useState } from "react";
import { useRouterState } from "@tanstack/react-router";
import { Settings2 } from "lucide-react";
import { Button } from "@pe/kit/lang/button";
import { IndexTabs } from "@pe/kit/lang/index-tabs";
import { KeyHint } from "@pe/kit/lang/key-hint";
import { moveGroup } from "@pe/kit/lang/move";
import { Scroll } from "@pe/kit/lang/scroll";
import { TeachLive, TeachPage, TeachReference, useTeaching } from "@pe/kit/lang/use-teach";
import { SettingsBody } from "#/machine/body";
import type { GroupKey } from "#/machine/model";
import { useMachine } from "#/machine/use-machine";
import { SettingsProjection } from "#/navigation/options";
import { SettingsActions } from "#/navigation/options-actions";
import { useSurfaceHost } from "#/navigation/surface-host";
import { TutorialWorld } from "#/route/help";
import { referenceTeaching } from "#/route/teaching";
import { PANEL_PAGES, type PanelPage } from "#/shell/line";
import { useShellLine } from "#/shell/line-scope";
import { RegisterDesk } from "./register-desk";
import "./panel.css";

const PAGE_WORDS: Record<PanelPage, string> = {
  documents: "Desk",
  tutorial: "Tutorial",
  settings: "Settings",
};
const tabs = PANEL_PAGES.map((key) => ({ key, label: PAGE_WORDS[key] }));

export function PanelSettingsButton({ compact }: { compact: boolean }) {
  const line = useShellLine();
  return (
    <Button
      kind="quiet"
      label="Settings"
      icon={Settings2}
      pressed={line.state.panel?.page === "settings"}
      onClick={() =>
        line.state.panel?.page === "settings" ? line.closePanel() : line.openPanel("settings")
      }
    >
      {compact ? "Settings" : null}
    </Button>
  );
}

export function ControlPanel() {
  const line = useShellLine();
  const open = line.state.panel;
  if (!open && line.onTool) return null;
  const page = open?.page ?? "documents";
  const desk = page === "documents";
  return (
    <div
      role={line.onTool ? "dialog" : undefined}
      aria-label={`Control panel: ${PAGE_WORDS[page]}`}
      data-r4-panel=""
      data-panel={page}
      data-surface="desk"
      style={{ viewTransitionName: moveGroup.desk }}
      className="absolute inset-0 z-(--z-modal) flex flex-col"
    >
      <div data-panel-tabs="">
        <IndexTabs
          label="Control panel pages"
          value={page}
          onChange={(key) => line.openPanel(key)}
          panel="panel-sheet"
          tabs={tabs}
          end={
            line.onTool && (
              <Button kind="quiet" label="Back to the page (Esc)" onClick={line.closePanel}>
                Back to the page <KeyHint>Esc</KeyHint>
              </Button>
            )
          }
        />
      </div>
      <div data-panel-body="" style={desk ? { viewTransitionName: moveGroup.boards } : undefined}>
        {desk ? (
          <div
            id="panel-sheet"
            role="tabpanel"
            aria-labelledby="index-tab-documents"
            className="flex min-h-0 flex-1 flex-col"
          >
            <RegisterDesk focus={open?.focus ?? null} />
          </div>
        ) : (
          <div data-panel-page={page} style={{ viewTransitionName: moveGroup.sheet }}>
            <article
              id="panel-sheet"
              role="tabpanel"
              aria-labelledby={`index-tab-${page}`}
              data-material="sheet"
              data-surface="page"
              data-panel-sheet=""
            >
              <Scroll data-panel-scroll="" className="flex-1">
                {page === "settings" ? <Settings /> : <Tutorial />}
              </Scroll>
            </article>
          </div>
        )}
      </div>
    </div>
  );
}

function Settings() {
  const { reading, fixture } = useMachine();
  const { surface } = useSurfaceHost();
  const line = useShellLine();
  const [group, setGroup] = useState<GroupKey | null>();
  return (
    <div data-settings-page="">
      <section aria-labelledby="settings-app">
        <h2 id="settings-app" className="t-title">
          This app
        </h2>
        <SettingsProjection />
        <SettingsActions close={line.closePanel} />
      </section>
      <section aria-labelledby="settings-machine">
        <h2 id="settings-machine" className="t-title">
          This machine
        </h2>
        <SettingsBody
          reading={reading}
          fixture={fixture}
          shell={surface}
          group={group}
          onGroup={setGroup}
          appearance={false}
        />
      </section>
    </div>
  );
}

function Tutorial() {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  return (
    <div data-r4-tutorial="">
      <TeachPage value={pathname}>
        <TeachReference value={referenceTeaching(pathname)}>
          <TeachLive value={false}>
            <TutorialFacts pathname={pathname} />
          </TeachLive>
        </TeachReference>
      </TeachPage>
    </div>
  );
}

function TutorialFacts({ pathname }: { pathname: string }) {
  return <TutorialWorld facts={useTeaching()} pathname={pathname} />;
}

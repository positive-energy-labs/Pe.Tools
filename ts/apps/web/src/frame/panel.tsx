import { useRouterState } from "@tanstack/react-router";
import { Button } from "@pe/kit/lang/button";
import { KeyHint } from "@pe/kit/lang/key-hint";
import { piece } from "@pe/kit/lang/move";
import { Scroll } from "@pe/kit/lang/scroll";
import { TutorialFace } from "#/route/help";
import { useFace } from "#/shell/desk";
import { useShellLine } from "#/shell/line-scope";
import { RegisterDesk } from "./register-desk";
import "./panel.css";

export function ControlPanel() {
  const line = useShellLine();
  const { face } = useFace();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const open = line.state.panel;
  if (!open && line.onTool) return null;
  // At Home the desk is the front surface, so the Tutorial face replaces its body.
  const tutorial = !line.onTool && face === "tutorial";
  return (
    <div
      role={line.onTool ? "dialog" : undefined}
      aria-label="Desk"
      data-r4-panel=""
      data-panel="documents"
      data-surface="desk"
      {...piece("desk", { travel: "fade" })}
      className="absolute inset-0 z-(--z-modal) flex flex-col"
    >
      <div data-panel-tabs="" className="flex items-center justify-between">
        <b>Desk</b>
        {line.onTool && (
          <Button kind="quiet" label="Back to the page (Esc)" onClick={line.closePanel}>
            Back to the page <KeyHint>Esc</KeyHint>
          </Button>
        )}
      </div>
      <div data-panel-body="">
        {tutorial ? (
          <Scroll className="flex-1">
            <TutorialFace name="Desk" pathname={pathname} />
          </Scroll>
        ) : (
          <RegisterDesk focus={open?.focus ?? null} />
        )}
      </div>
    </div>
  );
}

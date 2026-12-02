import { historyOf } from "#/route/address-transport";
/**
 * Machine attention and feedback exist once around every surface's route outlet; the Tutorial is a
 * face of the front surface (`frame/desk`), not a dialog here.
 * Their doors are projections in the shared topbar, not separate floating controls.
 * The receipt card has its own shell. A web surface with no tray following can raise OS notifications.
 */
import { useRouter, useRouterState } from "@tanstack/react-router";
import { InstallScrim } from "#/machine/install-scrim";
import { FeedbackPicker } from "#/components/feedback-picker";
import { MachineAttention } from "#/machine/attention";
import { OsNotices } from "#/machine/os-notices";
import { TanStackRouterDevtoolsPanel } from "@tanstack/react-router-devtools";
import { TanStackDevtools } from "@tanstack/react-devtools";
import { OwnerInspector } from "#/state/owner-inspector";

function AppChrome() {
  const history = historyOf(useRouter());
  return (
    <>
      <MachineAttention />
      <OsNotices history={history} />
      <FeedbackPicker hideTrigger />
    </>
  );
}

function AppDevtools({ shell }: { shell?: string }) {
  if (shell === "tray") return null;
  return (
    <TanStackDevtools
      // The bottom corners belong to the product's own chrome (feedback left, machine chip right);
      // the right edge's middle is the chat rail's (centred lens); the dev-only trigger waits, fixed
      // and hidden until hover, on the left edge's middle.
      config={{ position: "middle-left", triggerMode: "fixed", hideUntilHover: true }}
      plugins={[
        { name: "Tanstack Router", render: <TanStackRouterDevtoolsPanel /> },
        { name: "Route owners", render: <OwnerInspector /> },
      ]}
    />
  );
}

export function AppUtilities() {
  const shell = useRouterState({ select: (state) => String(state.location.search.shell ?? "") });
  return (
    <>
      <AppChrome />
      <InstallScrim />
      <AppDevtools shell={shell} />
    </>
  );
}

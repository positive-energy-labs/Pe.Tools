import { historyOf } from "#/route/url";
import { useRouter, useRouterState } from "@tanstack/react-router";
import { InstallScrim } from "#/machine/install-scrim";
import { FeedbackPicker } from "#/components/feedback-picker";
import { MachineAttention } from "#/machine/attention";
import { OsNotices } from "#/machine/os-notices";
import { TanStackRouterDevtoolsPanel } from "@tanstack/react-router-devtools";
import { TanStackDevtools } from "@tanstack/react-devtools";

function AppChrome() {
  const history = historyOf(useRouter());
  return (
    <>
      <MachineAttention />
      <OsNotices history={history} />
      <FeedbackPicker />
    </>
  );
}

function AppDevtools({ shell }: { shell?: string }) {
  if (shell === "tray") return null;
  return (
    <TanStackDevtools
      config={{ position: "middle-left", triggerMode: "fixed", hideUntilHover: true }}
      plugins={[{ name: "Tanstack Router", render: <TanStackRouterDevtoolsPanel /> }]}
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

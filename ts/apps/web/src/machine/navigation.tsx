import { useAddressVisit } from "#/route/address-transport";
import { Button } from "@pe/kit/lang/button";
import { useDestination } from "#/navigation/state";
import { chipText, runtimeIdentity, settingsDestination } from "./model";
import { useMachine } from "./use-machine";

/** Help enters the same Settings address as search and the tray's Settings door. */
export function SettingsHelpTrigger({ onOpen }: { onOpen?: () => void }) {
  const { reading, fixture } = useMachine();
  const go = useDestination();
  const visit = useAddressVisit();
  const chip = chipText(reading, fixture);
  return (
    <Button
      kind="quiet"
      label="Settings"
      reason={runtimeIdentity(reading, fixture).detail}
      onClick={() => {
        onOpen?.();
        go(settingsDestination(), visit());
      }}
    >
      Settings
      {/* The line sheds the chip first: the reason above carries the same identity. */}
      {chip ? <span data-shed="1"> · {chip}</span> : null}
    </Button>
  );
}

import { useAddressVisit } from "#/route/url";
import { Button } from "@pe/ui/write";
import { useDestination } from "#/navigation/state";
import { chipText, runtimeIdentity, settingsDestination } from "./model";
import { useMachine } from "./use-machine";

export function SettingsHelpTrigger({ onOpen }: { onOpen?: () => void }) {
  const { reading, fixture } = useMachine();
  const go = useDestination();
  const visit = useAddressVisit();
  const chip = chipText(reading, fixture);
  return (
    <Button
      kind="quiet"
      label="Settings"
      hint={runtimeIdentity(reading, fixture).detail}
      onPress={() => {
        onOpen?.();
        go(settingsDestination(), visit());
      }}
    >
      Settings
      {chip ? <span data-shed="1"> · {chip}</span> : null}
    </Button>
  );
}

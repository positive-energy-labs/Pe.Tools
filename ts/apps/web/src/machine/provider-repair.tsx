import { useAddressVisit } from "#/route/address-transport";
import { laneNeed } from "#/host/agent-lanes";
import { useState } from "react";
import type { Lane } from "@pe/agent-contracts/pea-session";
import { Button } from "@pe/kit/lang/button";
import { useDestination } from "#/navigation/state";
import { applyAgentSettingsAct } from "./agent-settings";
import { providerSettingsDestination } from "./model";
import { laneActLabel } from "./provider-model";

export function LaneRepair({ lane, onNavigate }: { lane: Lane; onNavigate?: () => void }) {
  const go = useDestination();
  const visit = useAddressVisit();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  if (lane.state.is === "off")
    return (
      <span className="shrink-0">
        <Button
          label="Open Settings"
          onClick={() => {
            onNavigate?.();
            go(providerSettingsDestination(lane.id), visit());
          }}
        >
          Settings
        </Button>
      </span>
    );
  const need = laneNeed(lane);
  // A cause only the firm can clear says so in its sentence and offers no button.
  if (!need || need.firm) return null;
  const { act } = need;
  const repair = async () => {
    setBusy(true);
    setError(undefined);
    try {
      if (act === "check-again" || act === "install" || act === "sign-in")
        await applyAgentSettingsAct({ kind: act, instanceId: lane.id });
      if (act !== "check-again") {
        onNavigate?.();
        go(providerSettingsDestination(lane.id), visit());
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not complete the engine action.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <span
      className="flex shrink-0 flex-col items-start"
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <Button
        label={laneActLabel[act]}
        refusal={busy ? "Working" : undefined}
        onClick={() => void repair()}
      >
        {laneActLabel[act]}
      </Button>
      {error ? (
        <span role="alert" className="t-small">
          {error}
        </span>
      ) : null}
    </span>
  );
}

import { useState } from "react";
import type { Lane } from "@pe/agent-contracts/pea-session";
import { Button } from "@pe/kit/lang/button";
import { engineDetail } from "#/host/agent-lanes";
import { useDestination } from "#/navigation/state";
import { applyAgentSettingsAct } from "./agent-settings";
import { providerSettingsDestination } from "./model";
import { laneActLabel } from "./provider-model";

export function LaneRepair({ lane, onNavigate }: { lane: Lane; onNavigate?: () => void }) {
  const go = useDestination();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  if (lane.state.is === "off")
    return (
      <span className="shrink-0">
        <Button
          kind="quiet"
          label="Open Settings"
          onClick={() => {
            onNavigate?.();
            go(providerSettingsDestination(lane.id));
          }}
        >
          Settings
        </Button>
      </span>
    );
  if (lane.state.is !== "needs") return null;
  const { act } = lane.state;
  const repair = async () => {
    setBusy(true);
    setError(undefined);
    try {
      if (act === "check-again" || act === "install" || act === "sign-in")
        await applyAgentSettingsAct({ kind: act, instanceId: lane.id });
      if (act !== "check-again") {
        onNavigate?.();
        go(providerSettingsDestination(lane.id));
      }
    } catch (cause) {
      setError(
        cause instanceof Error
          ? engineDetail(cause.message)
          : "Could not complete the engine action.",
      );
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
        kind="quiet"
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

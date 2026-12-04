import { useAddressVisit } from "#/route/address-transport";
import { laneNeed } from "#/host/agent-lanes";
import { useState } from "react";
import type { AgentSettingsAct } from "@pe/agent-contracts/agent-settings";
import type { Lane } from "@pe/agent-contracts/pea-session";
import { Button } from "@pe/kit/lang/button";
import { useShellNavigation } from "#/shell/places-navigation";
import { useAgentSettings } from "./agent-settings";
import { isProviderInstalling, isProviderSigningIn, laneActLabel } from "./provider-model";
import { ProviderSignInFlow } from "./provider-parts";

export function LaneRepair({ lane, onNavigate }: { lane: Lane; onNavigate?: () => void }) {
  const navigation = useShellNavigation();
  const visit = useAddressVisit();
  const [started, setStarted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const { snapshot, apply } = useAgentSettings(started);
  const need = laneNeed(lane);
  const act = lane.state.is === "off" ? "enable-provider" : need?.firm ? undefined : need?.act;
  if (!act) return null;
  const label = act === "enable-provider" ? "Switch on" : laneActLabel[act];
  const provider = snapshot?.providers?.find(({ id }) => id === lane.id);
  const installation = provider?.installation;
  const installing = provider && isProviderInstalling(provider) ? installation : undefined;
  const signingIn = provider && isProviderSigningIn(provider) ? provider.signIn : undefined;
  const issue =
    error ??
    (act === "install" && installation?.phase === "failed" ? installation.message : undefined) ??
    (act === "sign-in" && provider?.signIn?.phase === "failed"
      ? provider.signIn.message
      : undefined);
  const save = async (request: AgentSettingsAct) => {
    setBusy(true);
    setError(undefined);
    try {
      await apply(request);
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not complete the engine action.");
      return false;
    } finally {
      setBusy(false);
    }
  };
  const operationId = installing?.operationId;
  const repair = () => {
    if (act === "add-key" || act === "fix-gateway") {
      onNavigate?.();
      void navigation?.open(visit(), "settings", { section: "pea", lane: lane.id }, {});
      return;
    }
    if (act === "install" || act === "sign-in") setStarted(true);
    if (act === "enable-provider") void save({ kind: act, instanceId: lane.id, enabled: true });
    else if (act === "check-again") void save({ kind: act, instanceId: lane.id });
    else void save({ kind: act, instanceId: lane.id });
  };
  return (
    <div
      className="flex shrink-0 flex-col items-start"
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      {signingIn ? (
        <ProviderSignInFlow instanceId={lane.id} state={signingIn} save={save} locked={busy} />
      ) : operationId ? (
        <Button
          label="Cancel installation"
          refusal={busy ? "Working" : undefined}
          onClick={() =>
            void save({
              kind: "cancel-install",
              instanceId: lane.id,
              operationId,
            })
          }
        >
          Cancel installation
        </Button>
      ) : (
        <Button label={label} refusal={busy ? "Working" : undefined} onClick={repair}>
          {label}
        </Button>
      )}
      {issue ? (
        <span role="alert" className="t-small">
          {issue}
        </span>
      ) : null}
    </div>
  );
}

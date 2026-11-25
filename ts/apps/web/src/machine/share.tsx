/** Sharing: the host-owned switches, then what the host observed. */
import { useState } from "react";
import type { Machine } from "@pe/agent-contracts";
import { OutcomeDetails, OutcomeLine } from "@pe/kit/lang/outcome";
import { SwitchRow } from "@pe/kit/lang/switch-row";
import { switchRemoteAdministration, switchShare } from "#/host/machine";
import { hhmm } from "./model";
import { SEED_REFUSAL } from "./use-machine";
import { DeviceSettings, useLocalDevice } from "./devices";

const NEEDS_TAILSCALE =
  "Sharing needs Tailscale. Install it from tailscale.com/download, then sign in.";

function ShareStatus({ machine }: { machine: Machine }) {
  const share = machine.share;
  if (!share)
    return (
      <div>
        <p data-tone="caution">Sharing status is unavailable. Check the connection to Tools.</p>
        <OutcomeDetails detail={machine.legs.share?.error} />
      </div>
    );
  return (
    <div className="flex flex-col gap-1" aria-label="share status">
      <p>
        {share.state === "needs-tailscale"
          ? NEEDS_TAILSCALE
          : share.state === "refused"
            ? share.refusal?.code === "share.installed-only"
              ? "Sharing is available in the installed app."
              : "Tools couldn’t verify sharing."
            : share.state === "unknown"
              ? "Tools hasn’t confirmed whether sharing is on."
              : share.desired !== share.state
                ? `Sharing is ${share.state}. A request to turn it ${share.desired} was recorded.`
                : `Sharing is ${share.state}.`}
      </p>
      {share.state === "refused" && (
        <OutcomeDetails
          detail={JSON.stringify({ desired: share.desired, ...share.refusal }, null, 2)}
        />
      )}
      {share.url && <span className="face-mono break-all">{share.url}</span>}
      {share.state === "on" &&
        (share.callers.length ? (
          <div className="flex flex-col" aria-label="callers">
            {share.callers
              .slice(-5)
              .reverse()
              .map((caller) => (
                <span key={`${caller.login}-${caller.door}`} className="flex gap-2">
                  <span className="face-mono">{caller.login}</span>
                  <span className="text-ink-2">
                    {caller.door} · last seen {hhmm(caller.lastAtUtc)}
                  </span>
                </span>
              ))}
          </div>
        ) : (
          <span className="text-ink-2">No connection activity has been recorded.</span>
        ))}
      {share.refused.length > 0 && (
        <div>
          <span data-tone="caution">
            Tools blocked {share.refused.length} connection request
            {share.refused.length === 1 ? "" : "s"}.
          </span>
          <OutcomeDetails detail={JSON.stringify(share.refused, null, 2)} />
        </div>
      )}
    </div>
  );
}

export function ShareSettings({
  machine,
  fixture,
  stale,
}: {
  machine: Machine;
  fixture: boolean;
  stale: boolean;
}) {
  const [error, setError] = useState<string | null>(null);
  const local = useLocalDevice();
  const share = machine.share;
  if (!share) return <ShareStatus machine={machine} />;
  const unavailable = fixture
    ? SEED_REFUSAL
    : stale
      ? "Sharing status is out of date. This switch is unavailable."
      : !local
        ? "Change this setting on the computer running Tools."
        : null;
  const change = (action: Promise<void>) => {
    setError(null);
    void action.catch((caught: unknown) => setError(String(caught)));
  };
  return (
    <div className="flex flex-col gap-5" aria-label="sharing settings">
      <div className="flex flex-col gap-3">
        <SwitchRow
          label="Share over tailnet"
          checked={share.desired === "on"}
          refusal={unavailable}
          disabled={
            (share.state === "needs-tailscale" || share.state === "refused") &&
            share.desired !== "on"
          }
          says="Makes Tools available on your Tailscale network. Pair a device to control Tools from it."
          onCheckedChange={(on) => change(switchShare(on))}
        />
        <SwitchRow
          label="Allow remote machine administration"
          checked={share.allowRemoteAdministration}
          refusal={unavailable}
          says="Lets paired devices manage Tools and add Revit documents to conversations."
          onCheckedChange={(allowed) => change(switchRemoteAdministration(allowed))}
        />
        <span className="text-ink-2">
          A remote browser adds documents to threads only with remote administration on. Shared
          Pages and captures can be viewed without remote administration.
        </span>
      </div>
      <ShareStatus machine={machine} />
      <DeviceSettings
        refusal={unavailable}
        remoteUrl={share.state === "on" ? share.url : null}
        allowRemoteAdministration={share.allowRemoteAdministration}
      />
      {error && (
        <div>
          <OutcomeLine kind="error" label="Tools couldn’t change sharing." />
          <OutcomeDetails detail={error} />
        </div>
      )}
    </div>
  );
}

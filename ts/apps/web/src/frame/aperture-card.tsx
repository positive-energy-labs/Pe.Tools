/**
 * The Aperture gateway lane (ADR 0068): the one provider setup T3 does not do itself. Pe keeps only
 * the gateway address; T3's settings hold the provider instances it provisions. Standard
 * subscriptions stay in T3's own provider settings, linked here, never repeated.
 */
import { useEffect, useId, useState, useTransition } from "react";
import type { z } from "zod";
import type { httpRoutes } from "@pe/host-contracts/agent/pe-api";
import { Button, Input, OutcomeLine } from "@pe/ui/write";
import { peClient } from "#/host/pe-client";

type ApertureStatus = z.output<(typeof httpRoutes)["aperture.get"]["output"]>;
type Lane = ApertureStatus["lanes"][number];
const T3_PROVIDER_SETTINGS = "/_t3/settings/providers";
const laneWords: Record<Lane["state"], string> = {
  current: "in T3",
  stale: "differs in T3; save to refresh",
  missing: "not in T3; save to add",
  unchecked: "in T3, not checked: the gateway did not answer",
};
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function ApertureCard({ refusal }: { refusal: string | null }) {
  const gatewayId = useId();
  const [status, setStatus] = useState<ApertureStatus | null>(null);
  const [gateway, setGateway] = useState("");
  const [said, setSaid] = useState<{ text: string; detail?: string } | null>(null);
  const [pending, startTransition] = useTransition();
  const show = (next: ApertureStatus) => {
    setStatus(next);
    setGateway(next.gateway ?? "");
  };
  useEffect(() => {
    setStatus(null);
    if (refusal) return;
    let stopped = false;
    void peClient.call("aperture.get", {}).then(
      (next) => !stopped && show(next),
      (error: unknown) =>
        !stopped && setSaid({ text: "Could not read the Aperture lane.", detail: message(error) }),
    );
    return () => {
      stopped = true;
    };
  }, [refusal]);
  const save = () =>
    startTransition(async () => {
      setSaid(null);
      try {
        show(await peClient.call("aperture.put", { body: { gateway: gateway.trim() } }));
        setSaid({ text: "Aperture lanes are in T3." });
      } catch (error) {
        setSaid({ text: "Nothing changed.", detail: message(error) });
      }
    });
  const clear = () =>
    startTransition(async () => {
      setSaid(null);
      try {
        show(await peClient.call("aperture.put", { body: { gateway: null } }));
        setSaid({ text: "Aperture lanes removed from T3." });
      } catch (error) {
        setSaid({ text: "Nothing changed.", detail: message(error) });
      }
    });
  const reading = status?.reading;
  return (
    <div className="flex flex-col gap-2" aria-label="Aperture gateway">
      <span className="font-semibold">Aperture gateway</span>
      <p className="text-ink-2">
        Claude and Codex through your firm’s gateway. Aperture lanes are managed by Pe, so edits
        made directly in T3 revert on start. For your own subscriptions, use{" "}
        <a href={T3_PROVIDER_SETTINGS}>T3 provider settings</a>.
      </p>
      {status && !status.t3 && (
        <p data-tone="caution">Tools is running without T3, so there are no T3 lanes to set.</p>
      )}
      <div>
        <label htmlFor={gatewayId}>Gateway</label>
        <Input
          id={gatewayId}
          className="font-mono"
          value={gateway}
          placeholder={status?.firmGateway ?? "https://aperture.example.ts.net"}
          onChange={(event) => setGateway(event.target.value)}
        />
      </div>
      {reading?.state === "off" ? (
        <p className="text-ink-2">
          Aperture is off for you.
          {status?.firmGateway ? (
            <>
              {" "}
              Your firm’s default is <span className="font-mono">{status.firmGateway}</span> — save
              an address to turn it back on.
            </>
          ) : (
            " Save an address to turn it back on."
          )}
        </p>
      ) : (
        status?.from && (
          <p className="text-ink-2">
            {status.from === "firm" ? "Set by your firm." : "Set by you."} Saving checks the gateway
            first; one that does not answer changes nothing.
          </p>
        )
      )}
      {reading?.state === "unreachable" && <p data-tone="caution">{reading.problem}</p>}
      {reading?.state === "reachable" && (
        <dl className="m-0 grid gap-y-1" style={{ gridTemplateColumns: "auto 1fr" }}>
          {status?.lanes.map((lane) => (
            <div key={lane.family} className="contents">
              <dt className="font-semibold">{lane.label}</dt>
              <dd className="m-0" data-tone={lane.state === "current" ? undefined : "caution"}>
                <span className="font-mono">{reading.models[lane.family]?.join(", ")}</span>{" "}
                <span className="text-ink-2">
                  · {laneWords[lane.state]}
                  {lane.mcp ? " · Aperture MCP" : ""}
                </span>
              </dd>
            </div>
          ))}
          {reading.withheld > 0 && (
            <>
              <dt className="text-ink-2">Not offered</dt>
              <dd className="m-0 text-ink-2">
                {reading.withheld} locked or needing your own sign-in
              </dd>
            </>
          )}
        </dl>
      )}
      {reading?.state !== "reachable" &&
        status?.lanes.map((lane) => (
          <p key={lane.family} className="m-0">
            <span className="font-semibold">{lane.label}</span>{" "}
            <span className="text-ink-2">{laneWords[lane.state]}</span>
          </p>
        ))}
      <div className="flex flex-wrap gap-2">
        <Button
          label="save and refresh Aperture lanes"
          refusal={
            refusal ??
            (!status
              ? "Reading the Aperture lane."
              : !status.t3
                ? "No T3 settings to write."
                : !gateway.trim()
                  ? "Enter the gateway address."
                  : pending
                    ? "Checking the gateway…"
                    : null)
          }
          onPress={save}
        >
          save and refresh
        </Button>
        <Button
          label="clear Aperture gateway and remove lanes"
          refusal={
            refusal ??
            (!status
              ? "Reading the Aperture lane."
              : !status.t3
                ? "No T3 settings to write."
                : !status.gateway && status.lanes.length === 0
                  ? reading?.state === "off"
                    ? "Aperture is already off."
                    : "No Aperture gateway is set."
                  : pending
                    ? "Updating Aperture lanes…"
                    : null)
          }
          onPress={clear}
        >
          clear
        </Button>
      </div>
      {said && <OutcomeLine kind="advisory" text={said.text} detail={said.detail} />}
    </div>
  );
}

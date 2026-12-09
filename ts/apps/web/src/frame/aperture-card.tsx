/**
 * The Aperture gateway lane (ADR 0068): the one provider setup T3 does not do itself. Pe keeps only
 * the gateway address; T3's settings hold the provider instances it provisions. Standard
 * subscriptions stay in T3's own provider settings, linked here, never repeated.
 */
import { useEffect, useRef, useState, useTransition } from "react";
import type { z } from "zod";
import type { httpRoutes } from "@pe/agent-contracts/pe-api";
import { Button } from "@pe/kit/lang/button";
import { Input, Label } from "@pe/kit/lang/input";
import { OutcomeLine } from "@pe/kit/lang/outcome";
import { peClient } from "#/host/pe-client";
import { feed } from "#/work/feed-client";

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
  const [status, setStatus] = useState<ApertureStatus | null>(null);
  const [gateway, setGateway] = useState("");
  const [said, setSaid] = useState<{ text: string; detail?: string } | null>(null);
  const [pending, startTransition] = useTransition();
  const requestSeq = useRef(0);
  const lastSavedGateway = useRef("");
  const inputRef = useRef("");
  const updateGateway = (value: string) => {
    inputRef.current = value;
    setGateway(value);
  };
  const show = (next: ApertureStatus, forceInput = true) => {
    setStatus(next);
    const nextGateway = next.gateway ?? "";
    const isDirty = inputRef.current !== lastSavedGateway.current;
    lastSavedGateway.current = nextGateway;
    if (forceInput || !isDirty) updateGateway(nextGateway);
  };
  useEffect(() => {
    setStatus(null);
    if (refusal) return;
    let stopped = false;
    const load = (syncInput: boolean) => {
      const seq = ++requestSeq.current;
      void peClient.call("aperture.get", {}).then(
        (next) => {
          if (!stopped && seq === requestSeq.current) show(next, syncInput);
        },
        (error: unknown) => {
          if (!stopped && seq === requestSeq.current)
            setSaid({ text: "Could not read the Aperture lane.", detail: message(error) });
        },
      );
    };
    load(true);
    const stopFeed = feed.subscribe({
      fact: ({ event }) => {
        if (event.kind === "reading" && event.key === "settings.machine") load(false);
      },
      gap: () => load(false),
    });
    return () => {
      stopped = true;
      stopFeed();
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
      <Label>
        Gateway
        <Input
          face="mono"
          value={gateway}
          placeholder={status?.firmGateway ?? "https://aperture.example.ts.net"}
          onChange={(event) => updateGateway(event.target.value)}
        />
      </Label>
      {reading?.state === "off" ? (
        <p className="text-ink-2">
          Aperture is off for you.
          {status?.firmGateway ? (
            <>
              {" "}
              Your firm’s default is <span className="face-mono">{status.firmGateway}</span> — save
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
        <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
          {status?.lanes.map((lane) => (
            <div key={lane.family} className="contents">
              <dt className="font-semibold">{lane.label}</dt>
              <dd className="m-0" data-tone={lane.state === "current" ? undefined : "caution"}>
                <span className="face-mono">{reading.models[lane.family]?.join(", ")}</span>{" "}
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
          onClick={save}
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
          onClick={clear}
        >
          clear
        </Button>
      </div>
      {said && <OutcomeLine kind="advisory" label={said.text} detail={said.detail} />}
    </div>
  );
}

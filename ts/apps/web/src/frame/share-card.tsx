import { useEffect, useId, useState, useTransition } from "react";
import type { z } from "zod";
import type { httpRoutes } from "@pe/host-contracts/agent/pe-api";
import { shareConnectLines } from "@pe/host-contracts/share";
import { Button, Input, OutcomeLine, Switcher } from "@pe/ui/write";
import { peClient } from "#/host/pe-client";

type ShareStatus = z.output<(typeof httpRoutes)["share.get"]["output"]>;
type Access = "full-access" | "read-only";
type Code = { code: string; expiresAt: string };

const accessWords: Record<Access, string> = {
  "full-access": "Full access",
  "read-only": "Read only",
};
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const when = (iso: string) => new Date(iso).toLocaleString();

function copy(text: string, say: (text: string) => void, noun: string) {
  void navigator.clipboard.writeText(text).then(
    () => say(`${noun} copied.`),
    () => say(`Could not copy the ${noun.toLowerCase()}; select and copy it by hand.`),
  );
}

export function ShareCard({ refusal }: { refusal: string | null }) {
  const nameId = useId();
  const [status, setStatus] = useState<ShareStatus | null>(null);
  const [label, setLabel] = useState("");
  const [access, setAccess] = useState<Access>("full-access");
  const [code, setCode] = useState<Code | null>(null);
  const [said, setSaid] = useState<{ text: string; detail?: string } | null>(null);
  const [pending, startTransition] = useTransition();
  useEffect(() => {
    setStatus(null);
    if (refusal) return;
    let stopped = false;
    void peClient.call("share.get", {}).then(
      (next) => !stopped && setStatus(next),
      (error: unknown) =>
        !stopped && setSaid({ text: "Could not read sharing.", detail: message(error) }),
    );
    return () => {
      stopped = true;
    };
  }, [refusal]);
  const run = (work: () => Promise<void>) =>
    startTransition(async () => {
      setSaid(null);
      try {
        await work();
      } catch (error) {
        setSaid({ text: "Nothing changed.", detail: message(error) });
      }
    });
  const toggle = () =>
    run(async () => {
      if (!status) return;
      setStatus(await peClient.call("share.put", { body: { enabled: !status.enabled } }));
    });
  const create = () =>
    run(async () => {
      const made = await peClient.call("share.create-code", {
        body: { access, ...(label.trim() ? { label: label.trim() } : {}) },
      });
      setCode({ code: made.code, expiresAt: made.expiresAt });
      setStatus(await peClient.call("share.get", {}));
    });
  const revoke = (id: string) =>
    run(async () => {
      const result = await peClient.call("share.revoke", { body: { id } });
      setStatus(await peClient.call("share.get", {}));
      setSaid({ text: result.revoked ? "Agent revoked." : "That agent was already gone." });
    });
  const gate = refusal ?? (!status ? "Reading sharing." : pending ? "Working…" : null);
  return (
    <div className="flex flex-col gap-2" aria-label="Use Revit from your other computers">
      <span className="font-semibold">Use Revit from your other computers</span>
      <p className="m-0 text-ink-2">
        {status?.live
          ? status.account
            ? `Any device signed in to Tailscale as ${status.account} can work in Revit here, without a code. Programs on those devices can too.`
            : "This computer has no person’s Tailscale account, so every device needs a code."
          : "When this is on, agents on any device signed in to your Tailscale account can work in Revit here, without a code."}{" "}
        Anyone else needs a code from you.
      </p>
      <div className="flex flex-wrap items-baseline gap-2">
        <Button
          label={
            status?.enabled
              ? "turn off Revit for other computers"
              : "turn on Revit for other computers"
          }
          refusal={gate}
          onPress={toggle}
        >
          {status?.enabled ? "Turn off" : "Turn on"}
        </Button>
        {status && (
          <span
            {...(status.problem || (status.enabled && !status.live)
              ? { "data-tone": "caution" }
              : {})}
          >
            {status.problem ??
              (!status.enabled
                ? "Off. No other computer can connect."
                : status.live
                  ? "On"
                  : "Connecting to Tailscale.")}
          </span>
        )}
      </div>
      {status?.mcpUrl && (
        <>
          <span className="font-semibold">Paste one of these on the other computer</span>
          <ul className="m-0 grid list-none gap-1 p-0">
            {shareConnectLines(status.mcpUrl).map(({ agent, line }) => (
              <li key={agent} className="flex flex-wrap items-baseline gap-2">
                <span className="basis-full text-ink-2">{agent}</span>
                <span className="font-mono break-all">{line}</span>
                <Button
                  label={`copy the line for ${agent}`}
                  refusal={null}
                  onPress={() => copy(line, (text) => setSaid({ text }), "Line")}
                >
                  Copy
                </Button>
              </li>
            ))}
          </ul>
        </>
      )}
      {status && status.devices.length > 0 && (
        <>
          <span className="font-semibold">Your devices that have connected</span>
          <ul className="m-0 grid list-none gap-1 p-0">
            {status.devices.map((device) => (
              <li key={device.id} className="flex flex-wrap items-baseline gap-2">
                <span className="font-semibold">{device.name}</span>
                <span className="text-ink-2">last connected {when(device.lastConnectedAt)}</span>
              </li>
            ))}
          </ul>
        </>
      )}
      {status?.live && !status.codes && (
        <p className="m-0 text-ink-2">
          Codes do not work here, because another program uses this computer’s Tailscale home
          address.
        </p>
      )}
      {status?.codes && (status.live || status.clients.length > 0) && (
        <>
          <span className="font-semibold">Let someone else in with a code</span>
          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor={nameId}>Client name</label>
            <Input
              id={nameId}
              value={label}
              maxLength={80}
              placeholder="e.g. My laptop"
              onChange={(event) => setLabel(event.target.value)}
            />
            <Switcher
              label="Access for the new sign-in code"
              value={access}
              options={[
                { value: "full-access", label: accessWords["full-access"] },
                { value: "read-only", label: accessWords["read-only"] },
              ]}
              onChange={setAccess}
            />
            <Button label="create a sign-in code" refusal={gate} onPress={create}>
              Create code
            </Button>
          </div>
          {code && (
            <div className="flex flex-wrap items-baseline gap-2">
              <span className="font-mono font-semibold">{code.code}</span>
              <Button
                label="copy the sign-in code"
                refusal={null}
                onPress={() => copy(code.code, (text) => setSaid({ text }), "Code")}
              >
                Copy code
              </Button>
              <span className="text-ink-2">Expires {when(code.expiresAt)}.</span>
              <span className="basis-full text-ink-2">
                Paste into the sign-in prompt when adding this MCP server.
              </span>
            </div>
          )}
          <span className="font-semibold">Connected with a code</span>
          {status.clients.length === 0 ? (
            <p className="m-0 text-ink-2">None.</p>
          ) : (
            <ul className="m-0 grid list-none gap-1 p-0">
              {status.clients.map((client) => (
                <li key={client.id} className="flex flex-wrap items-baseline gap-2">
                  <span className="font-semibold">{client.label}</span>
                  <span>{accessWords[client.access]}</span>
                  <span className="text-ink-2">issued {when(client.issuedAt)}</span>
                  <Button
                    label={`revoke ${client.label}`}
                    refusal={gate}
                    onPress={() => revoke(client.id)}
                  >
                    Revoke
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      {said && <OutcomeLine kind="advisory" text={said.text} detail={said.detail} />}
    </div>
  );
}

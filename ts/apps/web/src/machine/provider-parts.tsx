import type {
  ProviderAct,
  ProviderReading,
  ProviderSignIn,
} from "@pe/agent-contracts/agent-settings";
import { Button } from "@pe/kit/lang/button";
import { Input, Label } from "@pe/kit/lang/input";
import type { FormEvent } from "react";

export type ApplyProvider = (act: ProviderAct) => Promise<boolean>;

const lockRefusal = (locked: boolean) =>
  locked ? "Wait for the provider to be ready." : undefined;

const formValue = (event: FormEvent<HTMLFormElement>, name: string) =>
  String(new FormData(event.currentTarget).get(name) ?? "");

export function ProviderSignInFlow({
  instanceId,
  state,
  save,
  locked,
}: {
  instanceId: ProviderReading["id"];
  state: ProviderSignIn;
  save: ApplyProvider;
  locked: boolean;
}) {
  const { interaction, flowId } = state;
  if (!flowId) return null;
  const reply = (response: Extract<ProviderAct, { kind: "reply-sign-in" }>["response"]) =>
    interaction &&
    save({ kind: "reply-sign-in", instanceId, flowId, interactionId: interaction.id, response });
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      {interaction?.type === "browser" && interaction.requiresConsent ? (
        <div className="flex gap-1">
          <Button
            label="Allow sign-in"
            refusal={lockRefusal(locked)}
            onClick={() => void reply({ type: "browser", action: "accept" })}
          >
            Allow sign-in
          </Button>
          <Button
            label="Decline sign-in"
            refusal={lockRefusal(locked)}
            onClick={() => void reply({ type: "browser", action: "decline" })}
          >
            Decline
          </Button>
        </div>
      ) : null}
      {interaction?.type === "deviceCode" ? (
        <p className="m-0 t-small">
          Device code <code className="face-mono">{interaction.userCode}</code>
        </p>
      ) : null}
      {interaction?.type === "deviceCode" ||
      (interaction?.type === "browser" && !interaction.requiresConsent) ? (
        <a href={interaction.url} target="_blank" rel="noreferrer" className="t-small underline">
          Open sign-in page
        </a>
      ) : null}
      {interaction?.type === "browser" && interaction.acceptsCallback ? (
        <form
          className="flex gap-1"
          onSubmit={(event) => {
            event.preventDefault();
            void save({
              kind: "finish-sign-in",
              instanceId,
              flowId,
              callbackUrl: formValue(event, "callback"),
            });
          }}
        >
          <Input name="callback" aria-label="Sign-in callback URL" required disabled={locked} />
          <Button label="Finish sign-in" type="submit" refusal={lockRefusal(locked)}>
            Finish sign-in
          </Button>
        </form>
      ) : null}
      {interaction?.type === "terminal" ? (
        <>
          <pre className="m-0 max-h-40 overflow-auto whitespace-pre-wrap break-all t-small face-mono">
            {interaction.output}
          </pre>
          <form
            className="flex gap-1"
            onSubmit={async (event) => {
              event.preventDefault();
              const form = event.currentTarget;
              if (await reply({ type: "terminal", data: formValue(event, "input") + "\r" })) {
                form.reset();
              }
            }}
          >
            <Input
              name="input"
              aria-label="Sign-in terminal input"
              disabled={locked}
              maxLength={4095}
              onKeyDown={(event) => {
                const keys: Record<string, string> = {
                  ArrowUp: "\u001b[A",
                  ArrowDown: "\u001b[B",
                  ArrowRight: "\u001b[C",
                  ArrowLeft: "\u001b[D",
                  Escape: "\u001b",
                };
                if (!Object.hasOwn(keys, event.key)) return;
                const data = keys[event.key];
                if (data === undefined) return;
                event.preventDefault();
                void reply({ type: "terminal", data });
              }}
            />
            <Button label="Send terminal input" type="submit" refusal={lockRefusal(locked)}>
              Send
            </Button>
          </form>
        </>
      ) : null}
      {interaction?.type === "credentials" ? (
        <form
          key={interaction.id}
          className="flex flex-col gap-1"
          onSubmit={async (event) => {
            event.preventDefault();
            const form = event.currentTarget;
            const values = Object.fromEntries(
              interaction.fields.map(({ name }) => [name, formValue(event, name)]),
            );
            if (await reply({ type: "credentials", values })) form.reset();
          }}
        >
          {interaction.fields.map(({ name, label, secret }) => (
            <Label key={name}>
              {label}
              <Input
                name={name}
                type={secret ? "password" : "text"}
                autoComplete="off"
                required
                disabled={locked}
              />
            </Label>
          ))}
          <Button label="Submit credentials" type="submit" refusal={lockRefusal(locked)}>
            Submit
          </Button>
        </form>
      ) : null}
      <div>
        <Button
          label="Cancel sign-in"
          refusal={lockRefusal(locked)}
          onClick={() => void save({ kind: "cancel-sign-in", instanceId, flowId })}
        >
          Cancel sign-in
        </Button>
      </div>
    </div>
  );
}

import { laneNeed } from "#/host/agent-lanes";
import type { Lane } from "@pe/agent-contracts/pea-session";
import { useState, type FormEvent } from "react";
import type {
  AgentSettingsField,
  ProviderAct,
  ProviderReading,
  ProviderSignIn,
} from "@pe/agent-contracts/agent-settings";
import { Button } from "@pe/kit/lang/button";
import { FactChip } from "@pe/kit/lang/chip";
import { Input, Label } from "@pe/kit/lang/input";
import { Section } from "@pe/kit/lang/section";
import { Switch } from "@pe/kit/lang/switch";
import { ArrowLeft, Terminal } from "lucide-react";
import { ProviderMark } from "#/components/lang/provider-mark";
import { SettingsFields, type ApplySetting } from "./settings-fields";
import {
  isProviderInstalling,
  isProviderSigningIn,
  isProviderUpdating,
  laneBadge,
  laneActLabel,
} from "./provider-model";

export type ApplyProvider = (act: ProviderAct) => Promise<boolean>;

const lockRefusal = (locked: boolean) =>
  locked ? "Wait for the provider to be ready." : undefined;

const formValue = (event: FormEvent<HTMLFormElement>, name: string) =>
  String(new FormData(event.currentTarget).get(name) ?? "");

export function ProviderSetupSection({
  provider,
  save,
  locked,
}: {
  provider: ProviderReading;
  save: ApplyProvider;
  locked: boolean;
}) {
  const { id: instanceId, installation, version } = provider;
  const active = isProviderInstalling(provider);
  const updating = isProviderUpdating(provider);
  const installLabel = installation?.installedVersion
    ? installation.version !== installation.installedVersion && installation.version
      ? "Update runtime"
      : "Reinstall runtime"
    : "Install runtime";
  const unavailable = locked || !provider.enabled;
  return (
    <Section label="Setup">
      <div className="flex min-w-0 flex-col gap-1.5 pt-1">
        <div aria-live="polite" className="t-small text-ink-2">
          {installation?.message ??
            (active
              ? installation!.phase
              : provider.installed
                ? (version ?? "Installed")
                : "Runtime unavailable")}
        </div>
        {active && installation?.phase === "downloading" ? (
          <progress
            aria-label="Download progress"
            max={installation.totalBytes ?? undefined}
            value={installation.totalBytes ? installation.downloadedBytes : undefined}
          />
        ) : null}
        {provider.updateDetail ? (
          <span className="t-small text-ink-2">{provider.updateDetail}</span>
        ) : null}
        {provider.latestVersion && provider.latestVersion !== version ? (
          <span className="t-small text-ink-2">Available version {provider.latestVersion}</span>
        ) : null}
        <div className="flex flex-wrap gap-1">
          {active && installation?.operationId ? (
            <Button
              label="Cancel installation"
              refusal={lockRefusal(locked)}
              onClick={() =>
                void save({
                  kind: "cancel-install",
                  instanceId,
                  operationId: installation.operationId!,
                })
              }
            >
              Cancel installation
            </Button>
          ) : null}
          {!active && provider.canInstall ? (
            <Button
              label={installLabel}
              refusal={lockRefusal(unavailable || updating)}
              onClick={() => void save({ kind: "install", instanceId })}
            >
              {installLabel}
            </Button>
          ) : null}
          {!active && installation?.canRemove ? (
            <Button
              label="Remove installed runtime"
              refusal={lockRefusal(locked || updating)}
              onClick={() => void save({ kind: "remove-installation", instanceId })}
            >
              Remove runtime
            </Button>
          ) : null}
          {!active && provider.canUpdate ? (
            <Button
              label="Update installed CLI"
              refusal={lockRefusal(unavailable || updating)}
              onClick={() => void save({ kind: "update-runtime", instanceId })}
            >
              {updating ? "Updating" : "Update installed CLI"}
            </Button>
          ) : null}
        </div>
      </div>
    </Section>
  );
}

export function ProviderAccountSection({
  provider,
  save,
  locked,
}: {
  provider: ProviderReading;
  save: ApplyProvider;
  locked: boolean;
}) {
  const { id: instanceId, signIn } = provider;
  const active = isProviderSigningIn(provider);
  return (
    <Section label="Account">
      <div className="flex min-w-0 flex-col gap-1.5 pt-1">
        <p className="m-0 t-small">
          {provider.account ?? (provider.signedIn ? "Signed in" : "No signed-in account reported")}
        </p>
        {signIn?.message ? (
          <p className="m-0 t-small text-ink-2" aria-live="polite">
            {signIn.message}
          </p>
        ) : null}
        {active && signIn ? (
          <ProviderSignInFlow
            key={signIn.flowId}
            instanceId={instanceId}
            state={signIn}
            save={save}
            locked={locked}
          />
        ) : (
          <div className="flex flex-wrap gap-1">
            {provider.canSignIn ? (
              signIn?.methods?.length ? (
                signIn.methods.map(({ id, name }) => (
                  <Button
                    key={id}
                    label={name}
                    refusal={lockRefusal(locked || !provider.enabled)}
                    onClick={() => void save({ kind: "sign-in", instanceId, methodId: id })}
                  >
                    {name}
                  </Button>
                ))
              ) : (
                <Button
                  label={provider.signedIn ? "Change account" : "Sign in"}
                  refusal={lockRefusal(locked || !provider.enabled)}
                  onClick={() => void save({ kind: "sign-in", instanceId })}
                >
                  {provider.signedIn ? "Change account" : "Sign in"}
                </Button>
              )
            ) : null}
            {provider.canSignOut ? (
              <Button
                label="Sign out"
                refusal={lockRefusal(locked)}
                onClick={() => void save({ kind: "sign-out", instanceId })}
              >
                Sign out
              </Button>
            ) : null}
          </div>
        )}
      </div>
    </Section>
  );
}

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
                event.preventDefault();
                void reply({ type: "terminal", data: keys[event.key]! });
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

function ProviderEnvironmentRow({
  provider,
  variable,
  save,
  locked,
}: {
  provider: ProviderReading;
  variable?: ProviderReading["environment"][number];
  save: ApplyProvider;
  locked: boolean;
}) {
  const [secret, setSecret] = useState(variable?.secret ?? true);
  const instanceId = provider.id;
  return (
    <form
      className="hairline-b flex flex-wrap items-center gap-1 py-1"
      onSubmit={async (event) => {
        event.preventDefault();
        const form = event.currentTarget;
        const value = formValue(event, "value");
        if (variable?.secret && !value) return;
        if (
          await save({
            kind: "set-environment",
            instanceId,
            name: variable?.name ?? formValue(event, "name"),
            value,
            secret,
          })
        ) {
          if (!variable || secret) form.reset();
        }
      }}
    >
      {variable ? (
        <code className="t-small face-mono">{variable.name}</code>
      ) : (
        <Input
          name="name"
          aria-label="Variable name"
          placeholder="Variable name"
          maxLength={128}
          required
          pattern="[a-zA-Z_][a-zA-Z0-9_]*"
          disabled={locked}
        />
      )}
      <Input
        name="value"
        aria-label={variable ? `Value for ${variable.name}` : "Variable value"}
        type={secret || variable?.secret ? "password" : "text"}
        autoComplete="off"
        defaultValue={variable?.value}
        placeholder={variable?.secret ? "Configured" : "Variable value"}
        disabled={locked}
      />
      <Label>
        <Input
          type="checkbox"
          checked={secret}
          disabled={locked}
          onChange={(event) => setSecret(event.target.checked)}
        />{" "}
        Secret
      </Label>
      <Button
        label={variable ? `Save ${variable.name}` : "Add environment variable"}
        type="submit"
        refusal={lockRefusal(locked)}
      >
        {variable ? "Save" : "Add"}
      </Button>
      {variable ? (
        <Button
          label={`Remove ${variable.name}`}
          refusal={lockRefusal(locked)}
          onClick={() => void save({ kind: "remove-environment", instanceId, name: variable.name })}
        >
          Remove
        </Button>
      ) : null}
    </form>
  );
}

export function ProviderEnvironmentSection({
  provider,
  save,
  locked,
}: {
  provider: ProviderReading;
  save: ApplyProvider;
  locked: boolean;
}) {
  return (
    <Section label="Environment variables">
      <div className="flex min-w-0 flex-col gap-1 pt-1">
        <p className="m-0 t-small text-ink-2">
          {provider.inference
            ? `Use ${provider.mark === "codex" ? "OPENAI_API_KEY" : "ANTHROPIC_API_KEY"} for your personal key. Set the gateway in Agent defaults.`
            : "API keys, base URLs, and other settings for this instance."}
        </p>
        {provider.environment.map((variable) => (
          <ProviderEnvironmentRow
            key={`${variable.name}:${variable.secret}:${variable.value ?? ""}`}
            provider={provider}
            variable={variable}
            save={save}
            locked={locked}
          />
        ))}
        {!provider.inference ? (
          <ProviderEnvironmentRow provider={provider} save={save} locked={locked} />
        ) : null}
      </div>
    </Section>
  );
}

export function ProviderDetailView({
  provider,
  fields,
  lane,
  startKeyEntry,
  save,
  locked,
  onBack,
  onFixGateway,
}: {
  provider: ProviderReading;
  fields: readonly AgentSettingsField[];
  lane?: Lane;
  startKeyEntry?: boolean;
  save: ApplySetting;
  locked: boolean;
  onBack?: () => void;
  onFixGateway: () => void;
}) {
  const badge = provider.inference ? laneBadge(lane) : { text: "Outside Pea" };
  const need = laneNeed(lane);
  const keyName = lane?.engine === "codex" ? "OPENAI_API_KEY" : "ANTHROPIC_API_KEY";
  const [keyEntry, setKeyEntry] = useState(startKeyEntry ?? false);
  return (
    <div key={provider.id} className="flex min-w-0 flex-col gap-3">
      <div className="hairline-b flex min-w-0 flex-wrap items-center justify-between gap-2 pb-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          {onBack ? (
            <Button kind="quiet" icon={ArrowLeft} label="All providers" onClick={onBack}>
              All providers
            </Button>
          ) : null}
          {provider.mark ? (
            <ProviderMark harness={provider.mark} aria-hidden />
          ) : (
            <Terminal size="1em" aria-hidden />
          )}
          <span className="truncate font-semibold">{provider.displayName}</span>
          {provider.version ? (
            <code className="t-small face-mono text-ink-2">{provider.version}</code>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <FactChip title={need?.detail ?? badge.text} tone={badge.tone}>
            {badge.text}
          </FactChip>
          <Switch
            size="sm"
            aria-label={`Enable ${provider.displayName}`}
            checked={provider.enabled}
            disabled={locked || need?.act === "add-key"}
            onCheckedChange={(checked) =>
              void save({
                kind: "enable-provider",
                instanceId: provider.id,
                enabled: checked,
              })
            }
          />
        </div>
      </div>

      <Section
        label="Status"
        aside={
          provider.enabled && !need ? (
            <Button
              label="Refresh status"
              refusal={lockRefusal(locked)}
              onClick={() => void save({ kind: "refresh-provider", instanceId: provider.id })}
            >
              Refresh
            </Button>
          ) : undefined
        }
      >
        <div className="flex min-w-0 flex-col gap-1 pt-1">
          {lane ? <p className="m-0 t-small text-ink-2">{lane.label}</p> : null}
          {need ? <p className="m-0 t-small">{need.detail}</p> : null}
          {need ? (
            <Button
              label={laneActLabel[need.act]}
              refusal={lockRefusal(locked)}
              onClick={() => {
                switch (need.act) {
                  case "install":
                  case "sign-in":
                    void save({ kind: need.act, instanceId: provider.id });
                    break;
                  case "fix-gateway":
                    onFixGateway();
                    break;
                  case "check-again":
                    void save({ kind: "check-again", instanceId: provider.id });
                    break;
                  case "add-key":
                    setKeyEntry(true);
                }
              }}
            >
              {laneActLabel[need.act]}
            </Button>
          ) : null}
          {need?.act === "add-key" && keyEntry ? (
            <form
              className="flex gap-1"
              onSubmit={async (event) => {
                event.preventDefault();
                const value = formValue(event, "key");
                if (
                  await save({
                    kind: "set-environment",
                    instanceId: provider.id,
                    name: keyName,
                    value,
                    secret: true,
                  })
                )
                  setKeyEntry(false);
              }}
            >
              <Input name="key" type="password" aria-label="API key" required disabled={locked} />
              <Button label="Save API key" type="submit" refusal={lockRefusal(locked)}>
                Save
              </Button>
            </form>
          ) : null}
        </div>
      </Section>

      <ProviderSetupSection provider={provider} save={save} locked={locked} />
      <ProviderAccountSection provider={provider} save={save} locked={locked} />

      <Section label="Display name">
        <form
          key={provider.displayName}
          className="flex items-center gap-1 pt-1"
          onSubmit={(event) => {
            event.preventDefault();
            void save({
              kind: "name-provider",
              instanceId: provider.id,
              name: formValue(event, "name"),
            });
          }}
        >
          <div className="min-w-0 flex-1">
            <Input
              name="name"
              aria-label="Display name"
              maxLength={256}
              defaultValue={provider.displayName}
              disabled={locked}
            />
          </div>
          <Button type="submit" label="Save display name" refusal={lockRefusal(locked)}>
            Save
          </Button>
        </form>
      </Section>

      {!provider.inference || (lane?.pays === "personal-key" && provider.environment.length > 0) ? (
        <ProviderEnvironmentSection provider={provider} save={save} locked={locked} />
      ) : null}

      <Section label="Runtime">
        <div className="flex min-w-0 flex-col gap-1 pt-1">
          {provider.home ? (
            <code className="break-all t-small face-mono text-ink-2">{provider.home}</code>
          ) : null}
          <SettingsFields
            fields={fields}
            values={provider.values}
            disabled={locked}
            instanceId={provider.id}
            save={save}
          />
        </div>
      </Section>
    </div>
  );
}

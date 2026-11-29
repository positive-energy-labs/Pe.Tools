import { useState, type FormEvent, type ReactNode } from "react";
import type {
  AgentSettingsAct,
  AgentSettingsSnapshot,
  ProviderAct,
  ProviderReading,
  ProviderSignIn,
} from "@pe/agent-contracts/agent-settings";
import { Button } from "@pe/kit/lang/button";
import { Input, Label } from "@pe/kit/lang/input";
import { ListPopup } from "@pe/kit/lang/list-popup";
import { OutcomeLine } from "@pe/kit/lang/outcome";
import { Terminal } from "lucide-react";
import { ProviderMark } from "#/components/lang/provider-mark";
import { AgentSettingsForm, SettingsFields, type ApplySetting } from "./settings-fields";

type ApplyProvider = (act: ProviderAct) => Promise<boolean>;

function statusText(provider: ProviderReading) {
  return [provider.status, provider.enabled && provider.account ? provider.account : undefined]
    .filter(Boolean)
    .join(" · ");
}

function gatewayKeyStatus(gateway: string, reading: AgentSettingsSnapshot["gatewayModels"]) {
  const modes = new Set(
    reading?.gateway === gateway ? reading.models.map((row) => row.requiresClientAuth) : [],
  );
  const detail =
    modes.has(true) && modes.has(false)
      ? "Client credential requirements vary by model."
      : modes.has(true)
        ? "The gateway lists models that require client credentials."
        : modes.has(false)
          ? "The gateway lists models that accept requests without client credentials."
          : "Client credential requirements are unknown.";
  return `Gateway key (${URL.parse(gateway)?.hostname ?? gateway}). ${detail}`;
}

export function ProviderSettings({
  snapshot,
  disabled,
  apply,
}: {
  snapshot: AgentSettingsSnapshot;
  disabled: boolean;
  apply: (act: AgentSettingsAct) => Promise<void>;
}) {
  const [selected, setSelected] = useState<string | null>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [adding, setAdding] = useState<string>();
  const rows = snapshot.providers ?? [];
  const provider =
    selected === null ? undefined : (rows.find(({ id }) => id === selected) ?? rows[0]);
  const locked = busy || disabled;
  const save: ApplySetting = async (act) => {
    if (locked) return false;
    setBusy(true);
    setError(undefined);
    try {
      await apply(act);
      return true;
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : "The provider request could not be completed.",
      );
      return false;
    } finally {
      setBusy(false);
    }
  };
  const fields =
    snapshot.spec.drivers
      .find(({ driver }) => driver === provider?.driver)
      ?.fields.filter(({ path }) => !provider?.lockedFields?.includes(path[0])) ?? [];
  return (
    <section aria-label="Providers" className="@container">
      <div className="hairline-t grid min-w-0 gap-3 pt-2 @md:grid-cols-[minmax(9rem,1fr)_minmax(0,2fr)]">
        <div className="hairline-rows min-w-0 max-h-64 overflow-y-auto @md:max-h-none">
          {rows.map((row) => (
            <div key={row.id} className="flex min-w-0 flex-col gap-0.5 py-1">
              <div className="flex min-w-0 items-center justify-between gap-1">
                <Button
                  label={row.displayName}
                  pressed={row.id === provider?.id}
                  kind="quiet"
                  onClick={() => {
                    setSelected(row.id);
                    setError(undefined);
                  }}
                >
                  {row.mark ? (
                    <ProviderMark harness={row.mark} aria-hidden />
                  ) : (
                    <Terminal size="1em" aria-hidden />
                  )}
                  <span className="truncate">{row.displayName}</span>
                </Button>
                <Input
                  type="checkbox"
                  aria-label={`Enable ${row.displayName}`}
                  checked={row.enabled}
                  disabled={locked}
                  onChange={(event) =>
                    void save({
                      kind: "enable-provider",
                      instanceId: row.id,
                      enabled: event.target.checked,
                    })
                  }
                />
              </div>
              <span className="text-ink-2 break-words">
                {statusText(row)}
                {row.version ? (
                  <>
                    {" "}
                    · <code>{row.version}</code>
                  </>
                ) : null}
              </span>
            </div>
          ))}
          <div className="flex flex-wrap gap-1 py-2">
            <Button
              label="Agent defaults"
              pressed={selected === null}
              onClick={() => {
                setSelected(null);
                setError(undefined);
              }}
            >
              Agent defaults
            </Button>
            <ListPopup
              anchor="trigger"
              aria-label="Provider drivers"
              triggerLabel="Add provider instance"
              trigger="Add instance"
              items={snapshot.spec.drivers}
              keyOf={(row) => row.driver}
              labelOf={(row) => row.label}
              row={(row) => ({ label: row.label })}
              empty="No provider drivers"
              searchAbove={7}
              disabled={locked}
              onPick={({ driver }) => setAdding(driver)}
            />
          </div>
          {adding ? (
            <form
              className="flex gap-1"
              key={adding}
              onSubmit={async (event) => {
                event.preventDefault();
                const id = formValue(event, "id");
                if (await save({ kind: "create-instance", driver: adding, instanceId: id })) {
                  setAdding(undefined);
                  setSelected(id);
                }
              }}
            >
              <Input
                name="id"
                aria-label="Provider instance ID"
                required
                maxLength={64}
                pattern="[a-zA-Z][a-zA-Z0-9_\-]*"
              />
              <Button label="Create provider instance" type="submit" refusal={refusal(locked)}>
                Create
              </Button>
              <Button label="Cancel new provider instance" onClick={() => setAdding(undefined)}>
                Cancel
              </Button>
            </form>
          ) : null}
        </div>
        <div className="min-w-0">
          {error ? <OutcomeLine kind="error" label={error} /> : null}
          {busy ? <OutcomeLine kind="busy" label="Applying provider change" /> : null}
          {selected === null ? (
            <AgentSettingsForm snapshot={snapshot} apply={apply} disabled={locked} />
          ) : provider ? (
            <div key={provider.id} className="flex min-w-0 flex-col gap-2">
              <Section title="Status">
                <div className="flex flex-wrap items-center gap-2">
                  <span>{statusText(provider)}</span>
                  {provider.enabled ? (
                    <Button
                      label="Refresh status"
                      refusal={refusal(locked)}
                      onClick={() =>
                        void save({ kind: "refresh-provider", instanceId: provider.id })
                      }
                    >
                      Refresh
                    </Button>
                  ) : null}
                </div>
                {provider.inference ? (
                  <p>
                    {provider.inference.modelUnavailableReason ? (
                      provider.inference.modelUnavailableReason
                    ) : provider.mark === "claude" &&
                      provider.inference.gateway &&
                      provider.inference.credential === "gateway-key" ? (
                      gatewayKeyStatus(provider.inference.gateway, snapshot.gatewayModels)
                    ) : (
                      <>
                        {
                          {
                            subscription:
                              provider.mark === "codex"
                                ? "Your ChatGPT subscription"
                                : "Your Claude subscription",
                            "personal-key": "Your API key",
                            "firm-key": "Firm key",
                            "gateway-key": "Gateway key",
                            none: "No credential configured",
                          }[provider.inference.credential]
                        }
                        {provider.inference.gateway
                          ? `, via ${URL.parse(provider.inference.gateway)?.hostname ?? provider.inference.gateway}`
                          : ", direct"}
                      </>
                    )}
                    {provider.inference.pending
                      ? `${provider.inference.modelUnavailableReason ? "" : "."} Credential changes apply when runs finish.`
                      : ""}
                  </p>
                ) : (
                  <p>This instance uses its own environment variables.</p>
                )}
                {provider.enabled && provider.detail ? (
                  <p className="break-words">{provider.detail}</p>
                ) : null}
              </Section>
              <Section title="Display name">
                <form
                  key={provider.displayName}
                  className="flex items-center gap-1"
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
                  <Button type="submit" label="Save display name" refusal={refusal(locked)}>
                    Save
                  </Button>
                </form>
              </Section>
              <Setup provider={provider} save={save} locked={locked} />
              <Account provider={provider} save={save} locked={locked} />
              <Section title="Runtime">
                {provider.home ? <code className="break-all">{provider.home}</code> : null}
                <SettingsFields
                  fields={fields}
                  values={provider.values}
                  disabled={locked}
                  instanceId={provider.id}
                  save={save}
                />
              </Section>
              <Section title="Environment variables">
                <p>
                  {provider.inference
                    ? `Use ${provider.mark === "codex" ? "OPENAI_API_KEY" : "ANTHROPIC_API_KEY"} for your personal key. Set the gateway in Agent defaults.`
                    : "API keys, base URLs, and other settings for this instance."}
                </p>
                {provider.environment.map((variable) => (
                  <EnvironmentEditor
                    key={`${variable.name}:${variable.secret}:${variable.value ?? ""}`}
                    provider={provider}
                    variable={variable}
                    save={save}
                    locked={locked}
                  />
                ))}
                <EnvironmentEditor provider={provider} save={save} locked={locked} />
              </Section>
            </div>
          ) : (
            <OutcomeLine kind="busy" label="Reading provider status" />
          )}
        </div>
      </div>
    </section>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="hairline-t flex min-w-0 flex-col gap-1 pt-1">
      <h3 className="font-semibold">{title}</h3>
      {children}
    </section>
  );
}

const refusal = (locked: boolean) => (locked ? "Wait for the provider to be ready." : undefined);

const formValue = (event: FormEvent<HTMLFormElement>, name: string) =>
  String(new FormData(event.currentTarget).get(name) ?? "");

function Setup({
  provider,
  save,
  locked,
}: {
  provider: ProviderReading;
  save: ApplyProvider;
  locked: boolean;
}) {
  const { id: instanceId, installation, version } = provider;
  const active =
    installation && ["downloading", "extracting", "verifying"].includes(installation.phase);
  const updating = provider.updateStatus === "queued" || provider.updateStatus === "running";
  const installLabel = installation?.installedVersion
    ? installation.version !== installation.installedVersion && installation.version
      ? "Update runtime"
      : "Reinstall runtime"
    : "Install runtime";
  const unavailable = locked || !provider.enabled;
  return (
    <Section title="Setup">
      <div aria-live="polite">
        {installation?.message ??
          (active
            ? installation.phase
            : provider.installed
              ? (version ?? "Installed")
              : "Runtime unavailable")}
      </div>
      {active && installation.phase === "downloading" ? (
        <progress
          aria-label="Download progress"
          max={installation.totalBytes ?? undefined}
          value={installation.totalBytes ? installation.downloadedBytes : undefined}
        />
      ) : null}
      {provider.updateDetail ? <span>{provider.updateDetail}</span> : null}
      {provider.latestVersion && provider.latestVersion !== version ? (
        <span>Available version {provider.latestVersion}</span>
      ) : null}
      <div className="flex flex-wrap gap-1">
        {active && installation.operationId ? (
          <Button
            label="Cancel installation"
            refusal={refusal(locked)}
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
            refusal={refusal(unavailable || updating)}
            onClick={() => void save({ kind: "install", instanceId })}
          >
            {installLabel}
          </Button>
        ) : null}
        {!active && installation?.canRemove ? (
          <Button
            label="Remove installed runtime"
            refusal={refusal(locked || updating)}
            onClick={() => void save({ kind: "remove-installation", instanceId })}
          >
            Remove runtime
          </Button>
        ) : null}
        {!active && provider.canUpdate ? (
          <Button
            label="Update installed CLI"
            refusal={refusal(unavailable || updating)}
            onClick={() => void save({ kind: "update-runtime", instanceId })}
          >
            {updating ? "Updating" : "Update installed CLI"}
          </Button>
        ) : null}
      </div>
    </Section>
  );
}

function Account({
  provider,
  save,
  locked,
}: {
  provider: ProviderReading;
  save: ApplyProvider;
  locked: boolean;
}) {
  const { id: instanceId, signIn } = provider;
  const active = signIn?.flowId && ["starting", "waiting", "verifying"].includes(signIn.phase);
  return (
    <Section title="Account">
      <p>
        {provider.account ?? (provider.signedIn ? "Signed in" : "No signed-in account reported")}
      </p>
      {signIn?.message ? <p aria-live="polite">{signIn.message}</p> : null}
      {active && signIn ? (
        <SignInFlow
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
                  refusal={refusal(locked || !provider.enabled)}
                  onClick={() => void save({ kind: "sign-in", instanceId, methodId: id })}
                >
                  {name}
                </Button>
              ))
            ) : (
              <Button
                label={provider.signedIn ? "Change account" : "Sign in"}
                refusal={refusal(locked || !provider.enabled)}
                onClick={() => void save({ kind: "sign-in", instanceId })}
              >
                {provider.signedIn ? "Change account" : "Sign in"}
              </Button>
            )
          ) : null}
          {provider.canSignOut ? (
            <Button
              label="Sign out"
              refusal={refusal(locked)}
              onClick={() => void save({ kind: "sign-out", instanceId })}
            >
              Sign out
            </Button>
          ) : null}
        </div>
      )}
    </Section>
  );
}

function SignInFlow({
  instanceId,
  state,
  save,
  locked,
}: {
  instanceId: string;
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
    <>
      {interaction?.type === "browser" && interaction.requiresConsent ? (
        <div className="flex gap-1">
          <Button
            label="Allow sign-in"
            refusal={refusal(locked)}
            onClick={() => void reply({ type: "browser", action: "accept" })}
          >
            Allow sign-in
          </Button>
          <Button
            label="Decline sign-in"
            refusal={refusal(locked)}
            onClick={() => void reply({ type: "browser", action: "decline" })}
          >
            Decline
          </Button>
        </div>
      ) : null}
      {interaction?.type === "deviceCode" ? (
        <p>
          Device code <code>{interaction.userCode}</code>
        </p>
      ) : null}
      {interaction?.type === "deviceCode" ||
      (interaction?.type === "browser" && !interaction.requiresConsent) ? (
        <a href={interaction.url} target="_blank" rel="noreferrer" className="underline">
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
          <Button label="Finish sign-in" type="submit" refusal={refusal(locked)}>
            Finish sign-in
          </Button>
        </form>
      ) : null}
      {interaction?.type === "terminal" ? (
        <>
          <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all">
            {interaction.output}
          </pre>
          <form
            className="flex gap-1"
            onSubmit={async (event) => {
              event.preventDefault();
              const form = event.currentTarget;
              if (await reply({ type: "terminal", data: formValue(event, "input") + "\r" }))
                form.reset();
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
            <Button label="Send terminal input" type="submit" refusal={refusal(locked)}>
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
          <Button label="Submit credentials" type="submit" refusal={refusal(locked)}>
            Submit
          </Button>
        </form>
      ) : null}
      <Button
        label="Cancel sign-in"
        refusal={refusal(locked)}
        onClick={() => void save({ kind: "cancel-sign-in", instanceId, flowId })}
      >
        Cancel sign-in
      </Button>
    </>
  );
}

function EnvironmentEditor({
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
        )
          if (!variable || secret) form.reset();
      }}
    >
      {variable ? (
        <code>{variable.name}</code>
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
        refusal={refusal(locked)}
      >
        {variable ? "Save" : "Add"}
      </Button>
      {variable ? (
        <Button
          label={`Remove ${variable.name}`}
          refusal={refusal(locked)}
          onClick={() => void save({ kind: "remove-environment", instanceId, name: variable.name })}
        >
          Remove
        </Button>
      ) : null}
    </form>
  );
}

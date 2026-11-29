import { useState, type FormEvent } from "react";
import type { AgentSettingsAct, AgentSettingsSnapshot } from "@pe/agent-contracts/agent-settings";
import { Button } from "@pe/kit/lang/button";
import { Input } from "@pe/kit/lang/input";
import { ListPopup } from "@pe/kit/lang/list-popup";
import { OutcomeLine } from "@pe/kit/lang/outcome";
import { Section } from "@pe/kit/lang/section";
import { Terminal } from "lucide-react";
import { ProviderMark } from "#/components/lang/provider-mark";
import { AgentSettingsForm, SettingsFields, type ApplySetting } from "./settings-fields";
import {
  ProviderAccountSection,
  ProviderEnvironmentSection,
  ProviderSetupSection,
  providerStatusText,
} from "./provider-parts";
import { providerInferenceDetail } from "./provider-model";

const refusal = (locked: boolean) => (locked ? "Wait for the provider to be ready." : undefined);

const formValue = (event: FormEvent<HTMLFormElement>, name: string) =>
  String(new FormData(event.currentTarget).get(name) ?? "");

export function ProviderSettings({
  snapshot,
  disabled,
  apply,
  initialProviderId,
}: {
  snapshot: AgentSettingsSnapshot;
  disabled: boolean;
  apply: (act: AgentSettingsAct) => Promise<void>;
  initialProviderId?: string;
}) {
  const [selected, setSelected] = useState<string | null | undefined>(initialProviderId);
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
                {providerStatusText(row)}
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
              <Section label="Status">
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <span>{providerStatusText(provider)}</span>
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
                <p>{providerInferenceDetail(provider, snapshot.gatewayModels)}</p>
                {provider.enabled && provider.detail ? (
                  <p className="break-words">{provider.detail}</p>
                ) : null}
              </Section>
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
                  <Button type="submit" label="Save display name" refusal={refusal(locked)}>
                    Save
                  </Button>
                </form>
              </Section>
              <ProviderSetupSection provider={provider} save={save} locked={locked} />
              <ProviderAccountSection provider={provider} save={save} locked={locked} />
              <Section label="Runtime">
                {provider.home ? <code className="break-all">{provider.home}</code> : null}
                <SettingsFields
                  fields={fields}
                  values={provider.values}
                  disabled={locked}
                  instanceId={provider.id}
                  save={save}
                />
              </Section>
              <ProviderEnvironmentSection provider={provider} save={save} locked={locked} />
            </div>
          ) : (
            <OutcomeLine kind="busy" label="Reading provider status" />
          )}
        </div>
      </div>
    </section>
  );
}

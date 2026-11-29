import { useState, type FormEvent } from "react";
import type { AgentSettingsAct, AgentSettingsSnapshot } from "@pe/agent-contracts/agent-settings";
import { Accordion, type AccordionGroup } from "@pe/kit/lang/accordion";
import { Button } from "@pe/kit/lang/button";
import { FactChip } from "@pe/kit/lang/chip";
import { Input } from "@pe/kit/lang/input";
import { ListPopup } from "@pe/kit/lang/list-popup";
import { OutcomeLine } from "@pe/kit/lang/outcome";
import { Row } from "@pe/kit/lang/row";
import { Section } from "@pe/kit/lang/section";
import { Switch } from "@pe/kit/lang/switch";
import { Terminal } from "lucide-react";
import { ProviderMark } from "#/components/lang/provider-mark";
import { AgentSettingsForm, type ApplySetting } from "./settings-fields";
import { ProviderDetailView } from "./provider-parts";
import {
  credentialAndRouteSummary,
  isProviderReady,
  providerStateBadge,
  readGatewayState,
  visibleProviders,
  type OfferedModel,
} from "./provider-model";

const refusal = (locked: boolean) => (locked ? "Wait for the provider to be ready." : undefined);

const formValue = (event: FormEvent<HTMLFormElement>, name: string) =>
  String(new FormData(event.currentTarget).get(name) ?? "");

export function ProviderSettings({
  snapshot,
  disabled,
  apply,
  models,
  initialProviderId,
}: {
  snapshot: AgentSettingsSnapshot;
  disabled: boolean;
  apply: (act: AgentSettingsAct) => Promise<void>;
  models?: readonly OfferedModel[];
  /** Open a single engine's detail directly instead of the compact picker. */
  initialProviderId?: string;
}) {
  const [selectedId, setSelectedId] = useState<string | null>(initialProviderId ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [adding, setAdding] = useState<string>();
  const [openExtra, setOpenExtra] = useState<string | null>(null);

  const rows = visibleProviders(snapshot);
  const allRows = snapshot.providers ?? [];
  const provider = selectedId ? allRows.find(({ id }) => id === selectedId) : undefined;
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

  const gateway = readGatewayState(snapshot);
  const enabledCount = rows.filter((row) => row.enabled).length;
  const readyCount = rows.filter((row) => isProviderReady(row, models)).length;
  const activeGateway = gateway.configured || gateway.applied;

  const defaultsGroup: AccordionGroup[] = [
    {
      key: "defaults",
      label: "Agent defaults & gateway",
      state: gateway.host ? `${gateway.host} · tools on` : "direct",
      body: (
        <div className="flex min-w-0 flex-col gap-2 pt-1">
          {activeGateway ? (
            <OutcomeLine
              kind="advisory"
              label="Gateway tools on by default"
              says={`${activeGateway}/v1/mcp`}
            />
          ) : null}
          <AgentSettingsForm snapshot={snapshot} apply={apply} disabled={locked} />
        </div>
      ),
    },
  ];

  return (
    <section aria-label="Providers" className="flex min-w-0 flex-col gap-2">
      {provider ? (
        <ProviderDetailView
          provider={provider}
          fields={fields}
          gatewayModels={snapshot.gatewayModels}
          models={models}
          save={save}
          locked={locked}
          onBack={() => {
            setSelectedId(null);
            setError(undefined);
          }}
        />
      ) : (
        <>
          <Section
            label="Engines"
            aside={
              <FactChip
                title="Engines that can answer now"
                tone={readyCount > 0 ? "done" : "caution"}
              >
                {enabledCount > 0 ? `${readyCount}/${enabledCount} ready` : "0 ready"}
              </FactChip>
            }
          >
            <div className="hairline-rows" role="list" aria-label="Engines">
              {rows.map((row) => {
                const badge = providerStateBadge(row, models);
                const facts = [row.version, row.enabled && row.account ? row.account : null].filter(
                  Boolean,
                );
                const openDetail = () => {
                  setSelectedId(row.id);
                  setError(undefined);
                };
                return (
                  <div key={row.id} role="listitem">
                    <Row
                      lines={2}
                      role="button"
                      tabIndex={0}
                      lead={
                        row.mark ? (
                          <ProviderMark harness={row.mark} aria-hidden />
                        ) : (
                          <Terminal size="1em" aria-hidden />
                        )
                      }
                      label={row.displayName}
                      aside={facts.length ? facts.join(" · ") : undefined}
                      meta={<span data-tone={badge.tone}>{badge.text}</span>}
                      sub={
                        <span className="flex min-w-0 items-center justify-between gap-2">
                          <span className="min-w-0 truncate text-ink-2">
                            {credentialAndRouteSummary(row)}
                          </span>
                          <span
                            className="shrink-0"
                            onClick={(event) => event.stopPropagation()}
                            onKeyDown={(event) => event.stopPropagation()}
                          >
                            <Switch
                              size="sm"
                              aria-label={`Enable ${row.displayName}`}
                              checked={row.enabled}
                              disabled={locked}
                              onCheckedChange={(checked) =>
                                void save({
                                  kind: "enable-provider",
                                  instanceId: row.id,
                                  enabled: checked,
                                })
                              }
                            />
                          </span>
                        </span>
                      }
                      onClick={openDetail}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" || event.key === " ") {
                          event.preventDefault();
                          openDetail();
                        }
                      }}
                    />
                  </div>
                );
              })}
            </div>
          </Section>

          <div className="flex flex-wrap items-center justify-between gap-2">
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
            {activeGateway ? (
              <FactChip title={`Gateway tools registered at ${activeGateway}/v1/mcp`}>
                gateway tools on
              </FactChip>
            ) : null}
          </div>

          {adding ? (
            <form
              className="flex flex-wrap gap-1"
              key={adding}
              onSubmit={async (event) => {
                event.preventDefault();
                const id = formValue(event, "id");
                if (await save({ kind: "create-instance", driver: adding, instanceId: id })) {
                  setAdding(undefined);
                  setSelectedId(id);
                }
              }}
            >
              <Input
                name="id"
                aria-label="Provider instance ID"
                placeholder="Instance ID"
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

          <Accordion
            label="Agent defaults"
            open={openExtra}
            onOpen={setOpenExtra}
            groups={defaultsGroup}
          />
        </>
      )}

      {/* Reserved single-line slot so errors never shift rows when a control is pressed. */}
      <div className="min-h-(--item-h) flex items-center" aria-live="polite">
        {error ? <OutcomeLine kind="error" label={error} /> : null}
      </div>
    </section>
  );
}

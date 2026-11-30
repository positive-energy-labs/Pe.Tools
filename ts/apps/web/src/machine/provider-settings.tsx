import type { Lane } from "@pe/agent-contracts/pea-session";
import { useState, type FormEvent } from "react";
import type {
  AgentSettingsAct,
  AgentSettingsSnapshot,
  ProviderReading,
} from "@pe/agent-contracts/agent-settings";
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
import { laneForProvider, laneBadge, readGatewayState } from "./provider-model";

const refusal = (locked: boolean) => (locked ? "Wait for the provider to be ready." : undefined);

const formValue = (event: FormEvent<HTMLFormElement>, name: string) =>
  String(new FormData(event.currentTarget).get(name) ?? "");

function isPrimaryEngine(row: ProviderReading): boolean {
  return (
    row.inference !== undefined || row.enabled || row.installed === true || row.id !== row.driver
  );
}

export function ProviderSettings({
  snapshot,
  disabled,
  staleError,
  apply,
  lanes,
  initialProviderId,
}: {
  snapshot: AgentSettingsSnapshot;
  disabled: boolean;
  staleError?: string;
  apply: (act: AgentSettingsAct) => Promise<void>;
  lanes?: readonly Lane[];
  /** Open a single engine's detail directly instead of the compact picker. */
  initialProviderId?: string;
}) {
  const [selectedId, setSelectedId] = useState<string | null>(initialProviderId ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [adding, setAdding] = useState<string>();
  const [openExtra, setOpenExtra] = useState<string | null>(null);

  const rows = snapshot.providers ?? [];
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
  const enabledCount = lanes?.filter(({ state }) => state.is !== "off").length ?? 0;
  const readyCount = lanes?.filter(({ state }) => state.is === "ready").length ?? 0;
  const creatable = snapshot.spec.drivers.filter(({ driver }) =>
    snapshot.creatableDrivers?.includes(driver),
  );
  const activeGateway = gateway.configured || gateway.applied;

  const primaryRows = rows.filter(isPrimaryEngine);
  const otherRows = rows.filter((row) => !isPrimaryEngine(row));
  const displayedPrimary = primaryRows.length > 0 ? primaryRows : rows;
  const displayedOther = primaryRows.length > 0 ? otherRows : [];

  const renderEngineRow = (row: ProviderReading) => {
    const lane = laneForProvider(row, lanes);
    const badge = row.inference ? laneBadge(lane) : { text: "Outside Pea" };
    const facts = [row.version, row.enabled && row.account ? row.account : null].filter(Boolean);
    const openDetail = () => {
      setSelectedId(row.id);
      setError(undefined);
    };
    return (
      <div key={row.id}>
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
                {lane?.state.is === "needs" ? lane.state.what : lane?.label}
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
  };

  const extraGroups: AccordionGroup[] = [
    ...(displayedOther.length > 0
      ? [
          {
            key: "other-drivers",
            label: "Other drivers",
            state: `${displayedOther.length} disabled`,
            body: (
              <div className="hairline-rows pt-1" role="group" aria-label="Other drivers">
                {displayedOther.map(renderEngineRow)}
              </div>
            ),
          },
        ]
      : []),
    {
      key: "defaults",
      label: "Agent defaults",
      state: gateway.host ? `${gateway.host} · tools configured` : "direct",
      body: (
        <div className="flex min-w-0 flex-col gap-2 pt-1">
          {activeGateway ? (
            <OutcomeLine
              kind="advisory"
              label="Gateway tools configured"
              says={`${activeGateway}/v1/mcp`}
            />
          ) : null}
          <AgentSettingsForm snapshot={snapshot} apply={apply} disabled={locked} />
        </div>
      ),
    },
  ];

  const statusError = error ?? staleError;

  return (
    <section aria-label="Providers" className="flex min-w-0 flex-col gap-2">
      {provider ? (
        <ProviderDetailView
          provider={provider}
          fields={fields}
          lane={laneForProvider(provider, lanes)}
          save={save}
          locked={locked}
          onFixGateway={() => {
            setSelectedId(null);
            setOpenExtra("defaults");
          }}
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
            <div className="hairline-rows" role="group" aria-label="Engines">
              {displayedPrimary.map(renderEngineRow)}
            </div>
          </Section>

          <div className="flex flex-wrap items-center justify-between gap-2">
            {creatable.length ? (
              <ListPopup
                anchor="trigger"
                aria-label="Provider drivers"
                triggerLabel="Add provider instance"
                trigger="Add instance"
                items={creatable}
                keyOf={(row) => row.driver}
                labelOf={(row) => row.label}
                row={(row) => ({ label: row.label })}
                empty="No provider drivers"
                searchAbove={7}
                disabled={locked}
                onPick={({ driver }) => setAdding(driver)}
              />
            ) : null}
            {activeGateway ? (
              <FactChip title={`Gateway tools configured at ${activeGateway}/v1/mcp`}>
                gateway tools configured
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
            label="More provider settings"
            open={openExtra}
            onOpen={setOpenExtra}
            groups={extraGroups}
          />
        </>
      )}

      {/* Reserved single-line slot so errors never shift rows when a control is pressed. */}
      <div className="min-h-(--item-h) flex items-center" aria-live="polite">
        {statusError ? <OutcomeLine kind="error" label={statusError} /> : null}
      </div>
    </section>
  );
}

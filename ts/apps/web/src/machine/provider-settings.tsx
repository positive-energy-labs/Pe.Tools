import type { Lane, LaneChoice } from "@pe/agent-contracts/pea-session";
import { useState } from "react";
import type {
  AgentSettingsAct,
  AgentSettingsSnapshot,
  ProviderReading,
} from "@pe/agent-contracts/agent-settings";
import { Button } from "@pe/kit/lang/button";
import { sessionPorts } from "#/workbench/session-ports";
import { Accordion, type AccordionGroup } from "@pe/kit/lang/accordion";
import { FactChip } from "@pe/kit/lang/chip";
import { OutcomeLine } from "@pe/kit/lang/outcome";
import { Row } from "@pe/kit/lang/row";
import { Section } from "@pe/kit/lang/section";
import { Switch } from "@pe/kit/lang/switch";
import { ProviderMark } from "#/components/lang/provider-mark";
import { AgentSettingsForm, type ApplySetting } from "./settings-fields";
import { ProviderDetailView } from "./provider-parts";
import { laneForProvider, laneBadge, readGatewayState } from "./provider-model";

export function ProviderSettings({
  snapshot,
  disabled,
  staleError,
  apply,
  lanes,
  initialProviderId,
  defaultChoice,
}: {
  snapshot: AgentSettingsSnapshot;
  disabled: boolean;
  staleError?: string;
  apply: (act: AgentSettingsAct) => Promise<void>;
  lanes?: readonly Lane[];
  /** Open a single engine's detail directly instead of the compact picker. */
  initialProviderId?: string;
  defaultChoice?: LaneChoice;
}) {
  const initialLane = lanes?.find(({ id }) => id === initialProviderId);
  const fixGateway = initialLane?.state.is === "needs" && initialLane.state.act === "fix-gateway";
  const [selected, setSelected] = useState<ProviderReading["id"] | undefined>(() =>
    fixGateway ? undefined : snapshot.providers?.find(({ id }) => id === initialProviderId)?.id,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [openExtra, setOpenExtra] = useState<string | null>(fixGateway ? "defaults" : null);

  const rows = snapshot.providers ?? [];
  const provider = selected ? rows.find(({ id }) => id === selected) : undefined;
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
  const activeGateway = gateway.configured || gateway.applied;

  const renderEngineRow = (row: ProviderReading) => {
    const lane = laneForProvider(row, lanes);
    const badge = laneBadge(lane);
    const facts = [row.version, row.enabled && row.account ? row.account : null].filter(Boolean);
    const openDetail = () => {
      setSelected(row.id);
      setError(undefined);
    };
    return (
      <div key={row.id}>
        <Row
          lines={2}
          role="button"
          tabIndex={0}
          lead={row.mark ? <ProviderMark harness={row.mark} aria-hidden /> : undefined}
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
                  disabled={locked || (lane?.state.is === "needs" && lane.state.act === "add-key")}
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
  const selectedLane = laneForProvider(provider, lanes);
  const makeDefault = async () => {
    if (locked || selectedLane?.state.is !== "ready") return;
    setBusy(true);
    setError(undefined);
    try {
      const result = await sessionPorts.agent.setModel({
        lane: selectedLane.id,
        model: selectedLane.state.models[0].model,
      });
      if (!result.ok) setError(result.detail);
    } catch {
      setError("Could not save the default for new chats.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-label="Providers" className="flex min-w-0 flex-col gap-2">
      {provider ? (
        <>
          <ProviderDetailView
            provider={provider}
            fields={fields}
            lane={laneForProvider(provider, lanes)}
            startKeyEntry={
              provider.id === initialProviderId &&
              initialLane?.state.is === "needs" &&
              initialLane.state.act === "add-key"
            }
            save={save}
            locked={locked}
            onFixGateway={() => {
              setSelected(undefined);
              setOpenExtra("defaults");
            }}
            onBack={() => {
              setSelected(undefined);
              setError(undefined);
            }}
          />
          {selectedLane?.state.is === "ready" ? (
            defaultChoice?.lane === selectedLane.id ? (
              <FactChip title="Used when opening a new chat">Default for new chats</FactChip>
            ) : (
              <Button
                kind="quiet"
                label="Use as default for new chats"
                refusal={locked ? "Settings are unavailable" : undefined}
                onClick={() => void makeDefault()}
              >
                Use as default for new chats
              </Button>
            )
          ) : null}
        </>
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
              {rows.map(renderEngineRow)}
            </div>
          </Section>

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

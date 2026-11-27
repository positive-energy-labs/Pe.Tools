import { Schema } from "effect";
import { AgentModels, type ModelChoice, type SessionView } from "@pe/agent-contracts/pea-session";
import { ListPopup } from "@pe/kit/lang/list-popup";
import { listOf } from "@pe/kit/lang/collection";
import { useEnvironmentReading } from "#/host/environment-state";
import { mapReading, previousOf } from "#/host/resource-state";

const request = { kind: "agent-models" } as const;
const decode = Schema.decodeUnknownOption(AgentModels);
const keyOf = ({ instanceId, model }: ModelChoice) => JSON.stringify([instanceId, model]);

export function ComposerModel({
  session,
  isNew,
  disabled,
  onPick,
}: {
  session: SessionView | undefined;
  isNew: boolean;
  disabled: boolean;
  onPick: (choice: ModelChoice) => void;
}) {
  const { reading } = useEnvironmentReading(request);
  const catalogs = mapReading(reading, (value) => {
    const decoded = decode(value);
    return decoded._tag === "Some" ? decoded.value : undefined;
  });
  const catalog = previousOf(catalogs);
  const current = isNew ? catalog?.defaultModel : session?.model;
  const failure = "The model catalog could not be read";
  const { items: models, status } = listOf(
    reading.state === "ready" && !catalog ? { state: "failed", message: failure } : catalogs,
    (value) => value?.models ?? [],
  );
  const selected = models.find(
    (row) => row.instanceId === current?.instanceId && row.model === current?.model,
  );
  const label = selected?.label ?? current?.model;
  const firstInstance = new Map<string, string>();
  const repeatedNames = new Set<string>();
  for (const { provider, instanceId } of models) {
    const first = firstInstance.get(provider);
    if (first === undefined) firstInstance.set(provider, instanceId);
    else if (first !== instanceId) repeatedNames.add(provider);
  }
  const groupOf = ({ provider, instanceId }: (typeof models)[number]) =>
    repeatedNames.has(provider) ? `${provider} (${instanceId})` : provider;
  return (
    <ListPopup
      anchor="trigger"
      side="top"
      aria-label="Models"
      triggerLabel={label ? `Choose a model, current model ${label}` : "Choose a model"}
      trigger={label ?? "Choose a model"}
      disabled={disabled}
      items={models}
      keyOf={keyOf}
      labelOf={({ label }) => label}
      groupOf={groupOf}
      groupCounts={false}
      filter="substring"
      searchAbove={10}
      searchPlaceholder="Find a model"
      status={status}
      failure={failure}
      select="single"
      selected={selected ? [keyOf(selected)] : []}
      row={({ label, enabled }) => ({
        label,
        refusal:
          status !== "ready"
            ? "Waiting for the model catalog"
            : !enabled
              ? "This provider is unavailable"
              : undefined,
      })}
      empty="No models offered. Check Agent settings."
      onPick={(row) => {
        if (row !== selected) onPick({ instanceId: row.instanceId, model: row.model });
      }}
    />
  );
}

import { Schema } from "effect";
import {
  AgentModels,
  type ModelChoice,
  type ModelTrait,
  type SessionView,
} from "@pe/agent-contracts/pea-session";
import { ListPopup } from "@pe/kit/lang/list-popup";
import { listOf } from "@pe/kit/lang/collection";
import { useEnvironmentReading } from "#/host/environment-state";
import { mapReading, previousOf } from "#/host/resource-state";

const request = { kind: "agent-models" } as const;
const decode = Schema.decodeUnknownOption(AgentModels);
const keyOf = ({ instanceId, model }: ModelChoice) => JSON.stringify([instanceId, model]);

export function useComposerModels(
  session: SessionView | undefined,
  isNew: boolean,
  draft: ModelChoice | undefined,
) {
  const { reading } = useEnvironmentReading(request);
  const catalogs = mapReading(reading, (value) => {
    const decoded = decode(value);
    return decoded._tag === "Some" ? decoded.value : undefined;
  });
  const catalog = previousOf(catalogs);
  const current = isNew ? (draft ?? catalog?.defaultModel) : session?.model;
  const failure = "The model catalog could not be read";
  const { items: models, status } = listOf(
    reading.state === "ready" && !catalog ? { state: "failed", message: failure } : catalogs,
    (value) => value?.models ?? [],
  );
  const selected = models.find(
    (row) => row.instanceId === current?.instanceId && row.model === current?.model,
  );
  return { current, selected, models, status, failure };
}

export function ComposerModel({
  catalog: { current, selected, models, status, failure },
  disabled,
  onPick,
}: {
  catalog: ReturnType<typeof useComposerModels>;
  disabled: boolean;
  onPick: (choice: ModelChoice) => void;
}) {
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
    <>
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
      {selected?.traits?.map((trait) => (
        <TraitChip
          key={trait.id}
          trait={trait}
          value={current?.options?.find(({ id }) => id === trait.id)?.value}
          disabled={disabled || status !== "ready" || !selected.enabled}
          onPick={(value) =>
            onPick({
              instanceId: selected.instanceId,
              model: selected.model,
              options: [
                ...(current?.options ?? []).filter(({ id }) => id !== trait.id),
                { id: trait.id, value },
              ],
            })
          }
        />
      ))}
    </>
  );
}

function TraitChip({
  trait,
  value,
  disabled,
  onPick,
}: {
  trait: ModelTrait;
  value: string | boolean | undefined;
  disabled: boolean;
  onPick: (value: string | boolean) => void;
}) {
  const word = trait.label.replace(/ mode$/i, "").toLowerCase();
  let choices: readonly { id: string | boolean; label: string }[];
  if (trait.kind === "boolean") {
    choices = [
      { id: true, label: word },
      { id: false, label: `not ${word}` },
    ];
  } else {
    choices = trait.choices;
    const on = choices.find((option) => option.id === "on");
    const off = choices.find((option) => option.id === "off");
    const fast = choices.find((option) => option.label.toLowerCase() === "fast");
    if (choices.length === 2 && on && off)
      choices = [
        { id: on.id, label: word },
        { id: off.id, label: `not ${word}` },
      ];
    else if (choices.length === 2 && fast)
      choices = choices.map((option) => ({
        id: option.id,
        label: option === fast ? "fast" : "not fast",
      }));
  }
  if (!choices.length) return null;
  const current = choices.find(({ id }) => id === (value ?? trait.defaultValue));
  const label = current?.label ?? `Default ${word}`;
  return (
    <ListPopup
      anchor="trigger"
      side="top"
      aria-label={trait.label}
      triggerLabel={`Choose ${word}, current ${label}`}
      trigger={label}
      disabled={disabled}
      items={choices}
      empty="No options"
      keyOf={({ id }) => String(id)}
      labelOf={({ label }) => label}
      row={({ label }) => ({ label })}
      select="single"
      selected={current ? [String(current.id)] : []}
      onPick={({ id }) => {
        if (current?.id !== id) onPick(id);
      }}
    />
  );
}

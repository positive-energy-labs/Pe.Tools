// The provider control: the engine's mark, then the chosen model and reasoning as words. It opens
// one layered picker (engine, model, reasoning, fast). The inference lane is shown read-only: the
// host gives a lane per engine for the whole machine, not per thread, so there is nothing to pick.
import { useEffect, useState } from "react";
import { Schema } from "effect";
import {
  AgentModels,
  type ModelChoice,
  type ModelTrait,
  type SessionView,
} from "@pe/agent-contracts/pea-session";
import type { ProviderReading } from "@pe/agent-contracts/agent-settings";
import { ListPopup } from "@pe/kit/lang/list-popup";
import { listOf, type Level } from "@pe/kit/lang/collection";
import { ShedWords } from "@pe/kit/lang/shed-words";
import { Button } from "@pe/kit/lang/button";
import { ProviderMark } from "#/components/lang/provider-mark";
import { useEnvironmentReading } from "#/host/environment-state";
import { mapReading, previousOf } from "#/host/resource-state";
import { peClient } from "#/host/pe-client";

const request = { kind: "agent-models" } as const;
const decode = Schema.decodeUnknownOption(AgentModels);
type Row = AgentModels["models"][number];
export type Lane = NonNullable<ProviderReading["inference"]>;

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

/** Engines as the catalog names them (`provider`), in catalog order; one model per id within an
 *  engine, the chosen instance first, then an enabled one. */
export function enginesOf(models: readonly Row[], current?: { instanceId?: string }) {
  const engines = new Map<string, Row[]>();
  for (const row of models) {
    const rows = engines.get(row.provider) ?? [];
    engines.set(row.provider, rows);
    const at = rows.findIndex(({ model }) => model === row.model);
    if (at < 0) rows.push(row);
    else if (
      row.instanceId === current?.instanceId ||
      (!rows[at]!.enabled && row.enabled && rows[at]!.instanceId !== current?.instanceId)
    )
      rows[at] = row;
  }
  return [...engines].map(([name, rows]) => ({ name, rows }));
}

const isReasoning = ({ id, label }: ModelTrait) => /effort|reasoning/i.test(`${id} ${label}`);
const isFast = (trait: ModelTrait) =>
  /fast/i.test(`${trait.id} ${trait.label}`) ||
  (trait.kind === "select" &&
    trait.choices.some(({ id, label }) => /^fast$/i.test(id) || /^fast$/i.test(label)));

/** A trait's choices in the words the picker shows: on/off and fast pairs read as "fast"/"not fast". */
export function choicesOf(trait: ModelTrait): readonly { id: string | boolean; label: string }[] {
  const word = trait.label.replace(/ mode$/i, "").toLowerCase();
  if (trait.kind === "boolean")
    return [
      { id: true, label: word },
      { id: false, label: `not ${word}` },
    ];
  const { choices } = trait;
  const on = choices.find(({ id }) => id === "on");
  const off = choices.find(({ id }) => id === "off");
  const fast = choices.find(({ label }) => label.toLowerCase() === "fast");
  if (choices.length === 2 && on && off)
    return [
      { id: on.id, label: word },
      { id: off.id, label: `not ${word}` },
    ];
  if (choices.length === 2 && fast)
    return choices.map(({ id }) => ({ id, label: id === fast.id ? "fast" : "not fast" }));
  return choices;
}

/** The trait rungs in picker order: reasoning, then fast, then any other the catalog offers. */
export function traitRungs(traits: readonly ModelTrait[] = []) {
  const reasoning = traits.find(isReasoning);
  const fast = traits.find(isFast);
  return [
    { word: "reasoning", label: "Reasoning", trait: reasoning },
    { word: "fast", label: "Fast", trait: fast },
    ...traits
      .filter((trait) => trait !== reasoning && trait !== fast)
      .map((trait) => ({ word: trait.id, label: trait.label, trait })),
  ];
}

type Chosen = { options?: ModelChoice["options"] } | undefined;
const valueOf = (choice: Chosen, trait: ModelTrait) =>
  choice?.options?.find(({ id }) => id === trait.id)?.value ?? trait.defaultValue;
export const traitWord = (choice: Chosen, trait: ModelTrait | undefined) =>
  trait ? choicesOf(trait).find(({ id }) => id === valueOf(choice, trait))?.label : undefined;

/** The model's name with the engine's own word dropped, since the mark beside it says the engine:
 *  "Claude Sonnet 5.5" under Claude, or under any engine wearing the Claude mark, reads "Sonnet 5.5".
 *  A label that is only that word stays. */
export function modelWord(label: string, engine: string, mark?: string) {
  const first = label.split(/[\s-]/, 1)[0]!.toLowerCase();
  const rest = label.slice(first.length).replace(/^[\s-]+/, "");
  return rest && (first === engine.toLowerCase() || first === mark) ? rest : label;
}

/** The lane in words: which credential, and whether requests go through the firm's gateway. */
export function laneWords(lane: Lane, mark?: string) {
  const credential = {
    subscription:
      mark === "codex"
        ? "ChatGPT subscription"
        : `${mark === "claude" ? "Claude " : ""}subscription`,
    "personal-key": "your key",
    "firm-key": "firm key",
    "gateway-key": "gateway key",
    none: "no credential",
  }[lane.credential];
  const route = lane.gateway ? (URL.parse(lane.gateway)?.hostname ?? lane.gateway) : "direct";
  return {
    short: `${credential}, ${lane.gateway ? "gateway" : "direct"}`,
    long: `${credential}, ${lane.gateway ? `via ${route}` : route}${lane.pending ? "; a change applies when runs finish" : ""}`,
  };
}

/** The thread's engine's lane, or what the instance says when it keeps its own environment. */
export const laneOf = (provider: ProviderReading | undefined) =>
  !provider
    ? undefined
    : provider.inference
      ? laneWords(provider.inference, provider.mark)
      : { short: "own environment", long: "its own environment variables" };

/** The machine's providers, for each instance's mark and lane. Read once per mount and again on
 *  each picker open: the host offers no reading for agent settings, only a call. */
export function useProviders(remote: boolean, open: boolean) {
  const [providers, setProviders] = useState<readonly ProviderReading[]>();
  useEffect(() => {
    if (!remote) return;
    const request = new AbortController();
    peClient
      .call("agent-settings.get", {}, { signal: request.signal })
      .then((snapshot) => setProviders(snapshot?.providers ?? []))
      .catch(() => {
        if (!request.signal.aborted) setProviders(undefined);
      });
    return () => request.abort();
  }, [remote, open]);
  return providers;
}

type Hit =
  | { rung: "engine"; key: string; label: string }
  | { rung: "model"; key: string; label: string; row: Row }
  | { rung: "trait"; key: string; label: string; trait: ModelTrait; value: string | boolean };

/** The picker rung each command opens. */
export const PICKER_RUNG = { engine: 0, model: 1, reasoning: 2, fast: 3 } as const;

export function ProviderControl({
  catalog: { current, selected, models, status, failure },
  providers,
  disabled,
  open,
  onOpenChange,
  rung,
  onPick,
}: {
  catalog: ReturnType<typeof useComposerModels>;
  providers: readonly ProviderReading[] | undefined;
  disabled: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The rung to open on (a typed command); undefined opens on the engine. */
  rung: number | undefined;
  onPick: (choice: ModelChoice) => void;
}) {
  const engines = enginesOf(models, current);
  const engine = selected?.provider ?? engines[0]?.name;
  const [browsing, setBrowsing] = useState<string>();
  const shown = browsing ?? engine;
  const provider = providers?.find(
    ({ id }) => id === (selected?.instanceId ?? current?.instanceId),
  );
  const markOf = (name: string | undefined) =>
    providers?.find(({ id }) =>
      models.some((row) => row.provider === name && row.instanceId === id),
    )?.mark ?? name?.toLowerCase();
  const rungs = traitRungs(selected?.traits);
  const reasoning = traitWord(current, rungs[0]!.trait);
  const lane = laneOf(provider);
  const refusal = (row: Row) =>
    status !== "ready"
      ? "Waiting for the model catalog"
      : !row.enabled
        ? "This provider is unavailable"
        : undefined;
  const pickTrait = (trait: ModelTrait, value: string | boolean) => {
    if (!selected) return;
    onPick({
      instanceId: selected.instanceId,
      model: selected.model,
      options: [
        ...(current?.options ?? []).filter(({ id }) => id !== trait.id),
        { id: trait.id, value },
      ],
    });
  };
  const levels: Level<Hit>[] = [
    {
      label: "Engine",
      crumb: shown ?? "Engine",
      independent: true,
      items: () =>
        engines.map(({ name }) => ({ rung: "engine", key: `engine:${name}`, label: name })),
      onPick: (hit) => setBrowsing(hit.label),
    },
    {
      label: "Model",
      crumb:
        shown === engine && selected ? modelWord(selected.label, engine, markOf(engine)) : "Model",
      independent: true,
      note: `No ${shown ?? ""} models offered. Check Agent settings.`,
      items: () =>
        (engines.find(({ name }) => name === shown)?.rows ?? []).map((row) => ({
          rung: "model",
          key: `model:${row.instanceId}:${row.model}`,
          label: row.label,
          row,
        })),
      onPick: (hit) => {
        if (hit.rung !== "model" || refusal(hit.row) || hit.row === selected) return;
        onPick({ instanceId: hit.row.instanceId, model: hit.row.model });
      },
    },
    ...rungs.map(
      ({ label, trait }): Level<Hit> => ({
        label,
        crumb: traitWord(current, trait) ?? label,
        independent: true,
        note: selected
          ? `${modelWord(selected.label, engine ?? "", markOf(engine))} has no ${label.toLowerCase()} choice`
          : "Choose a model first",
        items: () =>
          trait && selected
            ? choicesOf(trait).map(({ id, label }) => ({
                rung: "trait",
                key: `trait:${trait.id}:${String(id)}`,
                label,
                trait,
                value: id,
              }))
            : [],
        onPick: (hit) => {
          if (hit.rung === "trait" && hit.value !== valueOf(current, hit.trait))
            pickTrait(hit.trait, hit.value);
        },
      }),
    ),
  ];
  const chosen = selected
    ? [
        `engine:${selected.provider}`,
        `model:${selected.instanceId}:${selected.model}`,
        ...rungs.flatMap(({ trait }) =>
          trait ? [`trait:${trait.id}:${String(valueOf(current, trait))}`] : [],
        ),
      ]
    : [];
  const words = selected
    ? [modelWord(selected.label, selected.provider, markOf(selected.provider)), reasoning]
        .filter(Boolean)
        .join(" ")
    : undefined;
  return (
    <ListPopup<Hit>
      key={rung ?? "engine"}
      anchor="trigger"
      face={selected ? "inline" : "icon"}
      side="top"
      open={open}
      onOpenChange={(next) => {
        onOpenChange(next);
        if (!next) setBrowsing(undefined);
      }}
      disabled={disabled}
      aria-label="Engine, model, reasoning and fast"
      triggerLabel={
        words
          ? `Choose a model, current ${selected!.label}${reasoning ? `, ${reasoning}` : ""}`
          : "Choose a model"
      }
      title={
        selected
          ? [selected.provider, selected.label, reasoning].filter(Boolean).join(", ")
          : "Choose a model"
      }
      trigger={
        <>
          <ProviderMark harness={markOf(selected?.provider)} aria-hidden />
          {selected ? (
            <ShedWords>
              {modelWord(selected.label, selected.provider, markOf(selected.provider))}
              {reasoning ? <span className="text-ink-2">{reasoning}</span> : null}
            </ShedWords>
          ) : null}
        </>
      }
      header={
        lane ? (
          <p className="m-0 px-1 t-small text-ink-2">
            {selected?.provider} lane: <span className="face-mono">{lane.long}</span>
          </p>
        ) : null
      }
      levels={levels}
      startLevel={rung ?? 0}
      status={status}
      failure={failure}
      keyOf={({ key }) => key}
      labelOf={({ label }) => label}
      filter="substring"
      searchPlaceholder="Find an engine, model or choice"
      select="single"
      selected={chosen}
      empty="No models offered. Check Agent settings."
      row={(hit) => ({
        lead:
          hit.rung === "engine" ? (
            <ProviderMark harness={markOf(hit.label)} aria-hidden />
          ) : undefined,
        label: hit.label,
        refusal: hit.rung === "model" ? refusal(hit.row) : undefined,
      })}
      footer={(level) =>
        level >= PICKER_RUNG.reasoning ? (
          <div className="flex justify-end">
            <Button label="Close the picker" onClick={() => onOpenChange(false)}>
              Done
            </Button>
          </div>
        ) : null
      }
    />
  );
}

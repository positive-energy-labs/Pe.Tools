import { useState } from "react";
import {
  type Lane,
  type LaneChoice,
  type LaneId,
  type Model,
  type ModelTrait,
  type SessionView,
} from "@pe/agent-contracts/pea-session";
import { ListPopup } from "@pe/kit/lang/list-popup";
import { listOf, type Level } from "@pe/kit/lang/collection";
import { ShedWords } from "@pe/kit/lang/shed-words";
import { Button } from "@pe/kit/lang/button";
import { ProviderMark } from "#/components/lang/provider-mark";
import { previousOf } from "#/host/resource-state";
import { providerSettingsDestination, settingsDestination } from "#/machine/model";
import { useDestination } from "#/navigation/state";

import { applyAgentSettingsAct } from "#/machine/agent-settings";
import { laneActLabel } from "#/machine/provider-model";
import { useLaneReading } from "#/host/agent-lanes";

export function LaneRepair({ lane, onNavigate }: { lane: Lane; onNavigate?: () => void }) {
  const go = useDestination();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  if (lane.state.is !== "needs") return null;
  const { act } = lane.state;
  const repair = async () => {
    setBusy(true);
    setError(undefined);
    try {
      if (act === "check-again" || act === "install" || act === "sign-in")
        await applyAgentSettingsAct({ kind: act, instanceId: lane.id });
      if (act !== "check-again") {
        onNavigate?.();
        go(providerSettingsDestination(lane.id));
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not complete the engine action.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <span
      className="flex flex-col items-start"
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <Button
        kind="quiet"
        label={laneActLabel[act]}
        refusal={busy ? "Working" : undefined}
        onClick={() => void repair()}
      >
        {laneActLabel[act]}
      </Button>
      {error ? (
        <span role="alert" className="t-small">
          {error}
        </span>
      ) : null}
    </span>
  );
}

type ReadyLane = Lane & { state: Extract<Lane["state"], { is: "ready" }> };

export function readyLanes(lanes: readonly Lane[]): readonly ReadyLane[] {
  return lanes.flatMap((lane) =>
    lane.state.is === "ready" ? [{ ...lane, state: lane.state }] : [],
  );
}

export function useComposerModels(
  session: SessionView | undefined,
  isNew: boolean,
  draftModel?: LaneChoice,
) {
  const reading = useLaneReading();
  const catalog = previousOf(reading);
  const failure = "The engine lanes could not be read";
  const { items: lanes, status } = listOf(
    reading.state === "ready" && !catalog ? { state: "failed", message: failure } : reading,
    (value) => value?.lanes ?? [],
  );
  const choice = status === "ready" ? (draftModel ?? catalog?.default) : undefined;
  const current = isNew ? choice : session?.model;
  const lane = lanes.find(({ id }) => id === current?.lane);
  const selected =
    lane?.state.is === "ready"
      ? lane.state.models.find(({ model }) => model === current?.model)
      : undefined;
  return {
    current,
    defaultModel: isNew && selected ? choice : undefined,
    lane,
    selected,
    lanes,
    status,
    failure,
  };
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

type Chosen = { options?: LaneChoice["options"] } | undefined;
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

type Hit =
  | { rung: "engine"; key: string; label: string; lane: Lane }
  | { rung: "model"; key: string; label: string; model: Model; lane: LaneId }
  | { rung: "trait"; key: string; label: string; trait: ModelTrait; value: string | boolean };

/** The picker rung each command opens. */
export const PICKER_RUNG = { engine: 0, model: 1, reasoning: 2, fast: 3 } as const;

export function ProviderControl({
  catalog: { current, lane, selected, lanes, status, failure },
  isNew,
  disabled,
  open,
  onOpenChange,
  rung,
  query,
  onPick,
}: {
  catalog: ReturnType<typeof useComposerModels>;
  isNew: boolean;
  disabled: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The rung to open on (a typed command). */
  rung: number | undefined;
  /** What was typed after the command ("/model sonnet"): the rung's search, prefilled. */
  query?: string;
  onPick: (choice: LaneChoice) => void;
}) {
  const go = useDestination();
  const engines = readyLanes(lanes);
  const engine = current?.lane ?? (isNew ? engines[0]?.id : undefined);
  const [browsing, setBrowsing] = useState<LaneId>();
  const shown = (isNew ? browsing : undefined) ?? engine;
  const shownLane = engines.find(({ id }) => id === shown);
  const wordOf = (model: Model) => modelWord(model.label, lane?.engine ?? "");
  const rungs = traitRungs(selected?.traits);
  const reasoning = traitWord(current, rungs[0]!.trait);
  const refusal = status !== "ready" ? "Waiting for the engine lanes" : undefined;
  const traitRefusal = selected ? refusal : undefined;
  const offered = new Set(selected?.traits?.map(({ id }) => id));
  const kept = (current?.options ?? []).filter(({ id }) => offered.has(id));
  const pickTrait = (trait: ModelTrait, value: string | boolean) => {
    if (!selected || !lane || traitRefusal) return;
    onPick({
      lane: lane.id,
      model: selected.model,
      options: [...kept.filter(({ id }) => id !== trait.id), { id: trait.id, value }],
    });
  };
  const levels: Level<Hit>[] = [
    {
      label: "Engine",
      crumb: shownLane?.label ?? "Engine",
      independent: true,
      items: () =>
        lanes.map((entry) => ({
          rung: "engine",
          key: `engine:${entry.id}`,
          label: entry.label,
          lane: entry,
        })),
      onPick: (hit) => {
        if (hit.rung === "engine" && hit.lane.state.is === "ready") setBrowsing(hit.lane.id);
      },
    },
    {
      label: "Model",
      crumb: shown === engine && selected ? wordOf(selected) : "Model",
      independent: true,
      note: "No models offered. Open Pea settings to manage engines.",
      items: () =>
        shownLane?.state.models.map((model) => ({
          rung: "model",
          key: `model:${shownLane.id}:${model.model}`,
          label: model.label,
          model,
          lane: shownLane.id,
        })) ?? [],
      onPick: (hit) => {
        if (
          hit.rung !== "model" ||
          refusal ||
          (hit.lane === current?.lane && hit.model.model === selected?.model)
        )
          return;
        onPick({ lane: hit.lane, model: hit.model.model });
      },
    },
    ...rungs.map(
      ({ label, trait }): Level<Hit> => ({
        label,
        crumb: traitWord(current, trait) ?? label,
        independent: true,
        note: selected
          ? `${wordOf(selected)} has no ${label.toLowerCase()} choice`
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
  const chosen =
    selected && lane
      ? [
          `engine:${lane.id}`,
          `model:${lane.id}:${selected.model}`,
          ...rungs.flatMap(({ trait }) =>
            trait ? [`trait:${trait.id}:${String(valueOf(current, trait))}`] : [],
          ),
        ]
      : [];
  const words = selected ? [wordOf(selected), reasoning].filter(Boolean).join(" ") : undefined;
  return (
    <ListPopup<Hit>
      key={`${rung ?? "engine"}:${query ?? ""}`}
      anchor="trigger"
      face={selected ? "inline" : "icon"}
      side="top"
      open={open}
      onOpenChange={(next) => {
        onOpenChange(next);
        if (!next) setBrowsing(undefined);
      }}
      disabled={disabled}
      aria-label={isNew ? "Engine, model, reasoning and fast" : "Model, reasoning and fast"}
      triggerLabel={
        words
          ? `Choose a model, current ${selected!.label}${reasoning ? `, ${reasoning}` : ""}`
          : "Choose a model"
      }
      title={
        selected
          ? [lane?.label, selected.label, reasoning].filter(Boolean).join(", ")
          : "Choose a model"
      }
      trigger={
        <>
          {lane && <ProviderMark harness={lane.engine} aria-hidden />}
          {selected ? (
            <ShedWords>
              {wordOf(selected)}
              {reasoning ? <span className="text-ink-2">{reasoning}</span> : null}
            </ShedWords>
          ) : null}
        </>
      }
      header={
        lane || !isNew ? (
          <p className="m-0 px-1 t-small text-ink-2">
            {lane?.label ?? "Engine unavailable"}
            {lane?.state.is === "needs" ? ` · ${lane.state.what}` : null}
          </p>
        ) : null
      }
      levels={isNew ? levels : levels.slice(1)}
      startLevel={isNew ? (rung ?? 0) : Math.max(0, (rung ?? 0) - 1)}
      initialQuery={!isNew && rung === PICKER_RUNG.engine ? undefined : query}
      status={status}
      failure={failure}
      keyOf={({ key }) => key}
      labelOf={({ label }) => label}
      filter="substring"
      searchPlaceholder={isNew ? "Find an engine, model or choice" : "Find a model or choice"}
      select="single"
      selected={chosen}
      empty="No models offered. Open Pea settings to manage engines."
      row={(hit) => ({
        lead:
          hit.rung === "engine" ? (
            <ProviderMark harness={hit.lane.engine} aria-hidden />
          ) : undefined,
        label: hit.label,
        ...(hit.rung === "engine"
          ? hit.lane.state.is === "ready"
            ? {}
            : {
                refusal:
                  hit.lane.state.is === "needs"
                    ? hit.lane.state.what
                    : hit.lane.state.is === "checking"
                      ? "Checking engine status."
                      : "Engine is disabled.",
                lines: 2,
                sub:
                  hit.lane.state.is === "needs"
                    ? hit.lane.state.what
                    : hit.lane.state.is === "checking"
                      ? "Checking engine status."
                      : "Engine is disabled.",
                persistentActions: true,
                actions: <LaneRepair lane={hit.lane} onNavigate={() => onOpenChange(false)} />,
              }
          : { refusal: hit.rung === "model" ? refusal : traitRefusal }),
      })}
      footer={(level) => (
        <div className="flex justify-between gap-1">
          <Button
            kind="quiet"
            label="Open Pea settings"
            onClick={() => {
              onOpenChange(false);
              go(settingsDestination("pea"));
            }}
          >
            Pea settings
          </Button>
          {level + (isNew ? 0 : 1) >= PICKER_RUNG.reasoning ? (
            <div className="flex gap-1">
              <Button
                label="Use the model's defaults"
                refusal={
                  !selected
                    ? "Choose a model first"
                    : (traitRefusal ??
                      (current?.options?.length ? undefined : "Already the defaults"))
                }
                onClick={() => selected && lane && onPick({ lane: lane.id, model: selected.model })}
              >
                Defaults
              </Button>
              <Button label="Close the picker" onClick={() => onOpenChange(false)}>
                Done
              </Button>
            </div>
          ) : null}
        </div>
      )}
    />
  );
}

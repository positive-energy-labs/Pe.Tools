import { useEffect, useState } from "react";
import { ChevronDown } from "lucide-react";
import { useAddressVisit } from "#/route/address-transport";
import {
  resolveLaneChoice,
  type LaneChoice,
  type Lanes,
  type ModelTrait,
  type SessionView,
} from "@pe/agent-contracts/pea-session";
import type { Reading } from "@pe/agent-contracts";
import { listOf } from "@pe/kit/lang/list";
import { Command, type CommandGroup, type CommandItem } from "@pe/kit/lang/command";
import { OutcomeLine } from "@pe/kit/lang/outcome";
import { Popover, PopoverContent, PopoverTrigger } from "@pe/kit/lang/popover";
import { ShedWords } from "#/chat/shed-words";
import { Button } from "@pe/kit/lang/button";
import { Switcher } from "@pe/kit/lang/switcher";
import { TooltipHint } from "@pe/kit/lang/tooltip";
import { ProviderMark } from "#/components/lang/provider-mark";
import { previousOf } from "#/host/resource-state";
import { settingsDestination } from "#/machine/model";
import { useDestination } from "#/navigation/state";

import { LaneRepair } from "#/machine/provider-repair";
import { laneTitle, useLaneReading } from "#/host/agent-lanes";
import { choiceKey, laneCommandGroups, laneHits, modelWord, type LaneHit } from "#/host/lane-list";

export function useComposerModels(
  session: SessionView | undefined,
  isNew: boolean,
  draftModel?: LaneChoice,
  chooseSetup?: boolean,
) {
  return composerModels(useLaneReading(), session?.model, isNew, draftModel, chooseSetup);
}

/** What the picker reads from one lanes reading: the chosen lane and model, resolved so options
 *  the model no longer offers are dropped (`resolveLaneChoice`). */
export function composerModels(
  reading: Reading<Lanes | undefined>,
  /** A started chat's model and lane, for life. */
  started: SessionView["model"] | undefined,
  isNew: boolean,
  draftModel?: LaneChoice,
  chooseSetup?: boolean,
) {
  const catalog = previousOf(reading);
  const failure = "Engine choices could not be read";
  const { items: lanes, status } = listOf(
    reading.state === "ready" && !catalog ? { state: "failed", message: failure } : reading,
    (value) => value?.lanes ?? [],
  );
  const checking =
    status === "ready" && lanes.length > 0 && lanes.every(({ state }) => state.is === "checking");
  const choice = status === "ready" && !chooseSetup ? (draftModel ?? catalog?.default) : undefined;
  const stored = isNew
    ? choice
    : started?.lane.kind === "live"
      ? { ...started, lane: started.lane.id }
      : undefined;
  const lane = lanes.find(({ id }) => id === stored?.lane);
  const resolved = stored && resolveLaneChoice(lanes, stored);
  const current = resolved?.choice ?? stored;
  const selected = resolved?.model;
  return {
    current,
    defaultModel: isNew ? resolved?.choice : undefined,
    /** Where new chats start, as the host saved it. */
    startsHere: status === "ready" ? catalog?.default : undefined,
    lane,
    selected,
    lanes,
    status: checking ? ("pending" as const) : status,
    failure,
  };
}

const isReasoning = ({ id, label }: ModelTrait) => /effort|reasoning/i.test(`${id} ${label}`);
const isFast = (trait: ModelTrait) =>
  /fast/i.test(`${trait.id} ${trait.label}`) ||
  (trait.kind === "select" &&
    trait.choices.some(({ id, label }) => /^fast$/i.test(id) || /^fast$/i.test(label)));

/** A trait's choices in the words the picker shows: on/off and fast pairs read as "fast"/"not fast". */
function choicesOf(trait: ModelTrait): readonly { id: string | boolean; label: string }[] {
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

type TraitHit = {
  kind: "trait";
  key: string;
  label: string;
  trait: ModelTrait;
  value: string | boolean;
};
type HitItem = CommandItem & { hit: LaneHit | TraitHit };

/** The picker rung each command opens. The models come first and are grouped by engine and payer,
 *  so "/engine codex" is the model rung searching the Codex sections. */
export const PICKER_RUNG = { engine: 0, model: 0, reasoning: 1, fast: 2 } as const;

/** The composer's picker: the one lane list (`#/host/lane-list`) in a popover, with segmented tabs
 *  for the chosen model's traits. In a draft a pick chooses engine, payer and model at once and
 *  becomes where new chats start; a started chat lists only its own section. */
export function ProviderControl({
  catalog: { current, lane, selected, lanes, status, failure, startsHere },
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
  const visit = useAddressVisit();
  const [level, setLevel] = useState(rung ?? 0);
  useEffect(() => {
    setLevel(rung ?? 0);
  }, [rung, open]);

  const { hits, hidden } = isNew
    ? laneHits(lanes)
    : laneHits(
        lanes.filter(({ id }) => id === current?.lane),
        { started: true },
      );
  const wordOf = (model: { label: string }) => modelWord(model.label, lane?.engine ?? "");
  const rungs = traitRungs(selected?.traits);
  const reasoning = traitWord(current, rungs[0]?.trait);
  const refusal = status !== "ready" ? "Waiting for engine choices" : undefined;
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

  const activeRung = level > 0 ? rungs[level - 1] : undefined;
  const groups: CommandGroup<HitItem>[] =
    level === 0
      ? laneCommandGroups({
          hits,
          lanes,
          currentKey: current ? choiceKey(current) : undefined,
          startsHere: isNew ? startsHere : undefined,
          action: (entry) => <LaneRepair lane={entry} onNavigate={() => onOpenChange(false)} />,
          refusal,
        })
      : [
          {
            key: activeRung?.word ?? "trait",
            label: "",
            items: (() => {
              const trait = activeRung?.trait;
              if (!trait || !selected) return [];
              return choicesOf(trait).map(
                ({ id, label }): HitItem => ({
                  value: `trait:${trait.id}:${String(id)}`,
                  label,
                  refusal: traitRefusal,
                  selected: valueOf(current, trait) === id,
                  hit: {
                    kind: "trait",
                    key: `trait:${trait.id}:${String(id)}`,
                    label,
                    trait,
                    value: id,
                  },
                }),
              );
            })(),
          },
        ];

  const words = selected ? [wordOf(selected), reasoning].filter(Boolean).join(" ") : undefined;
  // The closed control says why there is no model before it asks for one.
  const unchosen =
    status === "failed"
      ? failure
      : refusal
        ? refusal
        : hits.some((hit) => hit.kind === "model")
          ? "Choose a model"
          : "No models offered";

  const tabOptions = [
    { value: "0", label: selected ? wordOf(selected) : "Model", title: "Model" },
    ...rungs.map(({ label, trait }, i) => ({
      value: String(i + 1),
      label: traitWord(current, trait) ?? label,
      title: label,
    })),
  ];

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <TooltipHint
        content={
          selected && lane
            ? [laneTitle(lane), selected.label, reasoning].filter(Boolean).join(", ")
            : unchosen
        }
      >
        <PopoverTrigger
          disabled={disabled}
          aria-haspopup="listbox"
          aria-label={
            words && selected
              ? `Choose a model, current ${selected.label}${reasoning ? `, ${reasoning}` : ""}`
              : unchosen
          }
          className="inline-flex min-w-0 cursor-pointer items-center gap-1 t-small"
        >
          {lane && <ProviderMark harness={lane.engine} aria-hidden />}
          {selected ? (
            <ShedWords>
              {wordOf(selected)}
              {reasoning ? <span className="text-ink-2">{reasoning}</span> : null}
            </ShedWords>
          ) : (
            <span className="min-w-0 truncate">{unchosen}</span>
          )}
          <ChevronDown aria-hidden className="size-3 shrink-0 text-ink-2" />
        </PopoverTrigger>
      </TooltipHint>
      <PopoverContent
        side="top"
        aria-label="Model, reasoning and fast"
        className="flex w-[min(22rem,var(--available-width))] flex-col overflow-hidden p-1"
      >
        <Command<HitItem>
          key={`${level}:${query ?? ""}`}
          label="Model, reasoning and fast"
          placeholder="Find a model or choice"
          initialQuery={query}
          autoFocus
          header={
            <div className="flex flex-col gap-1">
              <Switcher
                ariaLabel="Model or trait"
                value={String(level)}
                onChange={(next) => setLevel(Number(next))}
                options={tabOptions}
              />
              {status === "pending" ? (
                <OutcomeLine kind="busy" label="Checking engines…" />
              ) : status === "failed" ? (
                <OutcomeLine kind="error" label={failure} />
              ) : null}
            </div>
          }
          groups={groups}
          empty={
            level === 0
              ? "No models offered. Open Pea settings to manage engines."
              : selected && activeRung
                ? `${wordOf(selected)} has no ${activeRung.label.toLowerCase()} choice`
                : "Choose a model first"
          }
          footer={
            <div className="flex items-center justify-between gap-1">
              <Button
                kind="quiet"
                label="Open Pea settings"
                onClick={() => {
                  onOpenChange(false);
                  go(settingsDestination("pea"), visit());
                }}
              >
                Pea settings
              </Button>
              {level === 0 && hidden ? (
                <span className="t-small text-ink-2">{hidden} more not ready</span>
              ) : null}
              {level >= PICKER_RUNG.reasoning ? (
                <div className="flex gap-1">
                  <Button
                    label="Use the model's defaults"
                    refusal={
                      !selected
                        ? "Choose a model first"
                        : (traitRefusal ??
                          (current?.options?.length ? undefined : "Already the defaults"))
                    }
                    onClick={() =>
                      selected && lane && onPick({ lane: lane.id, model: selected.model })
                    }
                  >
                    Defaults
                  </Button>
                  <Button label="Close the picker" onClick={() => onOpenChange(false)}>
                    Done
                  </Button>
                </div>
              ) : null}
            </div>
          }
          onEscape={() => onOpenChange(false)}
          onPick={({ hit }) => {
            if (hit.kind === "trait") {
              if (hit.value !== valueOf(current, hit.trait)) pickTrait(hit.trait, hit.value);
              return;
            }
            if (
              hit.kind !== "model" ||
              refusal ||
              (hit.lane.id === current?.lane && hit.model.model === selected?.model)
            )
              return;
            onPick({ lane: hit.lane.id, model: hit.model.model });
            if (hit.model.traits?.length) setLevel(1);
            else onOpenChange(false);
          }}
        />
      </PopoverContent>
    </Popover>
  );
}

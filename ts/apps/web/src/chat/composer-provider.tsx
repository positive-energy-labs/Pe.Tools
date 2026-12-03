import { useAddressVisit } from "#/route/address-transport";
import {
  resolveLaneChoice,
  type LaneChoice,
  type Lanes,
  type ModelTrait,
  type SessionView,
} from "@pe/agent-contracts/pea-session";
import type { Reading } from "@pe/agent-contracts";
import { ListPopup } from "@pe/kit/lang/list-popup";
import { listOf, type Level } from "@pe/kit/lang/collection";
import { ShedWords } from "@pe/kit/lang/shed-words";
import { Button } from "@pe/kit/lang/button";
import { ProviderMark } from "#/components/lang/provider-mark";
import { previousOf } from "#/host/resource-state";
import { settingsDestination } from "#/machine/model";
import { useDestination } from "#/navigation/state";

import { LaneRepair } from "#/machine/provider-repair";
import { laneTitle, useLaneReading } from "#/host/agent-lanes";
import { choiceKey, laneHits, laneListParts, modelWord, type LaneHit } from "#/host/lane-list";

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

type TraitHit = {
  kind: "trait";
  key: string;
  label: string;
  trait: ModelTrait;
  value: string | boolean;
};
type Hit = LaneHit | TraitHit;

/** The picker rung each command opens. The models come first and are grouped by engine and payer,
 *  so "/engine codex" is the model rung searching the Codex sections. */
export const PICKER_RUNG = { engine: 0, model: 0, reasoning: 1, fast: 2 } as const;

/** The composer's picker: the one lane list (`#/host/lane-list`) in a popover, with the chosen
 *  model's traits as the rungs below it. In a draft a pick chooses engine, payer and model at once
 *  and becomes where new chats start; a started chat lists only its own section. */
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
  const { hits, hidden } = isNew
    ? laneHits(lanes)
    : laneHits(
        lanes.filter(({ id }) => id === current?.lane),
        { started: true },
      );
  const list = laneListParts({
    lanes,
    ...(isNew ? { startsHere } : {}),
    action: (entry) => <LaneRepair lane={entry} onNavigate={() => onOpenChange(false)} />,
  });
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
  const levels: Level<Hit>[] = [
    {
      label: "Model",
      crumb: selected ? wordOf(selected) : "Model",
      independent: true,
      note: "No models offered. Open Pea settings to manage engines.",
      // Only a model has traits below it; a section's sentence or extra row ends here.
      ends: (hit) => hit.kind !== "model",
      items: () => hits,
      onPick: (hit) => {
        if (
          hit.kind !== "model" ||
          refusal ||
          (hit.lane.id === current?.lane && hit.model.model === selected?.model)
        )
          return;
        onPick({ lane: hit.lane.id, model: hit.model.model });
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
                kind: "trait" as const,
                key: `trait:${trait.id}:${String(id)}`,
                label,
                trait,
                value: id,
              }))
            : [],
        onPick: (hit) => {
          if (hit.kind === "trait" && hit.value !== valueOf(current, hit.trait))
            pickTrait(hit.trait, hit.value);
        },
      }),
    ),
  ];
  const chosen =
    selected && lane && current
      ? [
          choiceKey(current),
          ...rungs.flatMap(({ trait }) =>
            trait ? [`trait:${trait.id}:${String(valueOf(current, trait))}`] : [],
          ),
        ]
      : [];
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
  return (
    <ListPopup<Hit>
      key={`${rung ?? 0}:${query ?? ""}`}
      anchor="trigger"
      face="inline"
      side="top"
      open={open}
      onOpenChange={onOpenChange}
      disabled={disabled}
      aria-label="Model, reasoning and fast"
      triggerLabel={
        words && selected
          ? `Choose a model, current ${selected.label}${reasoning ? `, ${reasoning}` : ""}`
          : unchosen
      }
      title={
        selected && lane
          ? [laneTitle(lane), selected.label, reasoning].filter(Boolean).join(", ")
          : unchosen
      }
      trigger={
        <>
          {lane && <ProviderMark harness={lane.engine} aria-hidden />}
          {selected ? (
            <ShedWords>
              {wordOf(selected)}
              {reasoning ? <span className="text-ink-2">{reasoning}</span> : null}
            </ShedWords>
          ) : (
            unchosen
          )}
        </>
      }
      levels={levels}
      startLevel={rung ?? 0}
      initialQuery={query}
      status={status}
      failure={failure}
      {...list}
      groupOf={(hit) => (hit.kind === "trait" ? undefined : list.groupOf(hit))}
      detailOf={(hit) => (hit.kind === "trait" ? "" : list.detailOf(hit))}
      row={(hit) =>
        hit.kind === "trait"
          ? { label: hit.label, refusal: traitRefusal }
          : hit.kind === "model"
            ? { ...list.row(hit), refusal }
            : list.row(hit)
      }
      searchPlaceholder="Find a model or choice"
      select="single"
      selected={chosen}
      empty="No models offered. Open Pea settings to manage engines."
      footer={(level) => (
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

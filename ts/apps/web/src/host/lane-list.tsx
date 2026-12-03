// The one list of models a person chooses from: a section per engine and payer, its models under
// it, and a section that cannot answer saying why with its fix. It does not know where it sits:
// the composer's picker puts these parts in a popover with traits below them, and `LaneList`
// draws them inline. Fixes and extra section content are the caller's, so this file never reaches
// into a surface.
import type { ReactNode } from "react";
import type { Reading } from "@pe/agent-contracts";
import type {
  Lane,
  LaneAct,
  LaneChoice,
  LaneId,
  Lanes,
  Model,
} from "@pe/agent-contracts/pea-session";
import { listOf } from "@pe/kit/lang/collection";
import { List } from "@pe/kit/lang/list-popup";
import { engineName, laneNeed, laneRefusal, laneTitle } from "./agent-lanes";
import { previousOf } from "./resource-state";

type ReadyLane = Lane & { state: Extract<Lane["state"], { is: "ready" }> };
export type LaneHit =
  | { kind: "model"; key: string; label: string; lane: ReadyLane; model: Model }
  /** The one row of a section that cannot answer: its sentence, and its fix beside it. `engine`
   *  marks the one row that stands for every payer of an engine that is not installed. */
  | { kind: "lane"; key: string; label: string; lane: Lane; engine?: true }
  /** The caller's own content under a section's title (a key field, Sign out). */
  | { kind: "below"; key: string; label: string; lane: Lane; content: ReactNode };

/** The fix drawn beside a section that cannot answer, by the act its cause derives
 *  (`laneNeedAct`); `undefined` while Pea checks or when the section is switched off. */
type LaneAction = (lane: Lane, act: LaneAct | undefined) => ReactNode;

/** Sections that cannot answer shown under the ready ones; the rest are counted, not drawn. */
const UNREADY_SHOWN = 3;

/** The model's name with the engine's own word dropped, since the section says the engine:
 *  "Claude Sonnet 5.5" under Claude reads "Sonnet 5.5". A label that is only that word stays. */
export function modelWord(label: string, engine: string) {
  const [word = ""] = label.split(/[\s-]/, 1);
  const first = word.toLowerCase();
  const rest = label.slice(first.length).replace(/^[\s-]+/, "");
  return rest && first === engine.toLowerCase() ? rest : label;
}

const modelKey = (lane: LaneId, model: string) => `model:${lane}:${model}`;
export const choiceKey = (choice: LaneChoice) => modelKey(choice.lane, choice.model);

/** The rows in order: ready sections first, then up to `unready` that cannot answer (all of them
 *  when none is ready). An engine that is not installed is one section, named by the engine, with
 *  one fix: installing it serves every payer. A section switched off in Settings is left out
 *  unless `off` (Settings, where it switches back on), except in a started chat, whose one section
 *  is drawn whatever its state. `below` adds the caller's row under a title. */
export function laneHits(
  lanes: readonly Lane[],
  {
    started = false,
    off = false,
    unready = UNREADY_SHOWN,
    below,
  }: {
    started?: boolean;
    off?: boolean;
    unready?: number;
    below?: (lane: Lane) => ReactNode;
  } = {},
): { hits: LaneHit[]; hidden: number } {
  const ready = lanes.flatMap((lane) =>
    lane.state.is === "ready" ? [{ ...lane, state: lane.state }] : [],
  );
  const missing = new Set(
    lanes.filter((lane) => laneNeed(lane)?.act === "install").map(({ engine }) => engine),
  );
  const waiting = lanes.filter(
    (lane) =>
      lane.state.is !== "ready" &&
      (started || off || lane.state.is !== "off") &&
      // One row for a missing engine: its first not-installed lane stands for the rest.
      (!missing.has(lane.engine) ||
        laneNeed(lane)?.why === "firm-key-unreadable" ||
        lane ===
          lanes.find((row) => row.engine === lane.engine && laneNeed(row)?.act === "install")),
  );
  const kept = ready.length && !started ? waiting.slice(0, unready) : waiting;
  const extra = (lane: Lane): LaneHit[] => {
    const content = below?.(lane);
    return content == null
      ? []
      : [{ kind: "below", key: `below:${lane.id}`, label: "", lane, content }];
  };
  return {
    hits: [
      ...ready.flatMap((lane) => [
        ...extra(lane),
        ...lane.state.models.map((model) => ({
          kind: "model" as const,
          key: modelKey(lane.id, model.model),
          label: modelWord(model.label, lane.engine),
          lane,
          model,
        })),
      ]),
      ...kept.flatMap((lane): LaneHit[] =>
        laneNeed(lane)?.act === "install"
          ? [
              {
                kind: "lane",
                key: `engine:${lane.engine}`,
                label: laneRefusal(lane) ?? "",
                lane,
                engine: true,
              },
            ]
          : [
              { kind: "lane", key: `lane:${lane.id}`, label: laneRefusal(lane) ?? "", lane },
              ...extra(lane),
            ],
      ),
    ],
    hidden: waiting.length - kept.length,
  };
}

/** The fold that keeps the new-chats model in view: a section folds after `fold` rows, or after
 *  that model's row when it sits lower. The marker is never inside "N more". */
export function laneFold(
  hits: readonly LaneHit[],
  fold: number | undefined,
  startsHere: LaneChoice | undefined,
) {
  if (fold === undefined || !startsHere) return fold;
  const marked = choiceKey(startsHere);
  const at = hits
    .filter(({ lane }) => lane.id === startsHere.lane)
    .findIndex(({ key }) => key === marked);
  return Math.max(fold, at + 1);
}

/** The list's own parts, for a kit `List` or `ListPopup`: sections, search over model and section
 *  names, each row, and the fold. `startsHere` carries the new-chats marker; `fold` shows that many
 *  rows of a section, then one "N more" row that opens the rest in place. */
export function laneListParts({
  lanes,
  startsHere,
  action,
  fold,
}: {
  lanes: readonly Lane[];
  startsHere?: LaneChoice | undefined;
  action?: LaneAction | undefined;
  fold?: number | undefined;
}) {
  const marked = startsHere && choiceKey(startsHere);
  return {
    // A section is keyed by its setup, never its title: two setups may read alike.
    groupOf: (hit: LaneHit) =>
      hit.kind === "lane" && hit.engine ? `engine:${hit.lane.engine}` : hit.lane.id,
    groupLabelOf: (group: string) => {
      const lane = lanes.find(({ id }) => id === group);
      if (lane) return laneTitle(lane);
      const engine = group.slice("engine:".length);
      return engine === "codex" || engine === "claude" ? engineName({ engine }) : group;
    },
    detailOf: (hit: LaneHit) => laneTitle(hit.lane),
    groupCounts: false as const,
    ...(fold === undefined ? {} : { groupCap: fold }),
    keyOf: (hit: { key: string }) => hit.key,
    labelOf: (hit: { label: string }) => hit.label,
    filter: "substring" as const,
    row: (hit: LaneHit) =>
      hit.kind === "model"
        ? {
            label: hit.label,
            ...(hit.key === marked ? { meta: "new chats", title: "New chats start here" } : {}),
          }
        : // A section's sentence and the caller's own row are notes, not choices: a refused row
          // is aria-disabled, which would disable the fix and the controls inside it too.
          hit.kind === "below"
          ? { label: hit.content, note: true }
          : {
              label: <span className="text-ink-2">{hit.label}</span>,
              note: true,
              persistentActions: true,
              actions: action?.(hit.lane, laneNeed(hit.lane)?.act),
            },
  };
}

const FAILURE = "Engine choices could not be read";

/** The models of one lanes reading, drawn inline: the rows the composer's picker shows, with
 *  `onChoose` for a press on a model. `current` is the choice this place holds (selected);
 *  `startsHere` carries the new-chats marker; either may be absent. */
export function LaneList({
  reading,
  onChoose,
  current,
  startsHere,
  action,
  below,
  fold,
  unready,
  off,
  "aria-label": label,
}: {
  reading: Reading<Lanes | undefined>;
  onChoose: (choice: LaneChoice) => void;
  current?: LaneChoice;
  startsHere?: LaneChoice;
  action?: LaneAction;
  below?: (lane: Lane) => ReactNode;
  fold?: number;
  unready?: number;
  /** Draw switched-off sections too (Settings, where the caller's action switches them on). */
  off?: boolean;
  "aria-label": string;
}) {
  const { items: lanes, status } = listOf(
    reading.state === "ready" && !previousOf(reading)
      ? { state: "failed", message: FAILURE }
      : reading,
    (value) => value?.lanes ?? [],
  );
  const { hits } = laneHits(lanes, {
    ...(unready === undefined ? {} : { unready }),
    ...(off ? { off } : {}),
    below,
  });
  return (
    <List<LaneHit>
      aria-label={label}
      items={hits}
      {...laneListParts({ lanes, startsHere, action, fold: laneFold(hits, fold, startsHere) })}
      status={status}
      failure={FAILURE}
      select="single"
      selected={current ? [choiceKey(current)] : []}
      empty="No models offered."
      onPick={(hit) =>
        hit.kind === "model" && onChoose({ lane: hit.lane.id, model: hit.model.model })
      }
    />
  );
}

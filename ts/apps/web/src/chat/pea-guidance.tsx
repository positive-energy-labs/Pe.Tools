// When this chat cannot answer, Pea says why where the answer would have been, and the message
// carries its fix. Derived from the lanes reading, the chat's own lane and its last turn; never
// stored and never sent. Every sentence for a cause comes from the table in `#/host/agent-lanes`.
import {
  laneNeedAct,
  retiredChatSentence,
  type Lane,
  type LaneChoice,
  type RunRef,
  type SessionLane,
  type SessionView,
} from "@pe/agent-contracts/pea-session";
import { Button } from "@pe/kit/lang/button";
import { OutcomeLine } from "@pe/kit/lang/outcome";
import { Row } from "@pe/kit/lang/row";
import { PeaSays } from "#/components/lang/conversation";
import { firmMustFix, laneRefusal } from "#/host/agent-lanes";
import { settingsDestination } from "#/machine/model";
import { LaneRepair } from "#/machine/provider-repair";
import { useDestination } from "#/navigation/state";
import type { ChatMessage } from "#/workbench/transcript";

type Ready = Lane & { state: { is: "ready" } };
export type Guidance =
  | { kind: "checking"; lane?: Lane }
  /** The chat's (or the draft's) lane cannot answer; `failed` is the refused turn it explains. */
  | { kind: "blocked"; lane: Lane; failed?: RunRef; alt?: Ready }
  /** The chat's lane is gone for good: only a new chat continues. */
  | { kind: "ended"; lane: SessionLane }
  /** Nothing can answer on this computer: the most likely first step, then the rest. */
  | { kind: "setup"; lead?: Lane; others: readonly Lane[] };

const isReady = (lane: Lane): lane is Ready => lane.state.is === "ready";
const ACT_RANK = { "sign-in": 0, install: 1, "add-key": 2, "fix-gateway": 3, "check-again": 4 };
// ponytail: a fixed order (the person's own quick fixes, then switched off, then the firm's);
// a per-person history of what worked would rank better once Pea keeps one.
const rank = (lane: Lane) =>
  firmMustFix(lane)
    ? 7
    : lane.state.is === "off"
      ? 6
      : lane.state.is === "needs"
        ? ACT_RANK[laneNeedAct(lane.state.why, lane.pays)] - (lane.via.kind === "gateway" ? 0.5 : 0)
        : 8;

export function guidanceOf({
  lanes,
  session,
  choice,
}: {
  /** Absent while the reading is not ready: Pea says nothing it has not read. */
  lanes: readonly Lane[] | undefined;
  session?: SessionView;
  /** The draft's pick, else the reading's default. Ignored for a started chat. */
  choice?: LaneChoice;
}): Guidance | undefined {
  if (!lanes) return undefined;
  const ready = lanes.filter(isReady);
  const altFor = (lane: Lane) =>
    ready.find(({ engine }) => engine === lane.engine) ?? ready.find(({ id }) => id !== lane.id);
  if (session) {
    const started = session.model.lane;
    const lane = started.kind === "live" ? lanes.find(({ id }) => id === started.id) : undefined;
    if (!lane) return { kind: "ended", lane: started };
    if (lane.state.is === "ready") return undefined;
    if (lane.state.is === "checking") return { kind: "checking", lane };
    const last = session.runs.at(-1);
    const failed = lane.state.is === "needs" && last?.phase === "failed" ? last.ref : undefined;
    return { kind: "blocked", lane, alt: altFor(lane), ...(failed && { failed }) };
  }
  const lane = lanes.find(({ id }) => id === choice?.lane);
  if (lane && isReady(lane)) return undefined;
  if (!ready.length) {
    if (lanes.some(({ state }) => state.is === "checking"))
      return { kind: "checking", ...(lane && { lane }) };
    const order = [...lanes].sort((a, b) => rank(a) - rank(b));
    const lead = lane && rank(lane) < 6 ? lane : order[0];
    return { kind: "setup", lead, others: order.filter((other) => other !== lead) };
  }
  // A draft with no pick while something is ready: the picker asks for one.
  if (!lane) return undefined;
  if (lane.state.is === "checking") return { kind: "checking", lane };
  return { kind: "blocked", lane, alt: altFor(lane) };
}

/** Pea's message explains a refused turn; the turn's own notice would say it a second time. */
export const explainedTurn = (guidance: Guidance | undefined) =>
  guidance?.kind === "blocked" ? guidance.failed?.turn : undefined;
export const withoutExplained = (messages: ChatMessage[], turn: string | undefined) =>
  turn ? messages.filter(({ role, turnId }) => !(role === "system" && turnId === turn)) : messages;

/** The ready model to continue on: the same model when the new way offers it. */
const choiceOn = (lane: Ready, model?: string): LaneChoice => ({
  lane: lane.id,
  model: (lane.state.models.find((row) => row.model === model) ?? lane.state.models[0]).model,
});

/** What the composer says beside a held send: Pea's message above holds the reason. */
export const heldSend = (guidance: Guidance | undefined) =>
  guidance === undefined
    ? undefined
    : guidance.kind === "checking"
      ? "Waiting for the check"
      : "Pea said why above";

export function PeaGuidance({
  guidance,
  started,
  onNewChat,
  onUse,
}: {
  guidance: Guidance;
  /** The chat's model, carried to a new chat when the way there offers it. */
  started?: string;
  /** Open a new chat carrying the unsent draft, on that way when one is given. */
  onNewChat: (choice?: LaneChoice) => void;
  /** Point this draft at another way. */
  onUse: (choice: LaneChoice) => void;
}) {
  const go = useDestination();
  switch (guidance.kind) {
    case "checking":
      return (
        <PeaSays>
          <OutcomeLine
            kind="busy"
            label={
              guidance.lane ? laneRefusal(guidance.lane)! : "Checking which engines can answer."
            }
          />
        </PeaSays>
      );
    case "ended":
      return (
        <PeaSays
          acts={
            <Button label="New chat" onClick={() => onNewChat()}>
              New chat
            </Button>
          }
        >
          <p className="m-0">{retiredChatSentence(guidance.lane)}</p>
        </PeaSays>
      );
    case "blocked": {
      const { lane, alt, failed } = guidance;
      const firm = firmMustFix(lane);
      const move = alt ? (
        <Button
          key="alt"
          label={started ? `New chat on ${alt.label}` : `Use ${alt.label}`}
          onClick={() => (started ? onNewChat(choiceOn(alt, started)) : onUse(choiceOn(alt)))}
        >
          {started ? `New chat on ${alt.label}` : `Use ${alt.label}`}
        </Button>
      ) : null;
      const fix = <LaneRepair key="fix" lane={lane} />;
      return (
        <PeaSays acts={firm ? [move, fix] : [fix, move]}>
          <p className="m-0">
            {failed ? "I couldn't answer through " : "I can't answer through "}
            {lane.label}.
          </p>
          <OutcomeLine kind={firm ? "error" : "refused"} label={laneRefusal(lane)!} />
        </PeaSays>
      );
    }
    case "setup": {
      const { lead, others } = guidance;
      return (
        <PeaSays label="Pea setup">
          <p className="m-0">
            Hi, I'm Pea. Before I can answer, this computer needs Claude or Codex set up.
          </p>
          {lead ? (
            <>
              <OutcomeLine kind="refused" label={`${lead.label}: ${laneRefusal(lead)}`} />
              <div className="flex">
                <LaneRepair lane={lead} />
              </div>
            </>
          ) : (
            <div className="flex">
              <Button label="Open Settings" onClick={() => go(settingsDestination("pea"))}>
                Settings
              </Button>
            </div>
          )}
          {others.length ? (
            <div className="hairline-rows" role="group" aria-label="Other ways to answer">
              {others.map((lane) => (
                <Row
                  key={lane.id}
                  label={lane.label}
                  lines={2}
                  sub={laneRefusal(lane)}
                  actions={<LaneRepair lane={lane} />}
                  persistentActions
                />
              ))}
            </div>
          ) : null}
        </PeaSays>
      );
    }
  }
}

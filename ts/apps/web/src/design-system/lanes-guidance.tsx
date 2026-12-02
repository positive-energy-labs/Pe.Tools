/**
 * When a chat cannot answer: the production transcript, Pea's message and composer, fed with
 * sample lanes readings. SAMPLE DATA, ANNOUNCED: no host, no engine; every lane and chat below is a
 * stand-in. The regression surface for `chat/pea-guidance.tsx`.
 */
import { projectGatewayOrigin } from "@pe/agent-contracts/gateway";
import { useContext, useMemo, useState } from "react";
import { RegistryContext } from "@effect/atom-react";
import {
  ItemRef,
  LaneId,
  SessionRef,
  type Lane,
  type Lanes,
  type SessionLane,
  type SessionView,
} from "@pe/agent-contracts/pea-session";
import { ComposerDrawing } from "#/chat/composer";
import {
  explainedTurn,
  guidanceOf,
  heldSend,
  PeaGuidance,
  withoutExplained,
} from "#/chat/pea-guidance";
import { createComposer } from "#/workbench/composer-controller";
import { Lens } from "#/workbench/lens/view";
import { CurrentThreadViewOwner } from "#/workbench/thread-view";
import { sessionMessages } from "#/workbench/transcript";
import { useComposer } from "#/workbench/use-composer";
import { CHAT_SEEDS } from "./chat-examples";
import "#/workbench/lens.css";
import "#/chat/chat-shell.css";

const fixture = { model: "sample", label: "Sample model" };
const way = (
  id: string,
  engine: Lane["engine"],
  pays: Lane["pays"],
  state: Lane["state"],
  gateway?: string,
): Lane => ({
  id: LaneId.make(id),
  engine,
  pays,
  via: gateway
    ? { kind: "gateway", name: projectGatewayOrigin(`https://${gateway}`) }
    : { kind: "direct" },
  state,
});
const works = { is: "ready", models: [fixture] } as const;
const live = ({ state: _state, ...lane }: Lane): SessionLane => ({ kind: "live", ...lane });

const ref = SessionRef.make("sample-chat");
const run = (turn: string) => ({ thread: ref, turn });
const said = (id: string, turn: string, text: string) => [
  {
    kind: "user" as const,
    ref: ItemRef.make(`${id}-ask`),
    run: run(turn),
    text,
    attachments: [],
    context: {},
  },
];
const DUCTS = [
  ...said("one", "t1", "Size the supply mains on Level 3 for 0.08 in/100 ft."),
  {
    kind: "assistant" as const,
    ref: ItemRef.make("one-answer"),
    run: run("t1"),
    text: "Sized 14 runs. Three exceed 1800 fpm; I flagged them in the duct table.",
    streaming: false,
  },
  ...said("two", "t2", "Resize those three and keep the 14 in depth limit."),
];
const chat = (started: SessionLane, extra: Partial<SessionView> = {}): SessionView => ({
  ref,
  title: "Duct sizing on Level 3",
  environment: "fixture-env",
  lineage: { root: ref },
  model: { model: fixture.model, lane: started },
  runs: [
    { ref: run("t1"), ordinal: 1, phase: "completed" },
    { ref: run("t2"), ordinal: 2, phase: "completed" },
  ],
  delivery: { busy: false },
  items: DUCTS,
  children: [],
  background: [],
  queued: [],
  ...extra,
});

const aperture = way(
  "claude-aperture",
  "claude",
  "gateway-key",
  { is: "needs", why: "gateway-no-model" },
  "aperture",
);
const firm = way("claude-firm", "claude", "firm-key", works);
const signedOut = way("codex-sub", "codex", "subscription", { is: "needs", why: "not-signed-in" });
const broke = way("claude-firm", "claude", "firm-key", { is: "needs", why: "out-of-credit" });
const signedIn = way("codex-sub", "codex", "subscription", {
  is: "ready",
  models: [{ model: "gpt-5.5", label: "GPT-5.5" }],
});
const retired = way("codex-aperture", "codex", "gateway-key", works, "aperture");

/** One sample per case the owner named; `draft` cases have no chat yet. */
export const GUIDANCE_CASES = {
  coworker: {
    title: "A coworker: the gateway has no Claude key; Claude on the firm key works",
    lanes: { lanes: [aperture, firm] },
    session: chat(live(aperture)),
  },
  owner: {
    title: "The owner: signed out of the subscription",
    lanes: { lanes: [signedOut, way("codex-aperture", "codex", "gateway-key", works, "aperture")] },
    session: chat(live(signedOut)),
  },
  first: {
    title: "First run: nothing is ready",
    lanes: {
      lanes: [
        way("codex-sub", "codex", "subscription", { is: "needs", why: "not-installed" }),
        way("claude-sub", "claude", "subscription", { is: "needs", why: "not-installed" }),
        way("codex-key", "codex", "personal-key", { is: "needs", why: "key-missing" }),
        way("claude-key", "claude", "personal-key", { is: "needs", why: "key-missing" }),
      ],
    },
    session: undefined,
  },
  credit: {
    title: "A turn refused for credit",
    lanes: { lanes: [broke, way("codex-sub", "codex", "subscription", works)] },
    session: chat(live(broke), {
      runs: [
        { ref: run("t1"), ordinal: 1, phase: "completed" },
        { ref: run("t2"), ordinal: 2, phase: "failed" },
      ],
      items: [
        ...DUCTS,
        {
          kind: "notice",
          ref: ItemRef.make("credit"),
          run: run("t2"),
          text: "The engine reported a problem.",
        },
      ],
    }),
  },
  withdrawn: {
    title: "A chat whose model the setup no longer offers",
    lanes: { lanes: [signedIn] },
    session: chat(live(signedIn), { model: { model: "gpt-5.2", lane: live(signedIn) } }),
  },
  retired: {
    title: "A chat whose way is no longer set up",
    lanes: { lanes: [way("codex-sub", "codex", "subscription", works)] },
    session: chat({ kind: "retired", ...(({ state: _s, ...lane }) => lane)(retired) }),
  },
} satisfies Record<string, { title: string; lanes: Lanes; session: SessionView | undefined }>;
export type GuidanceCase = keyof typeof GUIDANCE_CASES;

/** The chat column as the Pea pane draws it, over one sample. Presses act on nothing real. */
export function GuidanceSpecimen({ name }: { name: GuidanceCase }) {
  const { lanes, session } = GUIDANCE_CASES[name];
  const registry = useContext(RegistryContext);
  const refused = async () => ({
    ok: false as const,
    refusal: "refused" as const,
    detail: "Sample: nothing reaches a host",
  });
  const [controller] = useState(() =>
    createComposer({
      readSession: (key) => ("session" in key ? session : undefined),
      agent: {
        send: refused,
        cancel: refused,
        setModel: refused,
      },
      assets: { stage: refused },
      onCreated() {},
    }),
  );
  const composer = useComposer(
    controller,
    session ? { session: ref } : { local: `sample-${name}` },
  );
  const guidance = guidanceOf({
    lanes: lanes.lanes,
    session,
    choice: composer.view.editor.model,
  });
  const [pickerAsked, askPicker] = useState(0);
  const failed = explainedTurn(guidance);
  const messages = useMemo(
    () => withoutExplained(sessionMessages(session), failed),
    [session, failed],
  );
  return (
    <div data-chat="surface" className="flex h-[720px] min-h-0 min-w-0 flex-col font-sans text-ink">
      <div data-chat-column="" className="chat-column min-h-0 min-w-0 flex-1">
        <div data-chat-transcript="" className="min-h-0 min-w-0">
          <CurrentThreadViewOwner threadKey={session?.ref ?? "new"} registry={registry}>
            <Lens
              session={session}
              messages={messages}
              said={
                guidance ? (
                  <PeaGuidance
                    guidance={guidance}
                    started={session?.model.model}
                    onNewChat={() => {}}
                    onUse={() => {}}
                    onChooseModel={() => askPicker((asked) => asked + 1)}
                  />
                ) : undefined
              }
            />
          </CurrentThreadViewOwner>
        </div>
        <div data-chat-composer="">
          <ComposerDrawing
            composer={composer}
            handle={{ value: { state: "ready", value: CHAT_SEEDS.attach.readings } }}
            session={session}
            messages={messages}
            remote
            draft={!session}
            held={heldSend(guidance)}
            pickerAsked={pickerAsked}
            openSession={() => {}}
          />
        </div>
      </div>
    </div>
  );
}

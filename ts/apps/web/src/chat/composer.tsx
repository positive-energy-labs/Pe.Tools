import { browserAddress, historyOf, captureVisit, type Visit } from "#/route/address-transport";
// Pea's composer uses an attachment button,
// then provider (rightmost, so its changing width moves nothing else) and whose right
// is one icon-only run button. Context and subagents are gauges on the box's edges; under it, one
// mono status line (each word prefills its command) and the capture strip. "/" opens one menu of
// the composer's commands and the engine's; each composer command opens its control at its mark.
import { useDeskDoor } from "#/shell/desk";
import { useShellNavigation } from "#/shell/kernel-root";
import { useRouter } from "@tanstack/react-router";
import { useEffect, useMemo, useState, type Dispatch, type SetStateAction } from "react";
import { ArrowUp, ArrowUpFromLine, ListEnd, Paperclip, Square, X } from "lucide-react";
import { documentKeySchema } from "@pe/agent-contracts";
import {
  type SendDelivery,
  type SessionRef,
  type SessionView,
} from "@pe/agent-contracts/pea-session";
import { Button } from "@pe/kit/lang/button";
import { emptyListState, useList } from "@pe/kit/lang/collection";
import { PlainList } from "@pe/kit/lang/list-view";
import { Scroll } from "@pe/kit/lang/scroll";
import { chordLabel, invokeAction, type ActionDefinition } from "@pe/kit/keys";
import { ShedWords } from "@pe/kit/lang/shed-words";
import { TooltipHint } from "@pe/kit/lang/tooltip";
import { FileChip, MentionChip } from "@pe/kit/lang/chip";
import { Composer, ComposerFrame } from "#/components/lang/conversation";
import { mentionWord } from "#/workbench/mention-kind";
import type { ChatMessage } from "#/workbench/transcript";
import type { ChatDraft } from "#/workbench/prompt";
import type { useComposer } from "#/workbench/use-composer";
import { organizeSession } from "#/workbench/session-ports";
import { assetCount, CaptureStrip, referModel, threadAssets } from "./capture-strip";
import { useComposerCommands, type ComposerCommand } from "./composer-commands";
import { ContextGauge, contextReading, SubagentGauge, subagentWord } from "./composer-gauges";
import {
  PICKER_RUNG,
  ProviderControl,
  traitRungs,
  traitWord,
  useComposerModels,
} from "./composer-provider";
import { laneTitle } from "#/host/agent-lanes";
import { DocumentProposalHead } from "./proposal-head";
import { useComposerMentions } from "./composer-mentions";
import { type ChatReadingHandle } from "./owner-ports";
import { useMachine } from "#/machine/use-machine";
import { previousOf } from "#/host/resource-state";
import { useFileIntake } from "./use-attachments";
import { dropMention, withText } from "./use-mentions";

const RUN = {
  send: { label: "Send", icon: ArrowUp },
  stop: { label: "Stop", icon: Square },
  interrupt: { label: "Interrupt and send", icon: ArrowUpFromLine },
} as const;
const queueKey = "Mod+Enter";

/** Which of the composer's controls is open: one at a time, each at its own mark. */
type Opened =
  | { kind: "picker"; rung?: number; query?: string }
  | { kind: "context" | "subagents" | "captures" };

export function ComposerDrawing({
  composer: { view, dispatch },
  handle,
  session,
  messages,
  remote,
  draft: isNew,
  held,
  pickerAsked,
  onPickerOpened,
  prompt,
  openSession,
  openCreated,
}: {
  composer: ReturnType<typeof useComposer>;
  handle: ChatReadingHandle;
  session?: SessionView;
  messages?: ChatMessage[];
  remote: boolean;
  draft: boolean;
  /** Why a send is held while Pea's message above says what to do (`heldSend`). */
  held?: string;
  /** Each new value opens the model picker: Pea's message asked for it. */
  pickerAsked?: number;
  onPickerOpened?: () => void;
  prompt?: string;
  openSession: (ref: SessionRef) => void;
  openCreated?: (visit: Visit, ref: SessionRef) => void;
}) {
  const { editor } = view;
  const navigation = useShellNavigation();
  const router = useRouter({ warn: false });
  const desk = useDeskDoor();
  const viewerKey = documentKeySchema.safeParse(
    new URLSearchParams(browserAddress().search).get("target"),
  ).data;
  const machine = previousOf(useMachine().reading);
  const viewerTitles = new Set(
    viewerKey
      ? machine?.revit.sessions
          ?.flatMap(({ attachment }) => attachment?.documents ?? [])
          .filter(({ key }) => key === viewerKey)
          .map(({ title }) => title)
      : [],
  );
  const viewerTitle = viewerTitles.size === 1 ? [...viewerTitles][0]?.slice(0, 300) : undefined;
  const assets = useMemo(() => (messages ? threadAssets(messages) : []), [messages]);
  const [area, setArea] = useState<HTMLTextAreaElement | null>(null);
  const [opened, setOpened] = useState<Opened>();
  const openOf = (kind: Opened["kind"]) => opened?.kind === kind;
  useEffect(() => {
    if (pickerAsked) {
      setOpened({ kind: "picker" });
      onPickerOpened?.();
    }
  }, [pickerAsked, onPickerOpened]);
  const toggle = (kind: Opened["kind"]) => (next: boolean) =>
    setOpened(next ? { kind } : opened?.kind === kind ? undefined : opened);
  // A status word prefills its command over the draft, so the draft is never lost to it.
  const [command, setCommand] = useState<string>();
  // Why the last typed command did not run; it clears on the next keystroke.
  const [said, setSaid] = useState<string>();
  const files = useFileIntake(editor.attachments.length, (files) =>
    remote ? dispatch({ kind: "stage", files }) : undefined,
  );
  const draft: ChatDraft = {
    text: editor.text,
    mentions: [...(editor.context.mentions ?? [])],
  };
  const patchDraft = (next: ChatDraft, skill: string | undefined) => {
    const { skill: _previous, ...context } = editor.context;
    dispatch({
      kind: "patch",
      revision: editor.revision,
      value: {
        text: next.text,
        context: { ...context, mentions: next.mentions, ...(skill ? { skill } : {}) },
      },
    });
  };
  const models = useComposerModels(session, isNew, editor.model, editor.chooseSetup);
  // A started chat's held send (its model withdrawn, its setup broken) is Pea's to explain above.
  const laneRefusal =
    held ?? (isNew && !models.defaultModel ? "Choose a setup before starting a chat." : undefined);
  const children = session?.children ?? [];
  const attachRefusal = !remote
    ? "Fixture: nothing here reaches a host"
    : view.staging
      ? "Staging attachments"
      : undefined;

  const clearInput = () => {
    if (command !== undefined) setCommand(undefined);
    else patchDraft(withText(draft, ""), undefined);
  };
  const stop = () => {
    if (view.stopRun) {
      setSaid(undefined);
      dispatch({ kind: "stop", target: view.stopRun });
    }
  };
  const run = (name: ComposerCommand, query?: string) => {
    clearInput();
    if (name === "attach") return files.browse();
    if (name === "open") return desk?.reveal();
    if (name === "stop") return stop();
    // The menu's own close runs in this press; the control opens after it, or it would close too.
    queueMicrotask(() =>
      setOpened(
        name in PICKER_RUNG
          ? { kind: "picker", rung: PICKER_RUNG[name as keyof typeof PICKER_RUNG], query }
          : { kind: name as "context" | "subagents" | "captures" },
      ),
    );
  };
  // A command is offered as the control it opens is: absent or inert, the row says why.
  const pickerRefusal = !remote
    ? "Fixture: nothing here reaches a host"
    : !view.canChooseModel
      ? "Waiting for the host"
      : undefined;
  const [reasoningTrait, fastTrait] = traitRungs(models.selected?.traits).map(({ trait }) => trait);
  const traitRefusal = (trait: unknown, word: string) =>
    pickerRefusal ??
    (!models.selected
      ? "Choose a model first"
      : trait
        ? undefined
        : `${models.selected.label} has no ${word} choice`);
  const slash = useComposerCommands({
    lane: remote ? models.current?.lane : undefined,
    text: command ?? draft.text,
    prefilled: command !== undefined,
    area,
    refusals: {
      attach: attachRefusal,
      open: desk ? undefined : "Revit desk unavailable",
      subagents: children.length ? undefined : "No subagents in this thread",
      captures: assets.length ? undefined : "No captures or files in this thread",
      stop: view.stopRun ? undefined : "Nothing is running",
      engine: pickerRefusal,
      model: pickerRefusal,
      reasoning: traitRefusal(reasoningTrait, "reasoning"),
      fast: traitRefusal(fastTrait, "fast"),
    },
    // Only reached over the draft itself: a prefill offers no engine rows.
    setText: (text, skill) => patchDraft(withText(draft, text), skill),
    run,
    refuse: setSaid,
  });
  const setDraft: Dispatch<SetStateAction<ChatDraft>> = (update) => {
    const next = typeof update === "function" ? update(draft) : update;
    const previous = editor.context.skill;
    const kept =
      previous && /^\/(\S+)/.exec(next.text.trimStart())?.[1] === previous ? previous : undefined;
    patchDraft(next, slash.skillFor(next.text) ?? kept);
  };
  const mentions = useComposerMentions(
    handle,
    draft,
    setDraft,
    area,
    slash.open || command !== undefined,
  );
  useEffect(() => {
    if (prompt && !editor.text)
      dispatch({ kind: "patch", revision: editor.revision, value: { text: prompt } });
    // Apply each incoming prompt once. Clearing an accepted draft must leave it cleared.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prompt]);

  const submit = (delivery: SendDelivery) => {
    if (command !== undefined)
      return setSaid("A status word's command is never sent; Escape returns your draft");
    if (!remote || view.disabled || laneRefusal) return;
    setSaid(undefined);
    const { pathname, search } = browserAddress();
    const documentKey = documentKeySchema.safeParse(new URLSearchParams(search).get("target")).data;
    const workLink = navigation?.workLink();
    const created = isNew && openCreated ? captureVisit(historyOf(router)) : undefined;
    dispatch({
      kind: "submit",
      delivery,
      ...(created && openCreated
        ? { onCreated: (session: SessionRef) => openCreated(created, session) }
        : {}),
      model: models.defaultModel,
      context: {
        viewer: {
          path: pathname,
          ...(documentKey && { documentKey }),
          ...(viewerTitle && documentKey === viewerKey && { title: viewerTitle }),
        },
        ...(workLink && { workLinks: [workLink] }),
      },
    });
  };
  const submitNow = () => {
    if (view.busy && (!view.stopRun || view.primary !== "interrupt")) {
      if (!view.disabled)
        setSaid("Pea can’t interrupt this turn right now. Queue your message or wait.");
      return;
    }
    submit(view.stopRun ? { kind: "interrupt", ...view.stopRun } : { kind: "send" });
  };
  const queue: ActionDefinition = {
    id: "chat.queue-message",
    label: "Queue message",
    bindings: [queueKey],
    refusal: view.refusal ?? laneRefusal,
    invoke: () => submit({ kind: "queue" }),
  };
  const prefill = (name: ComposerCommand) => {
    const text = `/${name}`;
    slash.reset();
    setCommand(text);
    requestAnimationFrame(() => {
      area?.focus();
      area?.setSelectionRange(text.length, text.length);
    });
  };

  const lane = models.lane;
  const words: { name: ComposerCommand; word: string; what: string }[] = [
    { name: "context", word: contextReading(session?.usage).word, what: "Context window" },
    { name: "subagents", word: subagentWord(children), what: "Subagents" },
    { name: "captures", word: assetCount(assets), what: "Captures and files" },
    ...(lane
      ? [
          {
            name: "engine" as const,
            word: laneTitle(lane),
            what: "Engine for your next message",
          },
        ]
      : []),
    ...(fastTrait
      ? [
          {
            name: "fast" as const,
            word: traitWord(models.current, fastTrait) ?? "fast",
            what: "Fast",
          },
        ]
      : []),
  ];
  const primary = command !== undefined && view.stopRun ? "stop" : view.primary;
  const Run = RUN[primary];
  return (
    <ComposerFrame>
      {/* The top margin holds the context gauge's rule inside the composer's row. */}
      <div className="relative mt-1">
        <ContextGauge
          usage={session?.usage}
          open={openOf("context")}
          onOpenChange={toggle("context")}
        />
        <SubagentGauge
          children={children}
          open={openOf("subagents")}
          onOpenChange={toggle("subagents")}
          onOpen={openSession}
        />
        <Composer
          dragging={files.dragging}
          drop={files.dropProps}
          menus={
            <>
              {slash.menu}
              {mentions.menu}
            </>
          }
          work={
            <>
              <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
                {view.queued.length} queued messages{view.resumeQueue ? ", delivery paused" : ""}
              </span>
              {view.unconfirmed ? (
                <div className="flex items-center gap-2">
                  <span role="status">
                    Previous{" "}
                    {view.unconfirmed.kind === "interrupt"
                      ? "interrupt and send"
                      : view.unconfirmed.kind}{" "}
                    unconfirmed.
                  </span>
                  <Button
                    kind="quiet"
                    label="Retry previous send"
                    onClick={() => view.unconfirmed && submit(view.unconfirmed)}
                  >
                    Retry
                  </Button>
                </div>
              ) : null}
              {view.queued.length > 0 ? (
                <QueuedMessages
                  queued={view.queued}
                  pending={view.pending}
                  cancel={(run) => {
                    dispatch({ kind: "cancelQueued", run });
                    area?.focus();
                  }}
                />
              ) : null}
              {session && remote && view.resumeQueue ? (
                <Button
                  kind="quiet"
                  label="Resume queue"
                  onPress={async () => {
                    const result = await organizeSession({
                      session: session.ref,
                      act: { kind: "resumeQueue" },
                    });
                    if (!result.ok) {
                      setSaid(result.detail);
                      return;
                    }
                    setSaid(undefined);
                    area?.focus();
                  }}
                >
                  Resume queue
                </Button>
              ) : null}
              <DocumentProposalHead
                documentKey={viewerKey ?? null}
                subject={viewerTitle ?? "document"}
              />
              {/* Mentions and staged files stay with this draft. */}
              {draft.mentions.length || editor.attachments.length ? (
                <div className="flex min-w-0 flex-wrap items-end gap-1.5">
                  {draft.mentions.map((mention) => (
                    <MentionChip
                      key={mention.key}
                      label={mention.title}
                      kind={mentionWord(mention.kind)}
                      pointer={mention.key}
                      facts={mention.facts}
                      takenAt={mention.takenAt}
                      onRemove={() => setDraft((previous) => dropMention(previous, mention.key))}
                    />
                  ))}
                  {editor.attachments.map((asset, index) => (
                    <FileChip
                      key={`${asset.ref}:${index}`}
                      name={asset.name}
                      meta={view.missingAttachments.includes(asset.ref) ? "Add again" : undefined}
                      title={
                        view.missingAttachments.includes(asset.ref)
                          ? "File unavailable"
                          : "Staged attachment"
                      }
                      onRemove={() =>
                        dispatch({
                          kind: "patch",
                          revision: editor.revision,
                          value: {
                            attachments: editor.attachments.filter((_, at) => at !== index),
                          },
                        })
                      }
                    />
                  ))}
                </div>
              ) : null}
            </>
          }
          refusal={said ?? files.refusal ?? view.error}
          attach={
            <>
              <Button
                icon={Paperclip}
                label="Attach files"
                refusal={attachRefusal}
                onClick={files.browse}
              />
              <input {...files.fileInputProps} />
            </>
          }
          tools={
            <>
              {remote ? (
                <ProviderControl
                  catalog={models}
                  isNew={isNew}
                  disabled={!view.canChooseModel}
                  open={openOf("picker")}
                  onOpenChange={toggle("picker")}
                  rung={opened?.kind === "picker" ? opened.rung : undefined}
                  query={opened?.kind === "picker" ? opened.query : undefined}
                  onPick={(choice) => dispatch({ kind: "chooseModel", choice })}
                />
              ) : null}
            </>
          }
          actions={
            remote && view.busy ? (
              <>
                {primary === "interrupt" ? (
                  <Button
                    kind="quiet"
                    label="Stop"
                    icon={Square}
                    refusal={view.stopRun ? undefined : view.refusal}
                    onClick={stop}
                  />
                ) : null}
                <Button
                  kind="quiet"
                  label={queue.label}
                  aria-keyshortcuts="Control+Enter Meta+Enter"
                  icon={ListEnd}
                  reason={`${queue.label} (${chordLabel(queueKey)})`}
                  refusal={queue.refusal}
                  onClick={() => invokeAction(queue)}
                />
              </>
            ) : null
          }
          send={
            <Button
              kind="commit"
              label={Run.label}
              icon={Run.icon}
              refusal={
                remote
                  ? primary === "stop"
                    ? view.stopRun
                      ? undefined
                      : (view.refusal ?? "Pea is starting this turn")
                    : (laneRefusal ?? view.refusal)
                  : "Fixture: nothing here reaches a host"
              }
              onClick={primary === "stop" ? stop : submitNow}
            />
          }
          onSend={submitNow}
          onKey={(event) => {
            if (command !== undefined && event.key === "Escape") {
              event.preventDefault();
              setCommand(undefined);
              setSaid(undefined);
              return true;
            }
            if (slash.onKeyDown(event)) return true;
            if (mentions.onKeyDown(event)) return true;
            if (event.key !== "Enter" || event.shiftKey || !(event.metaKey || event.ctrlKey))
              return false;
            event.preventDefault();
            if (remote && view.busy) invokeAction(queue);
            else submitNow();
            return true;
          }}
          name="input"
          aria-label="Message"
          areaRef={setArea}
          placeholder="Ask Pea; / for commands, @ to point at a thing"
          value={command ?? editor.text}
          onChange={(event) => {
            const value = event.currentTarget.value;
            setSaid(undefined);
            if (command !== undefined) setCommand(value || undefined);
            else setDraft(withText(draft, value));
            mentions.onCaret(event.currentTarget.selectionStart);
            mentions.reset();
            slash.reset();
          }}
          onSelect={(event) => mentions.onCaret(event.currentTarget.selectionStart)}
          onPaste={files.pasteHandler}
        />
      </div>
      <div
        className="flex h-(--item-h) min-w-0 items-center [--shed-gap:var(--gutter)] [--shed-line:var(--item-h)]"
        role="group"
        aria-label="Composer status"
      >
        <ShedWords>
          {words.map(({ name, word, what }) => (
            <TooltipHint key={name} content={`${what}: /${name}`}>
              <Button
                kind="quiet"
                label={`${what}: ${word}, type /${name}`}
                onClick={() => prefill(name)}
              >
                <span className="face-mono">{word}</span>
              </Button>
            </TooltipHint>
          ))}
        </ShedWords>
      </div>
      <CaptureStrip
        assets={assets}
        onMention={(mention) => setDraft((current) => referModel(current, mention))}
        open={openOf("captures")}
        onOpenChange={toggle("captures")}
      />
    </ComposerFrame>
  );
}

type Queued = ReturnType<typeof useComposer>["view"]["queued"][number];

const queuedLabel = ({ text, attachments, context }: Queued) =>
  text.trim() ||
  context.mentions?.map(({ title }) => title).join(", ") ||
  (attachments.length
    ? `${attachments.length} attachment${attachments.length === 1 ? "" : "s"}`
    : "Message");

/** Messages waiting behind the running reply; each can be cancelled before it sends. */
function QueuedMessages({
  queued,
  pending,
  cancel,
}: {
  queued: readonly Queued[];
  pending: boolean;
  cancel: (run: Queued["run"]) => void;
}) {
  const list = useList({
    items: queued,
    keyOf: ({ run }) => String(run.turn),
    search: (item) => ({ text: [queuedLabel(item)] }),
    state: emptyListState(),
  });
  return (
    <Scroll maxHeight="calc(var(--item-h) * 4)" className="hairline-t">
      <PlainList
        list={list}
        aria-label="Queued messages"
        empty={{ message: "No queued messages", exit: "Send while Pea is running to queue one" }}
        row={(item) => {
          const label = queuedLabel(item);
          return {
            label,
            meta: item.held ? "Paused" : "Queued",
            persistentActions: true,
            actions: (
              <Button
                kind="quiet"
                icon={X}
                label={`Cancel queued message: ${label.slice(0, 80)}`}
                refusal={pending ? "Waiting for the host" : undefined}
                onClick={() => cancel(item.run)}
              />
            ),
          };
        }}
      />
    </Scroll>
  );
}

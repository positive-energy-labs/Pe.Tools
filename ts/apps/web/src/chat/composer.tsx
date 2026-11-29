// Pea's composer (owner rulings 2026-11-29, c2 "one mark"): a bare box whose left cluster is attach,
// Revit target, then provider (rightmost, so its changing width moves nothing else) and whose right
// is one icon-only run button. Context and subagents are gauges on the box's edges; under it, one
// mono status line (each word prefills its command) and the capture strip. "/" opens one menu of
// the composer's commands and the engine's; each composer command opens its control at its mark.
import { useShellNavigation, useTargetReader } from "#/shell/kernel-root";
import { useEffect, useMemo, useState, type Dispatch, type SetStateAction } from "react";
import { ArrowUp, Check, CornerDownLeft, ListPlus, Paperclip, Square } from "lucide-react";
import { documentKeySchema, type Machine } from "@pe/agent-contracts";
import type { PeContext, SessionRef, SessionView } from "@pe/agent-contracts/pea-session";
import { Button } from "@pe/kit/lang/button";
import { listOf } from "@pe/kit/lang/collection";
import { ShedWords } from "@pe/kit/lang/shed-words";
import { TooltipHint } from "@pe/kit/lang/tooltip";
import { FileChip, MentionChip, NarrowChip } from "@pe/kit/lang/chip";
import { Composer, ComposerFrame } from "#/components/lang/conversation";
import { previousOf } from "#/host/resource-state";
import { mentionWord } from "#/workbench/mention-kind";
import type { ChatMessage } from "#/workbench/transcript";
import type { ChatDraft } from "#/workbench/prompt";
import { sessionTargets } from "#/workbench/session-reading";
import type { useComposer } from "#/workbench/use-composer";
import { assetCount, CaptureStrip, referModel, threadAssets } from "./capture-strip";
import { useComposerCommands, type ComposerCommand } from "./composer-commands";
import { ContextGauge, contextReading, SubagentGauge, subagentWord } from "./composer-gauges";
import {
  laneOf,
  PICKER_RUNG,
  ProviderControl,
  traitRungs,
  traitWord,
  useComposerModels,
  useProviders,
} from "./composer-provider";
import { RevitTarget } from "./composer-target";
import { DocumentProposalHead } from "./proposal-head";
import { useComposerMentions } from "./composer-mentions";
import { chatReading, type ChatReadingHandle } from "./owner-ports";
import { scopeChoices } from "./scope";
import { useFileIntake } from "./use-attachments";
import { dropMention, withText } from "./use-mentions";

const RUN = {
  send: { label: "Send", icon: ArrowUp },
  steer: { label: "Steer", icon: CornerDownLeft },
  queue: { label: "Queue", icon: ListPlus },
  stop: { label: "Stop", icon: Square },
  save: { label: "Save", icon: Check },
} as const;

/** Which of the composer's controls is open: one at a time, each at its own mark. */
type Opened =
  | { kind: "picker"; rung?: number; query?: string }
  | { kind: "document"; query?: string }
  | { kind: "open" | "context" | "subagents" | "captures" };

export function ComposerDrawing({
  composer: { view, dispatch },
  handle,
  session,
  messages,
  remote,
  draft: isNew,
  noEngine = false,
  onOpenSetup,
  target,
  prompt,
  openSession,
}: {
  composer: ReturnType<typeof useComposer>;
  handle: ChatReadingHandle;
  session?: SessionView;
  messages?: ChatMessage[];
  remote: boolean;
  draft: boolean;
  noEngine?: boolean;
  onOpenSetup?: () => void;
  target?: string;
  prompt?: string;
  openSession: (ref: SessionRef) => void;
}) {
  const { editor } = view;
  const navigation = useShellNavigation();
  const assets = useMemo(() => (messages ? threadAssets(messages) : []), [messages]);
  const [area, setArea] = useState<HTMLTextAreaElement | null>(null);
  const [opened, setOpened] = useState<Opened>();
  const openOf = (kind: Opened["kind"]) => opened?.kind === kind;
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
  const models = useComposerModels(session, isNew, view.model);
  const providers = useProviders(remote, openOf("picker"));
  const children = session?.children ?? [];
  const attachRefusal = !remote
    ? "Fixture: nothing here reaches a host"
    : view.staging
      ? "Staging attachments"
      : undefined;

  const { draftTarget } = useTargetReader();
  const machineReading = chatReading<Machine>(handle, "machine");
  const machine = previousOf(machineReading) ?? null;
  const request = target || !session ? draftTarget(target, machine) : null;
  const targets: PeContext["targets"] =
    editor.context.targets ??
    (view.editing
      ? undefined
      : request
        ? [{ request }]
        : target
          ? undefined
          : sessionTargets(session));
  const workTarget = targets?.length === 1 ? targets[0] : undefined;
  const workKey = documentKeySchema.safeParse(workTarget?.request.key);
  const selected = targets?.map(({ request }) => request.key) ?? [];
  const choices = listOf(machineReading, scopeChoices);
  const changeTargets = ({ key, title }: { key: string; title: string }) => {
    const previous = targets ?? [];
    const next = selected.includes(key)
      ? previous.filter(({ request }) => request.key !== key)
      : [...previous, { request: { kind: "document" as const, key }, label: title }];
    dispatch({
      kind: "patch",
      revision: editor.revision,
      value: { context: { ...editor.context, targets: next } },
    });
  };

  const clearInput = () => {
    if (command !== undefined) setCommand(undefined);
    else patchDraft(withText(draft, ""), undefined);
  };
  const run = (name: ComposerCommand, query?: string) => {
    clearInput();
    if (name === "attach") return files.browse();
    if (name === "stop") return dispatch({ kind: "stop" });
    // The menu's own close runs in this press; the control opens after it, or it would close too.
    queueMicrotask(() =>
      setOpened(
        name in PICKER_RUNG
          ? { kind: "picker", rung: PICKER_RUNG[name as keyof typeof PICKER_RUNG], query }
          : name === "document"
            ? { kind: "document", query }
            : { kind: name as "open" | "context" | "subagents" | "captures" },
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
    instanceId: remote ? models.current?.instanceId : undefined,
    text: command ?? draft.text,
    prefilled: command !== undefined,
    area,
    refusals: {
      attach: attachRefusal,
      subagents: children.length ? undefined : "No subagents in this thread",
      captures: assets.length ? undefined : "No captures or files in this thread",
      stop: view.canStop ? undefined : "Nothing is running",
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
    if (prompt && !view.editing && !editor.text)
      dispatch({ kind: "patch", revision: editor.revision, value: { text: prompt } });
    // Apply each incoming prompt once. Clearing an accepted draft must leave it cleared.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prompt]);

  const submit = (alternate: boolean) => {
    if (command !== undefined)
      return setSaid("A status word's command is never sent; Escape returns your draft");
    if (!remote || view.disabled || (view.primary !== "stop" && noEngine)) return;
    setSaid(undefined);
    if (view.primary !== "stop" && !view.editing) {
      const workLink = navigation?.workLink();
      if (targets || workLink)
        dispatch({
          kind: "patch",
          revision: editor.revision,
          value: {
            context: {
              ...editor.context,
              ...(targets && { targets }),
              ...(workLink && { workLinks: [workLink] }),
            },
          },
        });
    }
    dispatch({ kind: "submit", alternate });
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

  const provider = providers?.find(({ id }) => id === models.current?.instanceId);
  const lane = laneOf(provider);
  const words: { name: ComposerCommand; word: string; what: string }[] = [
    { name: "context", word: contextReading(session?.usage).word, what: "Context window" },
    { name: "subagents", word: subagentWord(children), what: "Subagents" },
    { name: "captures", word: assetCount(assets), what: "Captures and files" },
    {
      name: "document",
      word: targets?.length
        ? (targets.map(({ label, request }) => label ?? request.key).join(", ") ?? "")
        : "no document",
      what: "Revit document",
    },
    ...(lane
      ? [
          {
            name: "engine" as const,
            word: lane.short,
            what: `${models.selected?.provider ?? "Engine"} lane`,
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
  const editing = Boolean(view.editing);
  const promoteTo = view.promoteTo;
  const Run = RUN[view.primary];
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
              <DocumentProposalHead
                documentKey={workKey.data ?? null}
                subject={workTarget?.label ?? "document"}
              />
              {remote && noEngine ? (
                <div className="flex items-center justify-between gap-2" role="status">
                  <span className="t-small text-ink-2">No engine can answer right now.</span>
                  {onOpenSetup ? (
                    <Button kind="quiet" label="Open setup" onClick={onOpenSetup}>
                      Open setup
                    </Button>
                  ) : null}
                </div>
              ) : null}
              {remote && session?.queue.length ? (
                <section aria-label="Queued messages" className="hairline-rows">
                  {session.queueHeld ? <p role="status">Queue held until the next send</p> : null}
                  {session.queue.map((row) => (
                    <div key={row.id}>
                      <div className="flex min-w-0 items-center gap-2">
                        <TooltipHint content={row.text || undefined}>
                          <span className="min-w-0 flex-1 truncate">
                            {row.text || `${row.attachments.length} attachment(s)`}
                          </span>
                        </TooltipHint>
                        <Button
                          label={`Edit queued message: ${row.text || "attachment"}`}
                          kind="quiet"
                          aria-disabled={editing || view.pending || view.staging}
                          onClick={() => dispatch({ kind: "beginEdit", id: row.id })}
                        >
                          Edit
                        </Button>
                        <Button
                          label={`Promote queued message: ${row.text || "attachment"}`}
                          kind="quiet"
                          aria-disabled={!promoteTo || view.pending || view.editing === row.id}
                          onClick={() => {
                            if (promoteTo && view.editing !== row.id)
                              dispatch({ kind: "promote", id: row.id, to: promoteTo });
                          }}
                        >
                          {promoteTo?.kind === "steer" ? "Steer now" : "Send now"}
                        </Button>
                      </div>
                      {view.rowError?.id === row.id ? (
                        <p role="alert">{view.rowError.detail}</p>
                      ) : null}
                    </div>
                  ))}
                </section>
              ) : null}
              {editing ? (
                <div className="flex items-center gap-2">
                  <span>{view.consumed ? view.refusal : "Editing queued message"}</span>
                  {view.canRecover ? (
                    <Button
                      label="Use as draft"
                      kind="quiet"
                      onClick={() => dispatch({ kind: "recoverEdit" })}
                    >
                      Use as draft
                    </Button>
                  ) : null}
                  <Button
                    label="Discard edit"
                    kind="quiet"
                    refusal={
                      view.pending || view.staging ? "Wait for the current action" : undefined
                    }
                    onClick={() => dispatch({ kind: "discardEdit" })}
                  >
                    Discard edit
                  </Button>
                </div>
              ) : null}
              {/* The chips above the text: Revit targets, mentions, staged files. A dropped
                    Place joins here as a pointer chip when drops land. */}
              {targets?.length || draft.mentions.length || editor.attachments.length ? (
                <div className="flex min-w-0 flex-wrap items-end gap-1.5">
                  {targets?.map(({ request, label }) => (
                    <NarrowChip
                      key={request.key}
                      label={label ?? request.key}
                      title={`Pea works on ${label ?? request.key}`}
                      onEdit={() => setOpened({ kind: "document" })}
                      onRemove={() =>
                        changeTargets({ key: request.key, title: label ?? request.key })
                      }
                    />
                  ))}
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
                      key={`${asset}:${index}`}
                      name={`Attachment ${index + 1}`}
                      title="Staged attachment"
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
              <RevitTarget
                choices={choices.items}
                status={choices.status}
                failure={choices.failure}
                selected={selected}
                open={openOf("document")}
                onOpenChange={toggle("document")}
                bay={openOf("open")}
                onBayChange={toggle("open")}
                query={opened?.kind === "document" ? opened.query : undefined}
                onPick={changeTargets}
              />
              {remote ? (
                <ProviderControl
                  catalog={models}
                  providers={providers}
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
          fork={
            // The stop slot keeps its square while nothing runs, so Stop arriving moves nothing.
            <span className="inline-flex size-(--composer-mark)">
              {remote && view.canStop && view.primary !== "stop" ? (
                <Button icon={Square} label="Stop" onClick={() => dispatch({ kind: "stop" })} />
              ) : null}
            </span>
          }
          send={
            <Button
              kind="commit"
              label={Run.label}
              icon={Run.icon}
              refusal={
                remote
                  ? view.primary === "stop"
                    ? undefined
                    : (view.refusal ??
                      (noEngine ? "No engine can answer right now. Open setup." : undefined))
                  : "Fixture: nothing here reaches a host"
              }
              // Stop stops whatever the box holds, a status word's command included.
              onClick={(event) =>
                remote && view.primary === "stop"
                  ? (setSaid(undefined), dispatch({ kind: "stop" }))
                  : submit(event.metaKey || event.ctrlKey)
              }
            />
          }
          onSend={() => submit(false)}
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
            submit(true);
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

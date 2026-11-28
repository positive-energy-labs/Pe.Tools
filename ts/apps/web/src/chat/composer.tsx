import { useShellNavigation } from "#/shell/kernel-root";
import {
  useEffect,
  useMemo,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from "react";
import { ArrowUp, Paperclip, Square } from "lucide-react";
import { documentKeySchema, type Machine } from "@pe/agent-contracts";
import type { PeContext, SessionView } from "@pe/agent-contracts/pea-session";
import { Button } from "@pe/kit/lang/button";
import { ListPopup } from "@pe/kit/lang/list-popup";
import { listOf } from "@pe/kit/lang/collection";
import { TooltipHint } from "@pe/kit/lang/tooltip";
import { FileChip, MentionChip } from "@pe/kit/lang/chip";
import { Composer, ComposerFrame } from "#/components/lang/conversation";
import { previousOf } from "#/host/resource-state";
import { useTargetReader } from "#/shell/kernel-root";
import { mentionWord } from "#/workbench/mention-kind";
import type { ChatMessage } from "#/workbench/transcript";
import { AssetReel, referModel, threadAssets } from "./asset-reel";
import type { ChatDraft } from "#/workbench/prompt";
import { OpenDocument } from "./composer-open";
import { ComposerModel, useComposerModels } from "./composer-model";
import { useComposerCommands } from "./composer-commands";
import { DocumentProposalHead } from "./proposal-head";
import { useComposerMentions } from "./composer-mentions";
import { chatReading, type ChatReadingHandle } from "./owner-ports";
import { scopeChoices } from "./scope";
import { sessionTargets } from "#/workbench/session-reading";
import { useFileIntake } from "./use-attachments";
import type { useComposer } from "#/workbench/use-composer";
import { dropMention, withText } from "./use-mentions";

const label = { send: "Send", steer: "Steer", queue: "Queue", stop: "Stop", save: "Save" };

export function ComposerDrawing({
  composer: { view, dispatch },
  handle,
  session,
  messages,
  remote,
  draft: isNew,
  lineage,
  target,
  prompt,
}: {
  composer: ReturnType<typeof useComposer>;
  handle: ChatReadingHandle;
  session?: SessionView;
  messages?: ChatMessage[];
  remote: boolean;
  draft: boolean;
  lineage?: ReactNode;
  target?: string;
  prompt?: string;
}) {
  const { editor } = view;
  const navigation = useShellNavigation();
  const assets = useMemo(() => (messages ? threadAssets(messages) : []), [messages]);
  const [area, setArea] = useState<HTMLTextAreaElement | null>(null);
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
  const slash = useComposerCommands(
    remote ? models.current?.instanceId : undefined,
    draft.text,
    area,
    (text, skill) => patchDraft(withText(draft, text), skill),
  );
  const setDraft: Dispatch<SetStateAction<ChatDraft>> = (update) => {
    const next = typeof update === "function" ? update(draft) : update;
    const previous = editor.context.skill;
    const kept =
      previous && /^\/(\S+)/.exec(next.text.trimStart())?.[1] === previous ? previous : undefined;
    patchDraft(next, slash.skillFor(next.text) ?? kept);
  };
  const mentions = useComposerMentions(handle, draft, setDraft, area, slash.open);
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
  const scopeLabel = targets?.map(({ label, request }) => label ?? request.key).join(", ");
  const selected = targets?.map(({ request }) => request.key) ?? [];
  const clear = { key: "", title: "Clear document context" };
  const choices = listOf(machineReading, (value) =>
    selected.length ? [clear, ...scopeChoices(value)] : scopeChoices(value),
  );
  const changeTargets = ({ key, title }: { key: string; title: string }) => {
    const previous = targets ?? [];
    const next = !key
      ? []
      : selected.includes(key)
        ? previous.filter(({ request }) => request.key !== key)
        : [...previous, { request: { kind: "document" as const, key }, label: title }];
    dispatch({
      kind: "patch",
      revision: editor.revision,
      value: { context: { ...editor.context, targets: next } },
    });
  };
  useEffect(() => {
    if (prompt && !view.editing && !editor.text)
      dispatch({ kind: "patch", revision: editor.revision, value: { text: prompt } });
    // Apply each incoming prompt once. Clearing an accepted draft must leave it cleared.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prompt]);

  const submit = (alternate: boolean) => {
    if (!remote || view.disabled) return;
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
  const editing = Boolean(view.editing);
  const promoteTo = view.promoteTo;
  return (
    <div className="pointer-events-auto">
      <ComposerFrame>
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
              {lineage}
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
              {editor.attachments.length || draft.mentions.length ? (
                <div className="flex flex-wrap items-end gap-1.5">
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
          refusal={files.refusal ?? view.error}
          tools={
            <>
              <ListPopup<{ key: string; title: string }>
                anchor="trigger"
                side="top"
                aria-label="Document context"
                triggerLabel="Choose document context"
                trigger={scopeLabel || "Document context"}
                status={choices.status}
                failure={choices.failure}
                items={choices.items}
                keyOf={({ key }) => key}
                labelOf={({ title }) => title}
                selected={selected}
                row={({ title }) => ({ label: title })}
                empty="No open documents to include"
                onPick={changeTargets}
              />
              <OpenDocument />
              {remote ? (
                <ComposerModel
                  catalog={models}
                  disabled={!view.canChooseModel}
                  onPick={(choice) => dispatch({ kind: "chooseModel", choice })}
                />
              ) : null}
            </>
          }
          attach={
            <>
              <Button
                icon={Paperclip}
                label="Attach files"
                refusal={
                  !remote
                    ? "Fixture: nothing here reaches a host"
                    : view.staging
                      ? "Staging attachments"
                      : undefined
                }
                onClick={files.browse}
              />
              <input {...files.fileInputProps} />
            </>
          }
          fork={
            remote && view.canStop && view.primary !== "stop" ? (
              <Button icon={Square} label="Stop" onClick={() => dispatch({ kind: "stop" })} />
            ) : undefined
          }
          send={
            <Button
              kind="commit"
              label={label[view.primary]}
              icon={view.primary === "stop" ? Square : ArrowUp}
              refusal={remote ? view.refusal : "Fixture: nothing here reaches a host"}
              onClick={(event) => submit(event.metaKey || event.ctrlKey)}
            >
              {label[view.primary]}
            </Button>
          }
          onSend={() => submit(false)}
          onKey={(event) => {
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
          value={editor.text}
          onChange={(event) => {
            setDraft(withText(draft, event.currentTarget.value));
            mentions.onCaret(event.currentTarget.selectionStart);
            mentions.reset();
            slash.reset();
          }}
          onSelect={(event) => mentions.onCaret(event.currentTarget.selectionStart)}
          onPaste={files.pasteHandler}
        />
        <AssetReel
          assets={assets}
          onMention={(mention) => setDraft((draft) => referModel(draft, mention))}
        />
      </ComposerFrame>
    </div>
  );
}

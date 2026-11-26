import { useEffect, useState, type Dispatch, type SetStateAction } from "react";
import { ArrowUp, Paperclip, Square } from "lucide-react";
import { documentKeySchema, type Machine } from "@pe/agent-contracts";
import type { SessionView } from "@pe/agent-contracts/pea-session";
import { Button } from "@pe/kit/lang/button";
import { FileChip, MentionChip } from "@pe/kit/lang/chip";
import { Composer, ComposerFrame } from "#/components/lang/conversation";
import { previousOf } from "#/host/resource-state";
import { useTargetReader } from "#/shell/kernel-root";
import { mentionWord } from "#/workbench/mention-kind";
import type { ChatDraft } from "#/workbench/prompt";
import { DocumentProposalHead } from "./composer-head";
import { useComposerMentions } from "./composer-mentions";
import { chatReading, type ChatHandle } from "./owner-ports";
import { useFileIntake } from "./use-attachments";
import type { useComposer } from "./use-composer";
import { dropMention, withText } from "./use-mentions";

const label = { send: "Send", steer: "Steer", queue: "Queue", stop: "Stop", save: "Save" };

export function SessionComposer({
  composer: { view, dispatch },
  handle,
  session,
  target,
  prompt,
}: {
  composer: ReturnType<typeof useComposer>;
  handle: ChatHandle;
  session?: SessionView;
  target?: string;
  prompt?: string;
}) {
  const { editor } = view;
  const [area, setArea] = useState<HTMLTextAreaElement | null>(null);
  const files = useFileIntake(editor.attachments.length, (files) =>
    dispatch({ kind: "stage", files }),
  );
  const draft: ChatDraft = {
    text: editor.text,
    attachments: [],
    mentions: [...(editor.context.mentions ?? [])],
  };
  const setDraft: Dispatch<SetStateAction<ChatDraft>> = (update) => {
    const next = typeof update === "function" ? update(draft) : update;
    dispatch({
      kind: "patch",
      revision: editor.revision,
      value: { text: next.text, context: { ...editor.context, mentions: next.mentions } },
    });
  };
  const mentions = useComposerMentions(handle, draft, setDraft, area, false);
  const { draftTarget } = useTargetReader();
  const request = draftTarget(target, previousOf(chatReading<Machine>(handle, "machine")) ?? null);
  const targets = editor.context.targets;
  const workTarget = targets?.length === 1 ? targets[0] : undefined;
  const workKey = documentKeySchema.safeParse(workTarget?.request.key ?? request?.key);
  useEffect(() => {
    if (prompt && !view.editing && !editor.text)
      dispatch({ kind: "patch", revision: editor.revision, value: { text: prompt } });
    // Apply each incoming prompt once. Clearing an accepted draft must leave it cleared.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prompt]);

  const submit = (alternate: boolean) => {
    if (view.disabled) return;
    if (view.primary !== "stop" && request && !view.editing && !editor.context.targets?.length) {
      dispatch({
        kind: "patch",
        revision: editor.revision,
        value: { context: { ...editor.context, targets: [{ request }] } },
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
          menus={mentions.menu}
          work={
            <>
              <DocumentProposalHead
                documentKey={workKey.data ?? null}
                subject={workTarget?.label ?? "document"}
              />
              {session?.queue.length ? (
                <section aria-label="Queued messages" className="hairline-rows">
                  {session.queueHeld ? <p role="status">Queue held until the next send</p> : null}
                  {session.queue.map((row) => (
                    <div key={row.id}>
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="min-w-0 flex-1 truncate" title={row.text}>
                          {row.text || `${row.attachments.length} attachment(s)`}
                        </span>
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
            request && !editing ? <span title={request.key}>Document context</span> : undefined
          }
          attach={
            <>
              <Button
                icon={Paperclip}
                label="Attach files"
                refusal={view.staging ? "Staging attachments" : undefined}
                onClick={files.browse}
              />
              <input {...files.fileInputProps} />
            </>
          }
          fork={
            view.canStop && view.primary !== "stop" ? (
              <Button icon={Square} label="Stop" onClick={() => dispatch({ kind: "stop" })} />
            ) : undefined
          }
          send={
            <Button
              kind="commit"
              label={label[view.primary]}
              icon={view.primary === "stop" ? Square : ArrowUp}
              refusal={view.refusal}
              onClick={(event) => submit(event.metaKey || event.ctrlKey)}
            >
              {label[view.primary]}
            </Button>
          }
          onSend={() => submit(false)}
          onKey={(event) => {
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
          placeholder="Ask Pea; @ to point at a thing"
          value={editor.text}
          onChange={(event) => {
            setDraft(withText(draft, event.currentTarget.value));
            mentions.onCaret(event.currentTarget.selectionStart);
            mentions.reset();
          }}
          onSelect={(event) => mentions.onCaret(event.currentTarget.selectionStart)}
          onPaste={files.pasteHandler}
        />
      </ComposerFrame>
    </div>
  );
}

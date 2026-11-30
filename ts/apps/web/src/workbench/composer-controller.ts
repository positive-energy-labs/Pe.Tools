import {
  type AgentHandle,
  type AssetPort,
  MessageDraft,
  ModelChoice,
  QueuedRef,
  SendInput,
  type QueueDestination,
  type SessionRef,
  type SessionView,
} from "@pe/agent-contracts/pea-session";
import { Schema, type Effect } from "effect";

const Editor = Schema.Struct({ ...MessageDraft.fields, revision: Schema.String });
const Edit = Schema.Struct({ ...Editor.fields, id: QueuedRef });
const Draft = Schema.Struct({
  normal: Editor,
  edit: Schema.optionalKey(Edit),
  model: Schema.optionalKey(ModelChoice),
  submission: Schema.optionalKey(SendInput),
});
type Draft = typeof Draft.Type;
type Editor = typeof Editor.Type;
export type DraftKey = { session: SessionRef } | { local: string };
type AgentActs = "send" | "cancel" | "editQueued" | "promoteQueued" | "setModel";
type PromisePort<T, K extends keyof T> = {
  [P in K]: T[P] extends (input: infer I) => Effect.Effect<infer O>
    ? (input: I) => Promise<O>
    : never;
};
type Intent =
  | { kind: "patch"; value: Partial<MessageDraft>; revision: string }
  | { kind: "chooseModel"; choice: ModelChoice }
  | { kind: "stage"; files: readonly File[] }
  | { kind: "submit"; alternate: boolean; context?: MessageDraft["context"] }
  | { kind: "stop" | "discardEdit" | "recoverEdit" }
  | { kind: "beginEdit"; id: typeof QueuedRef.Type }
  | { kind: "promote"; id: typeof QueuedRef.Type; to: QueueDestination };

const editor = (value: MessageDraft = { text: "", attachments: [], context: {} }): Editor => ({
  text: value.text,
  attachments: value.attachments,
  context: value.context,
  revision: crypto.randomUUID(),
});
const hasContent = (draft: Editor) =>
  Boolean(
    draft.text.trim() ||
    draft.attachments.length ||
    draft.context.targets?.length ||
    draft.context.mentions?.length ||
    draft.context.workLinks?.length,
  );
const decodeDraft = Schema.decodeUnknownOption(Schema.fromJsonString(Draft));
const keyOf = (key: DraftKey) =>
  "session" in key ? `pe.composer:session:${key.session}` : `pe.composer:local:${key.local}`;

export function createComposer(deps: {
  readSession(key: DraftKey): SessionView | undefined;
  agent: PromisePort<AgentHandle, AgentActs>;
  assets: PromisePort<AssetPort, "stage">;
  storage?: Pick<Storage, "getItem" | "setItem">;
  onCreated(key: DraftKey, session: SessionRef): void;
  onSent?(run: SessionView["runs"][number]["ref"] | undefined): void;
}) {
  type Slot = {
    draft: Draft;
    pending?: boolean;
    stopping?: boolean;
    staging?: boolean;
    error?: string;
    rowError?: { id: typeof QueuedRef.Type; detail: string };
  };
  const slots = new Map<string, Slot>();
  const listeners = new Set<() => void>();
  let version = 0;
  const notify = () => {
    version++;
    for (const listener of listeners) listener();
  };
  const stored = (key: DraftKey) => {
    try {
      const decoded = decodeDraft(deps.storage?.getItem(keyOf(key)));
      return decoded._tag === "Some" ? decoded.value : undefined;
    } catch {
      return undefined;
    }
  };
  const slotOf = (key: DraftKey) => {
    const id = keyOf(key);
    const current = slots.get(id);
    if (current) return current;
    const next: Slot = { draft: stored(key) ?? { normal: editor() } };
    slots.set(id, next);
    return next;
  };
  const write = (key: DraftKey, slot: Slot, draft: Draft) => {
    if (draft.submission && draft.submission.draftRevision !== draft.normal.revision) {
      const { submission: _previous, ...edited } = draft;
      draft = edited;
    }
    slot.draft = draft;
    try {
      deps.storage?.setItem(keyOf(key), JSON.stringify(draft));
    } catch {
      slot.error = "Draft storage is unavailable";
    }
    notify();
  };
  const currentEditor = (draft: Draft) => draft.edit ?? draft.normal;
  const destination = (
    session: SessionView | undefined,
    slot: Slot,
  ): QueueDestination | undefined => {
    if (!session || slot.stopping) return undefined;
    const { delivery } = session;
    if (!delivery.busy) return { kind: "start" };
    if (!delivery.steerBlocked) return { kind: "steer", run: delivery.run };
  };
  const deliveryOf = (
    session: SessionView | undefined,
    slot: Slot,
    alternate: boolean,
  ): "send" | "queue" | "steer" => {
    if (slot.stopping) return "queue";
    if (!session?.delivery.busy) return "send";
    if (session.delivery.steerBlocked) return "queue";
    return alternate ? "queue" : "steer";
  };
  const view = (key: DraftKey, alternate: boolean) => {
    const slot = slotOf(key);
    const session = deps.readSession(key);
    const { edit, normal } = slot.draft;
    const current = edit ?? normal;
    const consumed = Boolean(edit && session && !session.queue.some(({ id }) => id === edit.id));
    const canStop = Boolean(session?.delivery.busy && !slot.stopping);
    const primary = edit
      ? "save"
      : !hasContent(current) && canStop
        ? "stop"
        : deliveryOf(session, slot, alternate);
    const refusal =
      "session" in key && !session
        ? "Waiting for the session reading"
        : consumed
          ? "This message has left the queue. Your edit is still here."
          : primary === "stop"
            ? undefined
            : slot.pending
              ? "Waiting for the host"
              : slot.staging
                ? "Staging attachments"
                : !hasContent(current)
                  ? "Enter a message or attach a file"
                  : undefined;
    return {
      editor: current,
      model: slot.draft.model,
      editing: edit?.id,
      primary,
      canStop,
      consumed,
      disabled: refusal !== undefined,
      refusal,
      error: slot.error,
      rowError: slot.rowError,
      pending: Boolean(slot.pending),
      canChooseModel: !slot.pending && ("local" in key || session !== undefined),
      staging: Boolean(slot.staging),
      canRecover: consumed && !hasContent(normal),
      promoteTo: destination(session, slot),
    } as const;
  };
  const run = async (
    slot: Slot,
    pending: "pending" | "staging" | "stopping",
    operation: () => Promise<void>,
  ) => {
    slot[pending] = true;
    slot.error = undefined;
    notify();
    try {
      await operation();
    } catch (error) {
      slot.error = error instanceof Error ? error.message : String(error);
    } finally {
      slot[pending] = false;
      notify();
    }
  };
  const requireAccepted = <A>(outcome: { ok: true; value: A } | { ok: false; detail: string }) => {
    if (!outcome.ok) throw Error(outcome.detail);
    return outcome.value;
  };
  const patch = (key: DraftKey, slot: Slot, value: Partial<MessageDraft>) => {
    const { edit } = slot.draft;
    const next = editor({ ...currentEditor(slot.draft), ...value });
    write(
      key,
      slot,
      edit ? { ...slot.draft, edit: { ...next, id: edit.id } } : { ...slot.draft, normal: next },
    );
  };
  // A retired controller can still receive an acknowledgement after the pane has remounted.
  const stillCurrent = (key: DraftKey, slot: Slot, captured: Editor) => {
    const durable = stored(key);
    return (
      currentEditor(slot.draft).revision === captured.revision &&
      (!durable || currentEditor(durable).revision === captured.revision)
    );
  };
  const promote = async (slot: Slot, input: Parameters<typeof deps.agent.promoteQueued>[0]) => {
    slot.rowError = undefined;
    try {
      const outcome = await deps.agent.promoteQueued(input);
      if (!outcome.ok) slot.rowError = { id: input.id, detail: outcome.detail };
    } catch (error) {
      slot.rowError = {
        id: input.id,
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  };

  async function dispatch({ key, intent }: { key: DraftKey; intent: Intent }) {
    const slot = slotOf(key);
    const session = deps.readSession(key);
    const { edit, normal } = slot.draft;
    const current = edit ?? normal;
    const row = "id" in intent ? session?.queue.find(({ id }) => id === intent.id) : undefined;
    switch (intent.kind) {
      case "chooseModel":
        if (!view(key, false).canChooseModel) return;
        if ("local" in key) {
          slot.error = undefined;
          write(key, slot, { normal: editor(normal), model: intent.choice });
          return;
        }
        return run(slot, "pending", async () => {
          requireAccepted(await deps.agent.setModel({ ...intent.choice, session: key.session }));
        });
      case "patch":
        if (current.revision === intent.revision) patch(key, slot, intent.value);
        return;
      case "stage":
        if (slot.staging || intent.files.length === 0) return;
        // Reserve a revision before staging so an in-flight Save cannot clear this editor.
        patch(key, slot, {});
        return run(slot, "staging", async () => {
          for (const file of intent.files) {
            const asset = requireAccepted(
              await deps.assets.stage({
                name: file.name,
                mimeType: file.type || "application/octet-stream",
                bytes: new Uint8Array(await file.arrayBuffer()),
              }),
            );
            if (!stillCurrent(key, slot, currentEditor(slot.draft))) return;
            patch(key, slot, { attachments: [...currentEditor(slot.draft).attachments, asset] });
          }
        });
      case "beginEdit":
        if (row && !edit && !slot.pending && !slot.staging)
          write(key, slot, { normal, edit: { ...editor(row), id: row.id } });
        return;
      case "discardEdit":
        if (edit && !slot.pending && !slot.staging) write(key, slot, { normal });
        return;
      case "recoverEdit":
        if (edit && view(key, false).canRecover && !slot.pending && !slot.staging)
          write(key, slot, { normal: editor(edit) });
        return;
      case "promote":
        if (session && row && !slot.pending && !slot.stopping)
          return run(slot, "pending", () =>
            promote(slot, { session: session.ref, id: row.id, to: intent.to }),
          );
        return;
      case "stop":
        if (session?.delivery.busy && !slot.stopping) {
          const delivery = session.delivery;
          await run(slot, "stopping", async () => {
            requireAccepted(
              await deps.agent.cancel({
                session: session.ref,
                run: delivery.run,
              }),
            );
          });
        }
        return;
      case "submit": {
        const face = view(key, intent.alternate);
        if (face.disabled) return;
        if (face.primary === "stop") return dispatch({ key, intent: { kind: "stop" } });
        const { text, attachments, context, revision: draftRevision } = current;
        const input = { text: text.trim(), attachments, context, draftRevision };
        return run(slot, "pending", async () => {
          if (edit && session) {
            requireAccepted(
              await deps.agent.editQueued({ ...input, session: session.ref, id: edit.id }),
            );
            if (!stillCurrent(key, slot, edit)) return;
            write(key, slot, { normal });
            return;
          }
          const submission: typeof SendInput.Type = slot.draft.submission ?? {
            ...input,
            context: { ...context, ...intent.context },
            ...(session ? { session: session.ref } : {}),
            ...(!session && slot.draft.model ? { model: slot.draft.model } : {}),
            mode: face.primary === "queue" ? "queue" : "auto",
          };
          if (!slot.draft.submission) write(key, slot, { ...slot.draft, submission });
          const response = await deps.agent.send(submission);
          if (
            !response.ok &&
            response.refusal !== "unavailable" &&
            stillCurrent(key, slot, current)
          ) {
            const { submission: _declined, ...draft } = slot.draft;
            write(key, slot, draft);
          }
          const outcome = requireAccepted(response);
          if (stillCurrent(key, slot, current)) write(key, slot, { normal: editor() });
          deps.onSent?.(outcome.run);
          if ("local" in key) {
            const destinationKey = { session: outcome.session };
            const nextSlot = slotOf(destinationKey);
            const latest = (stored(key) ?? slot.draft).normal;
            if (hasContent(latest) && !hasContent(nextSlot.draft.normal)) {
              write(destinationKey, nextSlot, { ...nextSlot.draft, normal: latest });
              if (slot.draft.normal.revision === latest.revision)
                write(key, slot, { normal: editor() });
            }
            deps.onCreated(key, outcome.session);
          }
        });
      }
    }
  }
  return {
    view,
    dispatch,
    version: () => version,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

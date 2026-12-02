import {
  type AgentHandle,
  type AssetPort,
  AssetRef,
  MessageDraft,
  LaneChoice,
  SendInput,
  type RunRef,
  type RunningAttempt,
  type SendDelivery,
  type SessionRef,
  type SessionView,
} from "@pe/agent-contracts/pea-session";
import { Schema, type Effect } from "effect";

const Editor = Schema.Struct({
  ...MessageDraft.fields,
  attachments: Schema.Array(Schema.Struct({ ref: AssetRef, name: Schema.NonEmptyString })),
  revision: Schema.String,
  model: Schema.optionalKey(LaneChoice),
  chooseSetup: Schema.optionalKey(Schema.Boolean),
});
const Draft = Schema.Struct({
  version: Schema.Literal(1),
  normal: Editor,
  submission: Schema.optionalKey(SendInput),
});
type Draft = typeof Draft.Type;
type Editor = typeof Editor.Type;
export type DraftKey = { session: SessionRef } | { local: string };
type AgentActs = "send" | "cancel" | "setModel";
type PromisePort<T, K extends keyof T> = {
  [P in K]: T[P] extends (input: infer I) => Effect.Effect<infer O>
    ? (input: I) => Promise<O>
    : never;
};
type Intent =
  /** `model` here is this draft's own pick; it never moves where new chats start. */
  | { kind: "patch"; value: Partial<Omit<Editor, "revision">>; revision: string }
  | { kind: "chooseModel"; choice: LaneChoice }
  /** Move this draft into `to` (a new chat), with `model` as that draft's own pick. `to` refuses
   *  while a send of its own is in flight; this draft clears only once `to` is durably written. */
  | { kind: "carry"; to: DraftKey; revision: string; model?: LaneChoice; chooseSetup?: boolean }
  | { kind: "stage"; files: readonly File[] }
  | {
      kind: "submit";
      delivery: SendDelivery;
      context?: MessageDraft["context"];
      model?: LaneChoice;
    }
  | { kind: "cancelQueued"; run: RunRef }
  | { kind: "stop"; target: RunningAttempt };

const editor = (
  value: Omit<Editor, "revision"> = { text: "", attachments: [], context: {} },
): Editor => ({
  ...value,
  revision: crypto.randomUUID(),
});
const hasContent = (draft: Editor) =>
  Boolean(
    draft.text.trim() ||
    draft.attachments.length ||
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
    missingAttachments?: readonly (typeof AssetRef.Type)[];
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
    const next: Slot = { draft: stored(key) ?? { version: 1, normal: editor() } };
    slots.set(id, next);
    return next;
  };
  /** False when the draft lives only in memory: storage refused it. */
  const write = (key: DraftKey, slot: Slot, draft: Draft) => {
    if (draft.submission && draft.submission.draftRevision !== draft.normal.revision) {
      const { submission: _previous, ...edited } = draft;
      draft = edited;
    }
    slot.draft = draft;
    let saved = true;
    try {
      deps.storage?.setItem(keyOf(key), JSON.stringify(draft));
    } catch {
      slot.error = "Draft storage is unavailable";
      saved = false;
    }
    notify();
    return saved;
  };
  const view = (key: DraftKey) => {
    const slot = slotOf(key);
    const session = deps.readSession(key);
    const { normal } = slot.draft;
    const activeRun = session?.delivery.busy ? session.delivery.run : undefined;
    const attempt = session?.delivery.busy ? session.delivery.attempt : undefined;
    const interruptible =
      attempt &&
      session?.runs.some(({ ref, phase }) => ref.turn === activeRun?.turn && phase === "running");
    const content = hasContent(normal);
    const primary = slot.stopping
      ? "stop"
      : activeRun
        ? content && interruptible
          ? "interrupt"
          : "stop"
        : "send";
    const refusal = slot.stopping
      ? "Waiting for Pea to stop"
      : "session" in key && !session
        ? "Loading this chat"
        : slot.pending
          ? "Waiting for the host"
          : slot.staging
            ? "Staging attachments"
            : !content
              ? "Enter a message or attach a file"
              : undefined;
    return {
      editor: normal,
      primary,
      stopRun:
        !slot.stopping && !slot.pending && activeRun && attempt
          ? { run: activeRun, attempt }
          : undefined,
      busy: Boolean(activeRun),
      queued: session?.queued ?? [],
      resumeQueue: session?.resumeQueue,
      missingAttachments: slot.missingAttachments ?? [],
      unconfirmed: slot.pending ? undefined : slot.draft.submission?.delivery,
      disabled: refusal !== undefined,
      refusal,
      error: slot.error,
      pending: Boolean(slot.pending),
      canChooseModel: !slot.pending && ("local" in key || session !== undefined),
      staging: Boolean(slot.staging),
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
  const patch = (key: DraftKey, slot: Slot, value: Partial<Omit<Editor, "revision">>) =>
    write(key, slot, { ...slot.draft, normal: editor({ ...slot.draft.normal, ...value }) });

  const carryHeld = (from: DraftKey, to: DraftKey) =>
    slotOf(from).pending
      ? "Waiting for this message to send"
      : slotOf(to).pending
        ? "Waiting for the new chat to start"
        : undefined;

  // A retired controller can still receive an acknowledgement after the pane has remounted.
  const stillCurrent = (key: DraftKey, slot: Slot, captured: Editor) => {
    const durable = stored(key);
    return (
      slot.draft.normal.revision === captured.revision &&
      (!durable || durable.normal.revision === captured.revision)
    );
  };
  async function dispatch({ key, intent }: { key: DraftKey; intent: Intent }) {
    const slot = slotOf(key);
    const { normal } = slot.draft;
    switch (intent.kind) {
      case "chooseModel":
        if (!view(key).canChooseModel) return;
        // A draft's pick stays with that draft; where new chats start is set in Settings only
        // (owner ruling 2026-11-30, the pick no longer sticks).
        if ("local" in key) return patch(key, slot, { model: intent.choice, chooseSetup: false });
        return run(slot, "pending", async () => {
          const { model, options } = intent.choice;
          requireAccepted(
            await deps.agent.setModel({
              session: key.session,
              model,
              ...(options === undefined ? {} : { options }),
            }),
          );
        });
      case "patch":
        if (normal.revision === intent.revision) patch(key, slot, intent.value);
        return;
      case "carry": {
        const target = slotOf(intent.to);
        if (carryHeld(key, intent.to) || normal.revision !== intent.revision) return false;
        const into = target.draft;
        const { model: previousModel, ...previousEditor } = into.normal;
        const carried = keyOf(key) !== keyOf(intent.to) && hasContent(normal);
        const saved = write(intent.to, target, {
          ...(intent.chooseSetup ? { version: 1 } : into),
          normal: editor({
            ...previousEditor,
            ...(intent.chooseSetup
              ? { chooseSetup: true }
              : intent.model
                ? { model: intent.model, chooseSetup: false }
                : previousModel
                  ? { model: previousModel }
                  : {}),
            ...(carried && {
              text: [into.normal.text, normal.text].filter((text) => text.trim()).join("\n\n"),
              attachments: [...into.normal.attachments, ...normal.attachments],
              context: {
                ...into.normal.context,
                ...normal.context,
                mentions: [
                  ...(into.normal.context.mentions ?? []),
                  ...(normal.context.mentions ?? []),
                ],
              },
            }),
          }),
        });
        if (!saved) {
          // Nothing moves unless it is kept: the draft stays here, the new chat as it was.
          target.draft = into;
          target.error = undefined;
          slot.error = "Draft storage is unavailable, so the draft stayed here";
          notify();
          return false;
        }
        if (carried) patch(key, slot, { text: "", attachments: [], context: {} });
        return true;
      }
      case "stage":
        if (slot.staging || intent.files.length === 0) return;
        // Reserve a revision before staging so an in-flight send cannot clear this editor.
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
            if (!stillCurrent(key, slot, slot.draft.normal)) return;
            patch(key, slot, {
              attachments: [...slot.draft.normal.attachments, { ref: asset, name: file.name }],
            });
          }
        });
      case "stop":
        if ("session" in key && !slot.stopping && !slot.pending)
          await run(slot, "stopping", async () => {
            requireAccepted(
              await deps.agent.cancel({ session: key.session, target: intent.target }),
            );
          });
        return;
      case "cancelQueued":
        if ("session" in key && !slot.pending)
          return run(slot, "pending", async () => {
            requireAccepted(await deps.agent.cancel({ session: key.session, queued: intent.run }));
          });
        return;
      case "submit": {
        if ("local" in key && normal.chooseSetup) return;
        if (view(key).disabled) return;
        const previous = slot.draft.submission;
        const { delivery } = intent;
        const retry =
          previous?.delivery.kind === delivery.kind &&
          (delivery.kind !== "interrupt" ||
            (previous.delivery.kind === "interrupt" &&
              previous.delivery.run.thread === delivery.run.thread &&
              previous.delivery.run.turn === delivery.run.turn &&
              previous.delivery.attempt === delivery.attempt));
        const captured = normal;
        const { text, attachments, context, revision: draftRevision } = captured;
        const input = {
          text: text.trim(),
          attachments: attachments.map(({ ref }) => ref),
          context,
          draftRevision,
        };
        return run(slot, "pending", async () => {
          const fields = { ...input, context: { ...context, ...intent.context } };
          const submission: typeof SendInput.Type | undefined =
            (retry
              ? previous
              : previous && "session" in key
                ? { ...previous, session: key.session, model: undefined, delivery }
                : undefined) ??
            ("session" in key
              ? { ...fields, session: key.session, delivery: intent.delivery }
              : intent.model && intent.delivery.kind === "send"
                ? { ...fields, model: intent.model, delivery: intent.delivery }
                : undefined);
          if (!submission) throw Error("Choose a model before starting a thread.");
          if (!retry) write(key, slot, { version: 1, normal: captured, submission });
          const response = await deps.agent.send(submission);
          if (
            !response.ok &&
            response.refusal !== "unavailable" &&
            stillCurrent(key, slot, captured)
          ) {
            const { submission: _declined, ...draft } = slot.draft;
            write(key, slot, draft);
          }
          if (
            !response.ok &&
            "missingAttachments" in response &&
            stillCurrent(key, slot, captured)
          ) {
            slot.missingAttachments = response.missingAttachments;
            const names = attachments
              .filter(({ ref }) => response.missingAttachments.includes(ref))
              .map(({ name }) => name);
            throw Error(`Add again or remove to send: ${names.join(", ")}.`);
          }
          const outcome = requireAccepted(response);
          slot.missingAttachments = undefined;
          if (stillCurrent(key, slot, captured)) write(key, slot, { version: 1, normal: editor() });
          deps.onSent?.(outcome.run);
          if ("local" in key) {
            const destinationKey = { session: outcome.session };
            const nextSlot = slotOf(destinationKey);
            const latest = (stored(key) ?? slot.draft).normal;
            if (hasContent(latest) && !hasContent(nextSlot.draft.normal)) {
              const { model: _draftModel, ...continued } = latest;
              write(destinationKey, nextSlot, { ...nextSlot.draft, normal: continued });
              if (slot.draft.normal.revision === latest.revision)
                write(key, slot, { version: 1, normal: editor() });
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
    carryHeld,
    version: () => version,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

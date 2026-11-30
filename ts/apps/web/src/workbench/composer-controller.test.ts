import { DateTime } from "effect";
import { describe, expect, it, vi } from "vite-plus/test";
import { AssetRef, QueuedRef, SessionRef, type SessionView } from "@pe/agent-contracts/pea-session";
import { createComposer } from "./composer-controller";

const ref = SessionRef.make("root");
const key = { session: ref };
const run = { thread: ref, turn: "running" };
const id = QueuedRef.make("queued");
const attachment = AssetRef.make("attachment");
const accepted = { ok: true, value: { session: ref } } as const;
const queued = { id, text: "queued text", attachments: [], context: {} };
type Deps = Parameters<typeof createComposer>[0];

function fixture(session: Partial<SessionView> = {}, overrides: Partial<Deps["agent"]> = {}) {
  let reading: SessionView = {
    ref,
    title: "Root",
    lineage: { root: ref },
    model: { provider: "codex", model: "test" },
    runs: [{ ref: run, phase: "running", startedAt: DateTime.makeUnsafe(0) }],
    delivery: { busy: true, steerBlocked: false, run },
    queueHeld: false,
    queue: [queued],
    items: [],
    children: [],
    background: [],
    ...session,
  };
  const cells = new Map<string, string>();
  const agent = {
    send: vi.fn<Deps["agent"]["send"]>().mockResolvedValue(accepted),
    setModel: vi.fn<Deps["agent"]["setModel"]>(),
    cancel: vi
      .fn<Deps["agent"]["cancel"]>()
      .mockResolvedValue({ ok: true, value: { stopped: [run] } }),
    editQueued: vi.fn<Deps["agent"]["editQueued"]>().mockResolvedValue({ ok: true, value: null }),
    promoteQueued: vi
      .fn<Deps["agent"]["promoteQueued"]>()
      .mockResolvedValue({ ok: true, value: null }),
    ...overrides,
  };
  const deps: Deps = {
    readSession: () => reading,
    agent,
    assets: { stage: async () => ({ ok: true, value: attachment }) },
    storage: {
      getItem: (id) => cells.get(id) ?? null,
      setItem: (id, value) => {
        cells.set(id, value);
      },
    },
    onCreated: () => {},
  };
  const controller = createComposer(deps);
  const dispatch = (intent: Parameters<typeof controller.dispatch>[0]["intent"]) =>
    controller.dispatch({ key, intent });
  const patch = (text: string) =>
    dispatch({
      kind: "patch",
      revision: controller.view(key, false).editor.revision,
      value: { text },
    });
  return {
    agent,
    controller,
    dispatch,
    patch,
    deps,
    read: (view: Partial<SessionView>) => {
      reading = { ...reading, ...view };
    },
    view: () => controller.view(key, false),
  };
}

describe("composer controller", () => {
  it("retries a lost send reply with the exact original payload and revision", async () => {
    const send = vi
      .fn<Deps["agent"]["send"]>()
      .mockRejectedValueOnce(new Error("Reply lost"))
      .mockResolvedValueOnce(accepted);
    const { deps, dispatch, patch, read, view } = fixture({}, { send });
    await patch("Keep working");
    const targets = [{ request: { kind: "document", key: "model-a" } }] as const;
    await dispatch({
      kind: "submit",
      alternate: true,
      context: { targets, workLinks: ["/fans/?work=original"] },
    });
    expect(view().error).toBe("Reply lost");
    const first = send.mock.calls[0]?.[0];
    expect(first).toMatchObject({ context: { targets, workLinks: ["/fans/?work=original"] } });

    read({ delivery: { busy: false } });
    const remounted = createComposer(deps);
    await remounted.dispatch({
      key,
      intent: {
        kind: "submit",
        alternate: false,
        context: {
          targets: [{ request: { kind: "document", key: "model-b" } }],
          workLinks: ["/fans/?work=another"],
        },
      },
    });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[0]).toEqual(first);
    expect(remounted.view(key, false).editor.text).toBe("");
  });

  it("names the busy run when steering is blocked", async () => {
    const delivery = { busy: true, steerBlocked: true, run } as const;
    const { agent, dispatch } = fixture({ delivery });
    await dispatch({ kind: "submit", alternate: false });
    expect(agent.cancel).toHaveBeenCalledWith({ session: ref, run });
  });

  it("queues a send while Stop settles", async () => {
    const stop = Promise.withResolvers<Awaited<ReturnType<Deps["agent"]["cancel"]>>>();
    const { agent, dispatch, patch, view } = fixture({}, { cancel: () => stop.promise });
    expect(view().primary).toBe("stop");
    const stopping = dispatch({ kind: "submit", alternate: false });
    await patch("next");
    expect(view().primary).toBe("queue");
    await dispatch({ kind: "submit", alternate: false });
    expect(agent.send).toHaveBeenCalledWith(
      expect.objectContaining({ mode: "queue", text: "next" }),
    );
    stop.resolve({ ok: true, value: { stopped: [run] } });
    await stopping;
  });

  it("keeps an edit when another client consumes the queue row", async () => {
    const edit = Promise.withResolvers<Awaited<ReturnType<Deps["agent"]["editQueued"]>>>();
    const { dispatch, patch, read, view } = fixture({}, { editQueued: () => edit.promise });
    await dispatch({ kind: "beginEdit", id });
    await patch("keep my changes");
    const saving = dispatch({ kind: "submit", alternate: false });
    read({ queue: [] });
    edit.resolve({ ok: false, refusal: "missing", detail: "Already consumed" });
    await saving;
    expect(view()).toMatchObject({ editing: id, consumed: true, error: "Already consumed" });
    await dispatch({ kind: "recoverEdit" });
    expect(view().editor.text).toBe("keep my changes");
    expect(view().editing).toBeUndefined();
  });

  it("saves an attachment-only edit and restores the separate normal draft", async () => {
    const { dispatch, patch, agent, view } = fixture({
      queue: [{ ...queued, text: "", attachments: [attachment] }],
    });
    await patch("normal draft");
    await dispatch({ kind: "beginEdit", id });
    expect(view()).toMatchObject({ primary: "save", disabled: false });
    await dispatch({ kind: "submit", alternate: false });
    expect(agent.editQueued).toHaveBeenCalledWith(
      expect.objectContaining({
        session: ref,
        id,
        text: "",
        attachments: [attachment],
      }),
    );
    expect(view().editor.text).toBe("normal draft");
  });

  it("keeps text typed while the host acknowledges an older revision", async () => {
    const send = Promise.withResolvers<typeof accepted>();
    const { dispatch, patch, view, deps } = fixture({}, { send: () => send.promise });
    await patch("first");
    const sending = dispatch({ kind: "submit", alternate: false });
    await patch("newer");
    send.resolve(accepted);
    await sending;
    expect(view().editor.text).toBe("newer");
    expect(createComposer(deps).view(key, false).editor.text).toBe("newer");
  });

  it("does not clear storage on a late outcome after the pane remounts", async () => {
    const send = Promise.withResolvers<typeof accepted>();
    const { dispatch, patch, deps } = fixture({}, { send: () => send.promise });
    await patch("first");
    const sending = dispatch({ kind: "submit", alternate: false });
    const remounted = createComposer(deps);
    const { revision } = remounted.view(key, false).editor;
    await remounted.dispatch({
      key,
      intent: { kind: "patch", revision, value: { text: "retained" } },
    });
    send.resolve(accepted);
    await sending;
    expect(createComposer(deps).view(key, false).editor.text).toBe("retained");
  });

  it("sends the rendered promotion destination and reports a stale outcome on the row", async () => {
    const promote = vi.fn<Deps["agent"]["promoteQueued"]>().mockResolvedValue({
      ok: false,
      refusal: "stale",
      detail: "Run changed",
    });
    const { dispatch, read, view } = fixture({}, { promoteQueued: promote });
    const to = view().promoteTo!;
    read({ delivery: { busy: true, steerBlocked: false, run: { ...run, turn: "replacement" } } });
    await dispatch({ kind: "promote", id, to });
    expect(promote).toHaveBeenCalledWith({ session: ref, id, to: { kind: "steer", run } });
    expect(view().rowError).toEqual({ id, detail: "Run changed" });
  });
});

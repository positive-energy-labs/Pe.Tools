import { LaneId } from "@pe/agent-contracts/pea-session";
import { DateTime } from "effect";
import { describe, expect, it, vi } from "vite-plus/test";
import { AssetRef, SessionRef, type SessionView } from "@pe/agent-contracts/pea-session";
import { createComposer } from "./composer-controller";

const ref = SessionRef.make("root");
const key = { session: ref };
const run = { thread: ref, turn: "running" };
const attachment = AssetRef.make("attachment");
const accepted = { ok: true, value: { session: ref } } as const;
const submit = { kind: "submit", delivery: { kind: "send" } } as const;
type Deps = Parameters<typeof createComposer>[0];

function fixture(session: Partial<SessionView> = {}, overrides: Partial<Deps["agent"]> = {}) {
  let reading: SessionView = {
    ref,
    title: "Root",
    environment: "fixture-env",
    lineage: { root: ref },
    model: { lane: { kind: "legacy", id: LaneId.make("codex"), engine: "codex" }, model: "test" },
    runs: [{ ref: run, ordinal: 1, phase: "running", startedAt: DateTime.makeUnsafe(0) }],
    delivery: { busy: false },
    items: [],
    children: [],
    background: [],
    queued: [],
    ...session,
  };
  const cells = new Map<string, string>();
  const agent = {
    send: vi.fn<Deps["agent"]["send"]>().mockResolvedValue(accepted),
    setModel: vi.fn<Deps["agent"]["setModel"]>(),
    cancel: vi
      .fn<Deps["agent"]["cancel"]>()
      .mockResolvedValue({ ok: true, value: { stopped: [run] } }),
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
      revision: controller.view(key).editor.revision,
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
    view: () => controller.view(key),
  };
}

describe("composer controller", () => {
  const fresh = { local: "new" };
  const pick = { lane: LaneId.make("codex-sub"), model: "gpt" };
  const carry = (f: ReturnType<typeof fixture>) =>
    f.dispatch({ kind: "carry", to: fresh, revision: f.view().editor.revision, model: pick });

  it("refuses a retired-chat carry while the source send is pending", async () => {
    let resolve!: (result: typeof accepted) => void;
    const send = vi
      .fn<Deps["agent"]["send"]>()
      .mockImplementationOnce(
        () =>
          new Promise((done) => {
            resolve = done;
          }),
      )
      .mockResolvedValue(accepted);
    const f = fixture({}, { send });
    await f.patch("Only send this once");
    const old = f.dispatch(submit);
    const carried = await f.dispatch({
      kind: "carry",
      to: fresh,
      revision: f.view().editor.revision,
      chooseSetup: true,
    });
    await f.controller.dispatch({ key: fresh, intent: { kind: "chooseModel", choice: pick } });
    await f.controller.dispatch({ key: fresh, intent: { ...submit, model: pick } });
    resolve(accepted);
    await old;
    expect(carried).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("a carried retired-setup draft clears the target's earlier pick and requires a new pick", async () => {
    const f = fixture();
    await f.patch("Carried text");
    await f.controller.dispatch({ key: fresh, intent: { kind: "chooseModel", choice: pick } });
    expect(
      await f.dispatch({
        kind: "carry",
        to: fresh,
        revision: f.view().editor.revision,
        chooseSetup: true,
      }),
    ).toBe(true);
    expect(f.controller.view(fresh).editor).toMatchObject({
      chooseSetup: true,
      text: "Carried text",
    });
    expect(f.controller.view(fresh).editor).not.toHaveProperty("model");
    await f.controller.dispatch({ key: fresh, intent: { ...submit, model: pick } });
    expect(f.agent.send).not.toHaveBeenCalled();
    await f.controller.dispatch({ key: fresh, intent: { kind: "chooseModel", choice: pick } });
    expect(f.controller.view(fresh).editor).toMatchObject({ model: pick, chooseSetup: false });
  });

  it.each([false, true])(
    "discards a previous-version draft (with submission: %s)",
    async (submitted) => {
      const f = fixture();
      const draft = { text: "Old draft", attachments: [], context: {} };
      f.deps.storage!.setItem(
        "pe.composer:session:root",
        JSON.stringify({
          normal: { ...draft, revision: "old" },
          ...(submitted && { submission: { ...draft, draftRevision: "old", session: ref } }),
        }),
      );
      expect(f.view()).toMatchObject({
        editor: { text: "" },
        pending: false,
        error: undefined,
        unconfirmed: undefined,
      });
      await f.patch("Fresh message");
      await f.dispatch(submit);
      expect(f.agent.send).toHaveBeenCalledWith(expect.objectContaining({ text: "Fresh message" }));
    },
  );

  it("shows an unconfirmed interrupt and keeps the same message identity for Queue", async () => {
    const send = vi
      .fn<Deps["agent"]["send"]>()
      .mockResolvedValueOnce({ ok: false, refusal: "unavailable", detail: "Reply lost" })
      .mockResolvedValueOnce(accepted);
    const f = fixture({ delivery: { busy: true, run, attempt: "attempt" } }, { send });
    const interrupt = { kind: "interrupt", run, attempt: "attempt" } as const;
    await f.patch("Next message");
    await f.dispatch({ kind: "submit", delivery: interrupt });
    expect(f.view().unconfirmed).toEqual(interrupt);
    const remounted = createComposer(f.deps);
    expect(remounted.view(key).unconfirmed).toEqual(interrupt);
    await remounted.dispatch({ key, intent: { kind: "submit", delivery: { kind: "queue" } } });
    expect(send.mock.calls[1]?.[0]).toMatchObject({
      delivery: { kind: "queue" },
      text: "Next message",
    });
    expect(send.mock.calls[1]?.[0].draftRevision).toBe(send.mock.calls[0]?.[0].draftRevision);
    expect(remounted.view(key).editor.text).toBe("");
  });

  it("a new chat takes the draft only once it is kept; refused storage leaves it here", async () => {
    const f = fixture();
    await f.patch("Only copy");
    const setItem = f.deps.storage!.setItem;
    f.deps.storage!.setItem = (id, value) => {
      if (id.endsWith(":local:new")) throw new Error("quota");
      setItem(id, value);
    };
    expect(await carry(f)).toBe(false);
    expect(f.view().editor.text).toBe("Only copy");
    expect(f.controller.view(fresh).editor).toMatchObject({ text: "" });
    expect(f.controller.view(fresh).editor.model).toBeUndefined();
    expect(f.view().error).toMatch(/stayed here/);

    f.deps.storage!.setItem = setItem;
    expect(await carry(f)).toBe(true);
    expect(f.view().editor.text).toBe("");
    expect(f.controller.view(fresh).editor).toMatchObject({ text: "Only copy", model: pick });
  });

  it("a new chat refuses the draft while its own send is still in flight", async () => {
    let answer!: (outcome: typeof accepted) => void;
    const f = fixture(
      {},
      { send: vi.fn<Deps["agent"]["send"]>(() => new Promise((done) => (answer = done))) },
    );
    await f.controller.dispatch({
      key: fresh,
      intent: {
        kind: "patch",
        revision: f.controller.view(fresh).editor.revision,
        value: { text: "First" },
      },
    });
    const sending = f.controller.dispatch({ key: fresh, intent: { ...submit, model: pick } });
    expect(f.controller.view(fresh).pending).toBe(true);
    await f.patch("Second thought");
    expect(await carry(f)).toBe(false);
    expect(f.view().editor.text).toBe("Second thought");
    answer(accepted);
    await sending;
    expect(f.controller.view(fresh).pending).toBe(false);
    expect(await carry(f)).toBe(true);
  });

  it("retries a lost send reply with the exact original payload and revision", async () => {
    const send = vi
      .fn<Deps["agent"]["send"]>()
      .mockRejectedValueOnce(new Error("Reply lost"))
      .mockResolvedValueOnce(accepted);
    const { deps, dispatch, patch, read, view } = fixture({}, { send });
    await patch("Keep working");
    const viewer = { path: "/fans", documentKey: "model-a" } as const;
    await dispatch({
      ...submit,
      context: { viewer, workLinks: ["/fans/?work=original"] },
    });
    expect(view().error).toBe("Reply lost");
    const first = send.mock.calls[0]?.[0];
    expect(first).toMatchObject({ context: { viewer, workLinks: ["/fans/?work=original"] } });

    read({ delivery: { busy: false } });
    const remounted = createComposer(deps);
    await remounted.dispatch({
      key,
      intent: {
        ...submit,
        context: {
          viewer: { path: "/ops", documentKey: "model-b" },
          workLinks: ["/fans/?work=another"],
        },
      },
    });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[0]).toEqual(first);
    expect(remounted.view(key).editor.text).toBe("");
  });

  it("offers interrupt with a draft and keeps the draft while Stop settles", async () => {
    const stop = Promise.withResolvers<Awaited<ReturnType<Deps["agent"]["cancel"]>>>();
    const cancel = vi.fn(() => stop.promise);
    const { agent, dispatch, patch, read, view } = fixture(
      { delivery: { busy: true, run, attempt: "attempt" } },
      { cancel },
    );
    await patch("next");
    await dispatch({ kind: "stage", files: [new File(["bytes"], "test.txt")] });
    expect(view().primary).toBe("interrupt");
    expect(agent.send).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();

    const stopping = dispatch({ kind: "stop", target: { run, attempt: "attempt" } });
    expect(cancel).toHaveBeenCalledWith({ session: ref, target: { run, attempt: "attempt" } });
    read({ delivery: { busy: false } });
    expect(view()).toMatchObject({ primary: "stop", disabled: true });
    await dispatch(submit);
    expect(agent.send).not.toHaveBeenCalled();
    expect(view().editor).toMatchObject({ text: "next", attachments: [{ ref: attachment }] });

    stop.resolve({ ok: true, value: { stopped: [run] } });
    await stopping;
    expect(view().primary).toBe("send");
    await dispatch(submit);
    expect(agent.send).toHaveBeenCalledWith(
      expect.objectContaining({ text: "next", attachments: [attachment] }),
    );
  });

  it("sends Stop for the observed run even when a successor appears before the click", async () => {
    const { agent, dispatch, read, view } = fixture({
      delivery: { busy: true, run, attempt: "attempt" },
    });
    const observed = view().stopRun!;
    read({ delivery: { busy: true, run, attempt: "successor" } });
    await dispatch({ kind: "stop", target: observed });
    expect(agent.cancel).toHaveBeenCalledWith({
      session: ref,
      target: { run, attempt: "attempt" },
    });
  });

  it("keeps text and attachments when a send races a busy reading", async () => {
    const send = vi.fn<Deps["agent"]["send"]>().mockResolvedValue({
      ok: false,
      refusal: "refused",
      detail: "Pea is still running",
    });
    const { dispatch, patch, view } = fixture({}, { send });
    await patch("keep this reply");
    await dispatch({ kind: "stage", files: [new File(["bytes"], "test.txt")] });
    await dispatch(submit);
    expect(view()).toMatchObject({
      editor: { text: "keep this reply", attachments: [{ ref: attachment, name: "test.txt" }] },
      error: "Pea is still running",
    });
  });

  it("keeps file names across reload and marks the specific unavailable attachment", async () => {
    const other = AssetRef.make("other");
    const send = vi
      .fn<Deps["agent"]["send"]>()
      .mockResolvedValueOnce({
        ok: false,
        refusal: "missing",
        detail: "Remove the unavailable files or add them again.",
        missingAttachments: [other],
      })
      .mockResolvedValueOnce(accepted);
    const f = fixture({}, { send });
    f.deps.assets.stage = async ({ name }) => ({
      ok: true,
      value: name === "available.txt" ? attachment : other,
    });
    await f.patch("Keep this draft");
    await f.dispatch({
      kind: "stage",
      files: [new File(["A"], "available.txt"), new File(["B"], "lost.txt")],
    });
    const reopened = createComposer(f.deps);
    const dispatch = (intent: Parameters<typeof reopened.dispatch>[0]["intent"]) =>
      reopened.dispatch({ key, intent });
    await dispatch(submit);
    const state = reopened.view(key);
    expect(state).toMatchObject({
      editor: {
        text: "Keep this draft",
        attachments: [
          { ref: attachment, name: "available.txt" },
          { ref: other, name: "lost.txt" },
        ],
      },
      missingAttachments: [other],
      error: "Add again or remove to send: lost.txt.",
    });
    await dispatch({
      kind: "patch",
      revision: state.editor.revision,
      value: { attachments: state.editor.attachments.filter(({ ref }) => ref !== other) },
    });
    await dispatch(submit);
    expect(send.mock.calls[1]?.[0]).toMatchObject({
      text: "Keep this draft",
      attachments: [attachment],
    });
    expect(reopened.view(key).editor.text).toBe("");
  });

  it("keeps text typed while the host acknowledges an older revision", async () => {
    const send = Promise.withResolvers<typeof accepted>();
    const { dispatch, patch, view, deps } = fixture({}, { send: () => send.promise });
    await patch("first");
    const sending = dispatch(submit);
    await patch("newer");
    send.resolve(accepted);
    await sending;
    expect(view().editor.text).toBe("newer");
    expect(createComposer(deps).view(key).editor.text).toBe("newer");
  });

  it("does not clear storage on a late outcome after the pane remounts", async () => {
    const send = Promise.withResolvers<typeof accepted>();
    const { dispatch, patch, deps } = fixture({}, { send: () => send.promise });
    await patch("first");
    const sending = dispatch(submit);
    const remounted = createComposer(deps);
    const { revision } = remounted.view(key).editor;
    await remounted.dispatch({
      key,
      intent: { kind: "patch", revision, value: { text: "retained" } },
    });
    send.resolve(accepted);
    await sending;
    expect(createComposer(deps).view(key).editor.text).toBe("retained");
  });
});

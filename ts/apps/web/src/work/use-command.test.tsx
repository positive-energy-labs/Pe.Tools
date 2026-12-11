// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { expect, test, vi } from "vite-plus/test";
import type { ActionAdmission } from "@pe/host-contracts/agent";
import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../../packages/host-contracts/tests/agent/document-fixture.ts";
import { useCommand } from "./use-command";

const target = { kind: "host" } as const;
const command = { key: "sheet.apply", plan: { key: "sheet.plan" } };
const preview = {
  previewOnly: true,
  derivedRequest: { sheets: 2 },
  seal: {
    caller: { kind: "human", via: "local" },
    requestHash: "recorded",
    work: null,
    documentMark: {
      key: fixtureDocumentKey("project:file:c:/jobs/a.rvt"),
      fence: fixtureFence({ openId: "open-1" }),
      observedSince: 1,
      changedAt: 10,
    },
    incarnation: null,
    dependencies: "recorded",
  },
};

/** A submit door answering each admission with the receipt fields the hook reads. */
function mount(answer: (admission: ActionAdmission) => object) {
  const submit = vi.fn(async (admission: ActionAdmission) => ({
    id: admission.id,
    ...answer(admission),
  }));
  const hook = renderHook(() => useCommand(submit as never));
  return { submit, command: () => hook.result.current };
}

test("run sends a direct command and reports its result", async () => {
  const { submit, command: hook } = mount(() => ({ state: "succeeded", result: { opened: 3 } }));
  let outcome: unknown;
  await act(async () => void (outcome = await hook().run({ key: "view.open" }, target, { id: 7 })));
  const { id } = submit.mock.calls[0]![0];
  expect(submit).toHaveBeenCalledWith({ id, key: "view.open", target, input: { id: 7 } });
  expect(outcome).toEqual({ kind: "done", id, result: { opened: 3 } });
  expect(hook()).toMatchObject({ pending: false, review: null, outcome });
});

test("a command answered outside the journal is done with the answer", async () => {
  const submit = vi.fn(async () => ({ state: "answered" as const, result: { value: 9 } }));
  const hook = renderHook(() => useCommand(submit));
  let outcome: unknown;
  await act(
    async () => void (outcome = await hook.result.current.run({ key: "ops.read" }, target)),
  );
  const { id } = (submit.mock.calls[0] as unknown as [{ id: string }])[0];
  expect(outcome).toEqual({ kind: "done", id, result: { value: 9 } });
});

test("plan keeps the host's preview, and apply sends exactly the input that was reviewed", async () => {
  const { submit, command: hook } = mount(({ key }) => ({
    state: "succeeded",
    result: key === "sheet.plan" ? preview : { written: 2 },
  }));
  const input = { work: { key: "sheets", revision: 4 } };
  await act(async () => void (await hook().plan(command, target, input)));
  expect(submit.mock.calls[0]![0]).toMatchObject({ key: "sheet.plan", target, input });
  expect(hook()).toMatchObject({ pending: false, outcome: null });
  expect(hook().review).toMatchObject({
    command,
    target,
    input,
    preview: { derivedRequest: { sheets: 2 } },
  });

  let outcome: unknown;
  await act(async () => void (outcome = await hook().apply()));
  expect(submit.mock.calls[1]![0]).toMatchObject({ key: "sheet.apply", target, input });
  expect(outcome).toMatchObject({ kind: "done", result: { written: 2 } });
  expect(hook().review).toBeNull();
  // A review applies once: a second press has nothing planned.
  await expect(hook().apply()).rejects.toThrow("Nothing is planned");
});

test("a command the host holds for the person reports the host's notice, not a failure", async () => {
  const notice = "Synchronize waits for you in Revit";
  const { command: hook } = mount(() => ({
    state: "failed",
    error: notice,
    refusal: { kind: "held", message: notice },
  }));
  let outcome: unknown;
  await act(async () => void (outcome = await hook().run({ key: "document.sync" }, target)));
  expect(outcome).toMatchObject({ kind: "held", notice });
  expect(hook().outcome).toMatchObject({ kind: "held", notice });
});

test("a refused admission, a failed run and a detached wait are each told apart", async () => {
  const refused = mount(() => {
    throw Error("Action 'x' refused. Open a document first.");
  });
  await act(async () => void (await refused.command().plan(command, target)));
  expect(refused.command()).toMatchObject({
    review: null,
    outcome: { kind: "failed", error: "Action 'x' refused. Open a document first." },
  });

  const failed = mount(() => ({ state: "failed", error: "Revit closed the transaction" }));
  await act(async () => void (await failed.command().run(command, target)));
  expect(failed.command().outcome).toMatchObject({
    kind: "failed",
    error: "Revit closed the transaction",
  });

  const detached = mount(() => ({ state: "detached" }));
  await act(async () => void (await detached.command().run(command, target)));
  expect(detached.command().outcome).toMatchObject({ kind: "detached" });
});

test("one command at a time; dismiss drops a review; a command without a plan is not planned", async () => {
  let finish!: (row: object) => void;
  const submit = vi.fn(
    (admission: ActionAdmission) =>
      new Promise((resolve) => (finish = (row) => resolve({ id: admission.id, ...row }))),
  );
  const hook = renderHook(() => useCommand(submit as never));
  let first!: Promise<unknown>;
  act(() => void (first = hook.result.current.plan(command, target)));
  expect(hook.result.current.pending).toBe(true);
  await expect(hook.result.current.run(command, target)).rejects.toThrow("Command already pending");
  await act(async () => {
    finish({ state: "succeeded", result: preview });
    await first;
  });
  expect(hook.result.current.review).not.toBeNull();
  act(() => hook.result.current.dismiss());
  expect(hook.result.current.review).toBeNull();
  await expect(hook.result.current.apply()).rejects.toThrow("Nothing is planned");
  await expect(hook.result.current.plan({ key: "view.open" }, target)).rejects.toThrow(
    "has no plan",
  );
});

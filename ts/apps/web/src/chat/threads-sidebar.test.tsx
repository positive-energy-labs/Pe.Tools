// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { DateTime } from "effect";
import { SessionRef, type SessionRow } from "@pe/agent-contracts/pea-session";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { SessionList } from "./threads-sidebar";
import { peClient } from "#/host/pe-client";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
const row = (title: string, options: Partial<SessionRow> = {}): SessionRow => {
  const ref = SessionRef.make(title);
  return {
    ref,
    root: ref,
    title,
    phase: "idle",
    unread: false,
    archived: false,
    pinned: false,
    shelf: "active",
    autoSettle: true,
    kind: "thread",
    updatedAt: DateTime.makeUnsafe(0),
    ...options,
  };
};

test("session shelves and search use host row state, and picking addresses the session identity", () => {
  const active = row("Office review", { phase: "running" });
  const onPick = vi.fn();
  render(
    <SessionList
      rows={[
        row("Old office", { archived: true }),
        row("Review notes", { shelf: "settled" }),
        row("Tomorrow's work", { shelf: "snoozed" }),
        active,
        row("Pinned office", { pinned: true }),
      ]}
      onPick={onPick}
    />,
  );
  expect(screen.getAllByRole("option").map((item) => item.textContent)).toEqual([
    expect.stringContaining("Pinned office"),
    expect.stringContaining("Office review"),
    expect.stringContaining("Tomorrow's work"),
    expect.stringContaining("Review notes"),
    expect.stringContaining("Old office"),
  ]);
  const search = screen.getByRole("combobox", { name: /search threads/i });
  fireEvent.change(search, { target: { value: "office" } });
  expect(screen.queryByRole("option", { name: /Review notes/ })).toBeNull();
  fireEvent.click(screen.getByRole("option", { name: /Office review/ }));
  expect(onPick).toHaveBeenCalledWith(active.ref);
});

test("subagents and delegated children stay out of the roster and its search while forks remain", () => {
  const parent = row("Project");
  const lineage = { root: parent.ref, parent: parent.ref };
  render(
    <SessionList
      rows={[
        parent,
        row("Project subagent", { ...lineage, kind: "subagent" }),
        row("Project delegate", { ...lineage, kind: "delegated" }),
        row("Project fork", { ...lineage, kind: "fork" }),
        row("Project stand-alone delegate", { kind: "delegated" }),
      ]}
      selected={SessionRef.make("Project subagent")}
      onPick={vi.fn()}
    />,
  );
  const titles = () => screen.getAllByRole("option").map((item) => item.textContent);
  const expected = [
    // The parent row: its title then its age, no status word.
    expect.stringMatching(/^Project\d+d$/),
    expect.stringContaining("Project fork"),
    expect.stringContaining("Project stand-alone delegate"),
  ];
  expect(titles()).toEqual(expected);
  fireEvent.change(screen.getByRole("combobox", { name: /search threads/i }), {
    target: { value: "Project" },
  });
  expect(titles()).toEqual(expected);
});

test("the context menu uses the feed, dispatches snooze and rename, and restores archive rows", async () => {
  const session = row("Office");
  const call = vi.spyOn(peClient, "call").mockResolvedValue({ ok: true, value: null });
  const onPick = vi.fn();
  const list = (current: SessionRow) => (
    <SessionList rows={[current]} onPick={onPick} canOrganize />
  );
  const { rerender } = render(list(session));
  const menu = async () =>
    within(await screen.findByRole("listbox", { name: "Actions for Office" }));

  fireEvent.contextMenu(screen.getByRole("option", { name: /Office/ }));
  const actions = await menu();
  expect(actions.getAllByRole("option").map((item) => item.textContent)).toEqual([
    "Pin",
    "Settle",
    "Snooze",
    "Rename",
    "Regenerate title",
    "Turn off auto-settle",
    "Export",
    "Archive",
  ]);
  fireEvent.click(actions.getByRole("option", { name: "Snooze" }));
  fireEvent.click(await actions.findByRole("option", { name: /In 1 hour/ }));
  expect(call).toHaveBeenLastCalledWith("agent-session.organize", {
    body: { session: session.ref, act: { kind: "snooze", until: expect.any(String) } },
  });
  await waitFor(() =>
    expect(screen.queryByRole("listbox", { name: "Actions for Office" })).toBeNull(),
  );
  expect(screen.queryByText("Snoozed")).toBeNull();

  rerender(list({ ...session, shelf: "snoozed", pinned: true, autoSettle: false }));
  fireEvent.click(screen.getByRole("button", { name: "Actions for Office" }));
  const snoozed = await menu();
  expect(snoozed.getByRole("option", { name: "Unpin" })).toBeTruthy();
  expect(snoozed.getByRole("option", { name: "Unsnooze" })).toBeTruthy();
  expect(snoozed.getByRole("option", { name: "Follow auto-settle settings" })).toBeTruthy();
  fireEvent.click(snoozed.getByRole("option", { name: "Rename" }));
  const editor = within(await screen.findByRole("dialog", { name: "Rename thread" }));
  fireEvent.change(editor.getByRole("textbox", { name: "Title" }), {
    target: { value: "Office review" },
  });
  fireEvent.click(editor.getByRole("button", { name: "Rename" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(call).toHaveBeenLastCalledWith("agent-session.organize", {
    body: { session: session.ref, act: { kind: "rename", title: "Office review" } },
  });

  rerender(list({ ...session, archived: true }));
  fireEvent.click(screen.getByRole("button", { name: "Actions for Office" }));
  const archived = await menu();
  expect(archived.getAllByRole("option").map((item) => item.textContent)).toEqual([
    "Export",
    "Restore",
  ]);
  fireEvent.click(archived.getByRole("option", { name: "Restore" }));
  await waitFor(() =>
    expect(call).toHaveBeenLastCalledWith("agent-session.organize", {
      body: { session: session.ref, act: { kind: "restore" } },
    }),
  );
  expect(onPick).not.toHaveBeenCalled();
});

test("Export downloads the JSON attachment from the host", async () => {
  const session = row("Office");
  const response = vi.spyOn(peClient, "response").mockResolvedValue(
    new Response("{}", {
      headers: {
        "content-type": "application/json",
        "content-disposition": 'attachment; filename="session-example.json"',
      },
    }),
  );
  const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:session");
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const click = vi
    .spyOn(HTMLAnchorElement.prototype, "click")
    .mockImplementation(function (this: HTMLAnchorElement) {
      expect(this.download).toBe("session-example.json");
      expect(this.href).toBe("blob:session");
    });
  render(<SessionList rows={[session]} onPick={() => {}} canOrganize />);
  fireEvent.click(screen.getByRole("button", { name: "Actions for Office" }));
  fireEvent.click(await screen.findByRole("option", { name: "Export" }));
  await waitFor(() => expect(revoke).toHaveBeenCalledWith("blob:session"));
  expect(response).toHaveBeenCalledWith("thread.export", { params: { id: session.ref } });
  expect(create).toHaveBeenCalledOnce();
  expect(click).toHaveBeenCalledOnce();
});

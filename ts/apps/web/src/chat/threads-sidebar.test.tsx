// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { DateTime } from "effect";
import { SessionRef, type SessionRow } from "@pe/agent-contracts/pea-session";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { SessionList } from "./threads-sidebar";

afterEach(cleanup);
const row = (title: string, phase: SessionRow["phase"], archived = false): SessionRow => {
  const ref = SessionRef.make(title);
  return {
    ref,
    root: ref,
    title,
    phase,
    archived,
    kind: "thread",
    updatedAt: DateTime.makeUnsafe(0),
  };
};

test("session shelves and search use host row state, and picking addresses the session identity", () => {
  const active = row("Office ducts", "running");
  const onPick = vi.fn();
  render(
    <SessionList
      rows={[active, row("Review notes", "idle"), row("Old office", "idle", true)]}
      onPick={onPick}
    />,
  );
  expect(screen.getByText("Attention")).toBeTruthy();
  expect(screen.getByText("Conversations")).toBeTruthy();
  expect(screen.getByText("Archived")).toBeTruthy();
  const search = screen.getByRole("combobox", { name: /search threads/i });
  fireEvent.change(search, { target: { value: "ducts" } });
  expect(screen.queryByRole("option", { name: /Review notes/ })).toBeNull();
  fireEvent.click(screen.getByRole("option", { name: /Office ducts/ }));
  expect(onPick).toHaveBeenCalledWith(active.ref);
});

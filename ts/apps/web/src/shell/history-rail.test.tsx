// @vitest-environment jsdom
import { withTestHistory } from "#/shell/route-address.test-support";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { documentKeySchema } from "@pe/agent-contracts";
import { RecordedPoints } from "./history-rail";
import { historyRequest } from "./history";

vi.mock("./history", async (load) => ({
  ...(await load<typeof import("./history")>()),
  historyRequest: vi.fn(),
}));

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

test.each(["newer failure", "newer success"] as const)("History retains the %s", async (winner) => {
  const older = Promise.withResolvers<unknown>();
  const newer = Promise.withResolvers<unknown>();
  vi.mocked(historyRequest).mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
  render(
    <RecordedPoints
      document={documentKeySchema.parse("project:file:c:/model.rvt")}
      route="note"
      compare={false}
      address={withTestHistory()}
    />,
  );
  act(() => window.dispatchEvent(new Event("pe:history-change")));
  const list = { points: [], unavailable: [], problem: null };
  await act(async () => {
    if (winner === "newer failure") newer.reject(Error("newer read failed"));
    else newer.resolve({ ...list, problem: "newer reading" });
  });
  await act(async () => {
    if (winner === "newer failure") older.resolve(list);
    else older.reject(Error("older read failed"));
  });
  expect(screen.getByRole("status").textContent).toMatch(
    winner === "newer failure" ? /newer read failed/ : /newer reading/,
  );
});

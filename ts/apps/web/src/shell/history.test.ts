import { expect, test, vi } from "vite-plus/test";
import { hostFetch } from "@pe/web-kernel/host/runtime";
import { HistoryUnavailableError, historyRequest, isHistoryDisabled } from "#/work/history";

vi.mock("@pe/web-kernel/host/runtime", () => ({ hostFetch: vi.fn() }));

test("only the missing History owner disables History for the tab", async () => {
  const refuse = (message: string) =>
    vi
      .mocked(hostFetch)
      .mockResolvedValueOnce(
        Response.json({ problem: "history.unavailable", message }, { status: 409 }),
      );

  refuse("No published Values for this document");
  await expect(historyRequest("", { kind: "captured" })).rejects.toThrow(
    "No published Values for this document",
  );
  expect(isHistoryDisabled()).toBe(false);

  refuse("History storage is unavailable");
  await expect(historyRequest("?document=example")).rejects.toBeInstanceOf(HistoryUnavailableError);
  expect(isHistoryDisabled()).toBe(true);

  refuse("History storage is unavailable");
  await expect(historyRequest("?at=point")).rejects.toThrow("History storage is unavailable");
});

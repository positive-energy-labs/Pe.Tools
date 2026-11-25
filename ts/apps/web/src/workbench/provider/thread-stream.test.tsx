// @vitest-environment jsdom
import { emptyChatState } from "@pe/agent-contracts/chat-state";
import { RegistryContext } from "@effect/atom-react";
import { render, waitFor } from "@testing-library/react";
import { expect, test, vi } from "vite-plus/test";
import { appAtomRegistry } from "#/shell/owner";
import { useThreadStream } from "./thread-stream";

const { body, stream } = vi.hoisted(() => ({
  body: vi.fn(),
  stream: vi.fn(() => () => {}),
}));
vi.mock("./harness-client", () => ({
  harnessClient: () => ({ body }),
  streamThread: stream,
}));

test("the thread follow resumes after a skipped trailing event", async () => {
  body.mockResolvedValue({
    ...emptyChatState(),
    id: "reopened",
    cursor: 12,
    lastSeq: 2,
    events: [{ kind: "title_changed", title: "Kept", at: "2026-11-25T00:00:00Z", seq: 1 }],
  });
  const readings = { onResync: () => () => {} };
  function Thread() {
    useThreadStream({ origin: "http://host", threadId: "reopened", readings });
    return null;
  }
  render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <Thread />
    </RegistryContext.Provider>,
  );
  await waitFor(() =>
    expect(stream).toHaveBeenCalledWith(expect.objectContaining({ cursor: 12, lastSeq: 2 })),
  );
});

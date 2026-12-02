import { expect, it } from "vite-plus/test";
import { pagePublicationOf } from "../src/engine/view.ts";

const sha = "a".repeat(64);
const published = JSON.stringify({
  ok: true,
  kind: "page",
  key: "page:@pages/flow",
  slug: "flow",
  title: "Flow",
  openUrl: "http://127.0.0.1:5180/pages/flow/",
  capture: {
    mimeType: "image/png",
    url: `http://127.0.0.1:5180/captures/${sha}.png`,
    sha256: sha,
    width: 1000,
    height: 600,
  },
});
const refused = JSON.stringify({
  ok: false,
  kind: "page",
  slug: "flow",
  title: "Flow",
  phase: "capture",
  error: "boom",
});
const text = (value: string) => [{ type: "text", text: value }];

it("reads a publication from its own tool result in each shape the engine stores", () => {
  const expected = {
    state: "published",
    key: "page:@pages/flow",
    capture: { sha256: sha, width: 1000, height: 600 },
  };
  // Codex content blocks with the PNG beside the text (Andrea's 0.7.36 row), and MCP's wrapper.
  expect(
    pagePublicationOf("done", [
      ...text(published),
      { type: "image", data: "cG5n", mimeType: "image/png" },
    ]),
  ).toEqual(expected);
  expect(pagePublicationOf("done", { content: text(published), structuredContent: null })).toEqual(
    expected,
  );
  expect(pagePublicationOf("running", undefined)).toEqual({ state: "publishing" });
  // A refusal is the failure the publisher reported, wherever the engine put it.
  for (const output of [text(refused), { error: "tool failed", result: text(refused) }, refused])
    expect(pagePublicationOf("failed", output)).toEqual({
      state: "failed",
      phase: "capture",
      reason: "boom",
    });
  // One the publisher never reported keeps the engine's words and claims no phase.
  expect(pagePublicationOf("failed", { error: "Input validation error: slug" })).toEqual({
    state: "failed",
    reason: "Input validation error: slug",
  });
  // A completed call whose text is not a publication never claims a Page.
  expect(pagePublicationOf("done", text("not json")).state).toBe("failed");
});

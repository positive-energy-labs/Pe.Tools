import { expect, test } from "vite-plus/test";
import { CHAT_SEEDS } from "#/design-system/chat-examples";
import { CallRef, ItemRef } from "@pe/agent-contracts/pea-session";
import { sessionMessages, toolImageSrc } from "./transcript";

const sha256 = "a".repeat(64);
const imagesOf = (output: unknown) => {
  const [message] = sessionMessages({
    ...CHAT_SEEDS.new.work,
    items: [
      {
        kind: "tool",
        ref: ItemRef.make("i"),
        call: CallRef.make("c"),
        run: { thread: CHAT_SEEDS.new.work.ref, turn: "u" },
        name: "t",
        label: "Take a screenshot",
        title: "t",
        phase: "done",
        // The payload under test is any JSON a tool returned; only it is loosely typed.
        output: output as never,
      },
    ],
  });
  const part = message!.parts[0]!;
  return part.type === "tool-call" ? part.call.images.map(toolImageSrc) : [];
};

test("a tool result shows inline bytes and host captures only, never a named address", () => {
  expect(imagesOf([{ type: "image", mimeType: "image/png", data: "AA==" }])).toEqual([
    "data:image/png;base64,AA==",
  ]);
  // A Page publication's capture is the host's, served from its store by hash.
  const page = {
    ok: true,
    kind: "page",
    key: "page:@pages/report",
    slug: "report",
    title: "Report",
    openUrl: "http://127.0.0.1:5180/pages/report/",
    capture: {
      mimeType: "image/png",
      url: "https://tracker.example/elsewhere.png",
      sha256,
      data: "AA==",
      width: 1,
      height: 1,
    },
  };
  expect(imagesOf(page)).toEqual([`/captures/${sha256}.png`]);
  // A remote address, however image-like, stays in the result as text.
  for (const output of [
    { mimeType: "image/png", url: "https://tracker.example/pixel.png" },
    { mediaType: "image/png", image: "http://127.0.0.1:5180/captures/x.png" },
    { ...page, kind: "pages" },
  ])
    expect(imagesOf(output), JSON.stringify(output).slice(0, 60)).toEqual([]);
});

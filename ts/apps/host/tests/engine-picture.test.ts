import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Schema } from "effect";
import { Item, PICTURE_MAX_BYTES } from "@pe/agent-contracts/pea-session";
import { expect, test } from "vite-plus/test";
import { pictureReader } from "../src/engine/picture.ts";
import { ThreadView } from "../src/engine/view.ts";
import { Projection, TurnItem } from "../src/engine/wire.ts";
import { settle } from "./effect-test.ts";

const root = new URL("./fixtures/t3-engine/v0.1.13.ndjson", import.meta.url);
const fixture = () => {
  const frame = readFileSync(root, "utf8")
    .trim()
    .split("\n")
    .flatMap((line) => JSON.parse(line).values)
    .findLast(({ kind, projection }) => kind === "snapshot" && projection?.runs.length);
  return Schema.decodeUnknownSync(Projection)(frame.projection);
};
const html = '<!doctype html><div id="picture">Static explainer</div>';
test("T3 html_render publishes the stored HTML on updates and transcript reloads", async () => {
  const baseDir = mkdtempSync(join(tmpdir(), "pe-engine-picture-"));
  try {
    const directory = join(baseDir, "userdata", "attachments");
    mkdirSync(directory, { recursive: true });
    const projection = fixture();
    const attachmentId = `${projection.thread.id}-5bdf87f7-cd6f-4d28-a30f-3c9ac7ebb699-html`;
    const output = { htmlRender: { attachmentId, title: "Duct layout", height: 123 } };
    writeFileSync(join(directory, `${attachmentId}.html`), html);
    const readPicture = pictureReader(baseDir);
    const item = {
      id: "render-call",
      ordinal: 31,
      threadId: projection.thread.id,
      runId: projection.runs[0]!.id,
      type: "dynamic_tool",
      status: "running",
      title: "Show a picture",
      nativeItemRef: null,
      toolName: "t3-code.html_render",
      input: { path: "a-path-the-host-must-not-read.html" },
    };
    const view = new ThreadView(projection, readPicture);
    const update = (payload: unknown) =>
      settle(view.apply({ type: "turn-item.updated", threadId: item.threadId, payload }));

    expect(await update(item)).toMatchObject({ kind: "item", item: { kind: "tool" } });
    const complete = { ...item, status: "completed", output };
    const changed = await update(complete);
    const expected = {
      kind: "picture",
      ref: item.id,
      run: { turn: item.runId, thread: item.threadId },
      title: "Duct layout",
      picture: { status: "ready", html, height: 123 },
    };
    expect(changed).toMatchObject({ kind: "item", item: expected });
    const reloaded = new ThreadView(
      {
        ...projection,
        visibleTurnItems: [
          ...projection.visibleTurnItems,
          { position: 31, visibility: "local", item: Schema.decodeUnknownSync(TurnItem)(complete) },
        ],
      },
      readPicture,
    )
      .snapshot(null)
      .items.find(({ ref }) => ref === item.id);
    expect(Schema.encodeSync(Item)(reloaded!)).toEqual(expected);

    for (const payload of [
      { structuredContent: output, content: [] },
      {
        content: [
          { type: "text", text: "{}" },
          { type: "text", text: JSON.stringify(output) },
        ],
      },
    ]) {
      expect(await update({ ...complete, output: payload })).toMatchObject({ item: expected });
    }
    expect(readPicture("another-thread", output)).toMatchObject({
      picture: { status: "unavailable" },
    });

    // A same-named tool from another server cannot make a picture.
    expect(await update({ ...complete, toolName: "other.html_render" })).toMatchObject({
      kind: "item",
      item: { kind: "tool" },
    });
    expect(await update({ ...complete, status: "failed" })).toMatchObject({
      kind: "item",
      item: { kind: "picture", picture: { status: "unavailable" } },
    });

    writeFileSync(join(directory, `${attachmentId}.html`), "x".repeat(PICTURE_MAX_BYTES + 1));
    expect(await update(complete)).toMatchObject({
      kind: "item",
      item: { kind: "picture", picture: { status: "too-large" } },
    });
    expect(
      readPicture(item.threadId, {
        htmlRender: { ...output.htmlRender, attachmentId: "../wrong" },
      }),
    ).toMatchObject({ picture: { status: "unavailable" } });
  } finally {
    rmSync(baseDir, { recursive: true });
  }
});

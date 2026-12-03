import { closeSync, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { Schema } from "effect";
import {
  PICTURE_MAX_BYTES,
  PICTURE_MAX_HEIGHT,
  PICTURE_MIN_HEIGHT,
  type Picture,
} from "@pe/agent-contracts/pea-session";

// T3 stores html_render documents separately from the result, in userdata/attachments.
// Its HTML IDs are a safe thread segment, a UUID and the -html suffix.
const htmlId = /^([a-z0-9_-]{1,80})-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}-html$/;
const threadSegment = (thread: string) => {
  const segment = thread
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 80)
    .replace(/[-_]+$/g, "");
  return segment === "pending" ? "_pending" : segment;
};
const reference = Schema.Struct({
  htmlRender: Schema.Struct({
    attachmentId: Schema.String,
    title: Schema.String,
    height: Schema.Number,
  }),
});
const decodeReference = Schema.decodeUnknownOption(reference);
const isRecord = Schema.is(Schema.Record(Schema.String, Schema.Unknown));

function structuredReference(output: unknown) {
  if (!isRecord(output) || output.isError === true || output.is_error === true) return;
  const decoded = decodeReference(output.structuredContent ?? output);
  if (decoded._tag === "Some") return decoded.value.htmlRender;
}

// T3's successful dynamic-tool output is either structured MCP data or text content blocks.
function readReference(output: unknown) {
  if (isRecord(output) && (output.isError === true || output.is_error === true)) return;
  const direct = structuredReference(output);
  if (direct) return direct;
  const value = isRecord(output) ? output.content : output;
  const blocks: readonly unknown[] = Array.isArray(value) ? value : [value];
  for (const block of blocks.slice(0, 8)) {
    const text = isRecord(block) && block.type === "text" ? block.text : block;
    if (typeof text !== "string" || text.length > 8192) continue;
    try {
      const parsed = structuredReference(JSON.parse(text));
      if (parsed) return parsed;
    } catch {
      // A tool can include a plain text message alongside its JSON result.
    }
  }
}

export type ReadPicture = (thread: string, output: unknown) => { title: string; picture: Picture };
export const unavailablePicture = { title: "Picture", picture: { status: "unavailable" } } as const;

export function pictureReader(baseDir: string): ReadPicture {
  const directory = join(baseDir, "userdata", "attachments");
  return (thread, output) => {
    const parsed = readReference(output);
    if (!parsed || htmlId.exec(parsed.attachmentId)?.[1] !== threadSegment(thread))
      return unavailablePicture;
    const { attachmentId, title, height } = parsed;
    const label = title.trim().slice(0, 120) || unavailablePicture.title;
    const file = join(directory, `${attachmentId}.html`);
    let fd: number | undefined;
    try {
      const info = lstatSync(file, { bigint: true });
      if (!info.isFile()) return { ...unavailablePicture, title: label };
      if (info.size > PICTURE_MAX_BYTES) return { title: label, picture: { status: "too-large" } };
      fd = openSync(file, "r");
      const opened = fstatSync(fd, { bigint: true });
      if (info.dev !== opened.dev || info.ino !== opened.ino || !opened.isFile())
        return { ...unavailablePicture, title: label };
      // Bound the actual read as well as the stat. Never project partial HTML into a session.
      if (opened.size > PICTURE_MAX_BYTES)
        return { title: label, picture: { status: "too-large" } };
      const bytes = Buffer.alloc(Number(opened.size) + 1);
      let size = 0;
      while (size < bytes.length) {
        const count = readSync(fd, bytes, size, bytes.length - size, null);
        if (!count) break;
        size += count;
      }
      if (size !== Number(opened.size)) return { ...unavailablePicture, title: label };
      const html = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size));
      if (!html.trim()) return { ...unavailablePicture, title: label };
      return {
        title: label,
        picture: {
          status: "ready",
          html,
          height: Math.min(PICTURE_MAX_HEIGHT, Math.max(PICTURE_MIN_HEIGHT, Math.round(height))),
        },
      };
    } catch {
      return { ...unavailablePicture, title: label };
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  };
}

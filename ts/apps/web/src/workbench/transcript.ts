import { captureUrl, type Mention } from "@pe/agent-contracts";
import { pagePublicationResultSchema } from "@pe/host-contracts/pe-api";
import {
  PE_TOOL_SERVER,
  type Item,
  type PageRecord,
  type Picture,
  type RunRef,
  type SessionView,
} from "@pe/agent-contracts/pea-session";
import { DateTime, Schema } from "effect";

type ToolOutcome = { result?: unknown } & (
  | { status: "in_progress" }
  | { status: "completed" }
  | { status: "failed"; error: string }
  /** A cancel stopped it mid-run: not a failure. */
  | { status: "cancelled" }
);

declare const shownText: unique symbol;
/** Text a person reads on a tool row, already capped. Only the two constructors below make it, each
 *  at its one fixed cap, so an uncapped raw title, command or path cannot reach a label or caption. */
export type Shown = string & { readonly [shownText]: true };
/** The one check that makes text Shown: it is within the longest cap. */
const within = (text: string): text is Shown => text.length <= 120;
const cap = (text: string, max: number): Shown => {
  const shown = text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
  if (!within(shown)) throw Error(`Tool text over its ${max}-character cap`);
  return shown;
};
export const toolLabel = (text: string) => cap(text, 60);
export const toolCaption = (text: string) => cap(text, 120);

export type ToolCall = {
  id: string;
  /** The server that offered it; absent for the engine's own kinds. */
  server?: string;
  /** The tool's own name (`pe_do`, `diagram`); `peTool` compares it with the server. */
  name: string;
  /** What a person reads, from the host's one tool mapping. */
  label: Shown;
  args: unknown;
  run?: RunRef;
  target?: string;
  /** Display caption from the session item. */
  caption?: Shown;
  parentMessageId?: string;
  /** Images the call produced so far. */
  images: ToolImage[];
} & ToolOutcome;

/** Pe's own tool name for a call Pe's server answered; null for any other server's call. */
export const peTool = (call: Pick<ToolCall, "server" | "name">) =>
  call.server === PE_TOOL_SERVER ? call.name : null;
/**
 * An image a tool result may show, by where it came from, never by how its address looks: bytes the
 * result carried inline, or a capture the host issued for a published Page (its store serves it
 * by hash). Any other address a result names is text or a link, through `linkTarget`.
 */
export type ToolImage =
  | { kind: "bytes"; mime: string; base64: string }
  | { kind: "capture"; sha256: string };
export const toolImageSrc = (image: ToolImage) =>
  image.kind === "bytes" ? `data:${image.mime};base64,${image.base64}` : captureUrl(image.sha256);

export type ChatPart =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "plan"; steps: Extract<Item, { kind: "plan" }>["steps"] }
  | { type: "file"; name: string; mimeType: string; size: number; data?: string }
  | { type: "tool-call"; call: ToolCall }
  | { type: "picture"; title: string; picture: Picture }
  /** The Page publication a tool call made, as the host's action journal holds it. */
  | { type: "page"; page: PageRecord };

/** One row of the chat transcript. `system` is a quiet line the host wrote, never a speaker. */
export interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "system";
  parts: ChatPart[];
  createdAt?: Date;
  /** A user turn's `@` mentions, as the prompt event recorded what Pea received. */
  mentions?: readonly Mention[];
  /** A user turn's document, as its prompt event named it (the label), when one was bound. */
  target?: string;
  /** An assistant row's turn: the key the host pins its element names under. */
  turnId?: string;
  /** The assistant row the run is producing now; its last part is the one still moving. */
  running: boolean;
  attachmentCount?: number;
}

/** The transcript and rail share one presentation projection of the session reading. */
export function sessionMessages(session: SessionView | undefined): ChatMessage[] {
  if (!session) return [];
  const runs = new Map(session.runs.map((run) => [run.ref.turn, run]));
  return session.items.flatMap((item) => {
    const run = item.run ? runs.get(item.run.turn) : undefined;
    const message: ChatMessage = {
      id: item.ref,
      role: item.kind === "user" ? "user" : item.kind === "notice" ? "system" : "assistant",
      parts: itemParts(item),
      createdAt:
        item.kind === "user" && run?.startedAt ? DateTime.toDate(run.startedAt) : undefined,
      turnId: item.run?.turn,
      running: run?.phase === "starting" || run?.phase === "running" || run?.phase === "waiting",
      ...(item.kind === "user" && {
        mentions: item.context.mentions,
        attachmentCount: item.attachments.length,
      }),
    };
    // A Page publication's card is its own row, right after the call that made it.
    if (item.kind !== "tool" || !item.page) return [message];
    const card: ChatMessage = {
      id: `page:${item.ref}`,
      role: "assistant",
      parts: [{ type: "page", page: item.page }],
      turnId: item.run.turn,
      running: false,
    };
    return [message, card];
  });
}

function itemParts(item: Item): ChatPart[] {
  switch (item.kind) {
    case "tool": {
      const result = toolValue(item.output);
      const outcome: ToolOutcome =
        item.phase === "failed"
          ? { status: "failed", error: typeof result === "string" ? result : item.label, result }
          : { status: item.phase === "done" ? "completed" : "in_progress", result };
      return [
        {
          type: "tool-call",
          call: {
            id: item.call,
            ...(item.server ? { server: item.server } : {}),
            name: item.name,
            label: toolLabel(item.label),
            ...(item.title ? { caption: toolCaption(item.title) } : {}),
            args: item.input,
            run: item.run,
            target: toolTarget(item.input),
            images: toolImages(result),
            ...outcome,
          },
        },
      ];
    }
    case "plan":
      return [{ type: "plan", steps: item.steps }];
    case "picture":
      return [{ type: "picture", title: item.title, picture: item.picture }];
    case "reasoning":
      return [{ type: "reasoning", text: item.text }];
    default:
      return [{ type: "text", text: item.text }];
  }
}

function toolValue(result: unknown): unknown {
  const record = readRecord(result);
  const content = record?.content ?? readRecord(record?.result)?.content;
  // Codex hands content blocks; Claude's adapter can hand the tool's text as `{ content: string }`.
  const blocks = Array.isArray(content)
    ? content
    : typeof content === "string"
      ? [{ type: "text", text: content }]
      : result;
  if (Array.isArray(blocks) && blocks.length > 0) {
    const texts = blocks.map((block) => {
      const record = readRecord(block);
      return record?.type === "text" ? readString(record.text) : undefined;
    });
    if (texts.every((item) => item !== undefined)) result = texts.join("\n");
    else return blocks;
  }
  if (typeof result !== "string" || !/^\s*[[{]/.test(result)) return result;
  try {
    return JSON.parse(result);
  } catch {
    return result;
  }
}

/**
 * The one rule for "is this tool output entry an image", fitted to what the image tools really
 * return (`capture_view`, `read_image` in packages/mcps: `{ text, mediaType, byteSize, data }`,
 * and MCP image blocks `{ type: "image", mimeType, data }`):
 * - a record needs an `image/*` media type AND base64 bytes: in `data` (bare or as a `data:image/`
 *   URL), or a `data:image/` URL in its `image`/`url` field;
 * - a bare string must be a `data:image/…;base64,` URL.
 * `field` names where the bytes sit, for the display projection below.
 */
function toolImage(
  part: unknown,
): { image: Extract<ToolImage, { kind: "bytes" }>; field?: string } | undefined {
  if (typeof part === "string") return inline(part, undefined);
  const record = readRecord(part);
  const source = readRecord(record?.source);
  const mime =
    readString(record?.mediaType) ?? readString(record?.mimeType) ?? readString(source?.media_type);
  if (!record || !mime?.startsWith("image/")) return undefined;
  const data = readString(record.data) ?? readString(source?.data);
  const field = source ? "source" : "data";
  if (data !== undefined)
    return DATA_IMAGE.test(data)
      ? inline(data, field)
      : looksBase64(data)
        ? { image: { kind: "bytes", mime, base64: data }, field }
        : undefined;
  for (const field of ["image", "url"]) {
    const url = readString(record[field]);
    if (url && DATA_IMAGE.test(url)) return inline(url, field);
  }
  return undefined;
}

/** A `data:image/…;base64,` URL, as bytes. */
function inline(url: string, field: string | undefined) {
  const mime = DATA_IMAGE.exec(url)?.[1];
  const base64 = url.slice(url.indexOf(",") + 1);
  return mime && looksBase64(base64)
    ? { image: { kind: "bytes" as const, mime, base64 }, field }
    : undefined;
}

const DATA_IMAGE = /^data:(image\/[\w.+-]+);base64,/;

// A durable-event truncation marker must never become a broken image URL.
const looksBase64 = (value: string) =>
  value.length > 0 && value.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(value);

const outputEntries = (output: unknown): unknown[] => (Array.isArray(output) ? output : [output]);

/** Which images a tool call produced. The transcript strip reads this. */
function toolImages(output: unknown): ToolImage[] {
  const entries = outputEntries(output);
  const published = entries.flatMap((part) => {
    const block = readRecord(part);
    const metadata = readRecord(
      typeof part === "string"
        ? toolValue(part)
        : block?.type === "text"
          ? toolValue(block.text)
          : part,
    );
    const page = pagePublicationResultSchema.safeParse(metadata).data;
    return page ? [{ kind: "capture" as const, sha256: page.capture.sha256 }] : [];
  });
  // Prefer the host's retained Page capture when the result also carries its bytes.
  const images = published.length
    ? published
    : entries.flatMap((part) => toolImage(part)?.image ?? []);
  const seen = new Set<string>();
  return images.filter((image) => {
    const key = toolImageSrc(image);
    return !seen.has(key) && Boolean(seen.add(key));
  });
}

/**
 * The tool output as the `out` block shows it: each inline image payload becomes a short
 * placeholder, so the block never spells base64. Display only; the output itself is untouched.
 */
export function toolOutputForDisplay(output: unknown): unknown {
  let count = 0;
  const swap = (part: unknown): unknown => {
    const found = toolImage(part);
    if (!found) return part;
    const { image, field } = found;
    count += 1;
    const { base64 } = image;
    const bytes = Math.floor((base64.length * 3) / 4) - (base64.match(/=+$/)?.[0].length ?? 0);
    const label = `<image ${count}: ${image.mime}, ${formatBytes(bytes)}>`;
    return field ? { ...readRecord(part), [field]: label } : label;
  };
  return Array.isArray(output) ? output.map(swap) : swap(output);
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** A collapsed tool group's line: the host-made caption or label only, never the raw title,
 *  command or path (those stay in the call's details). */
export const groupSummary = (call: Pick<ToolCall, "label" | "caption">): Shown =>
  call.caption ?? call.label;

export function toolDetail(call: ToolCall): { text: string; emitted: boolean } | undefined {
  const caption = call.caption && /\s/.test(call.caption.trim()) ? call.caption : undefined;
  if (caption && (!call.target || caption.includes(call.target)))
    return { text: caption, emitted: call.target !== undefined };
  return call.target ? { text: call.target, emitted: true } : undefined;
}

function toolTarget(args: unknown): string | undefined {
  const record = readRecord(args);
  // pe_read / pe_do: the capability key is what the user reads on the card.
  if (typeof record?.key === "string") return record.key;
  // The harness's `Skill` tool names the skill it runs.
  const candidate =
    record?.skill ??
    record?.path ??
    record?.file_path ??
    record?.file ??
    record?.query ??
    record?.command;
  if (typeof candidate === "string") return candidate;
  if (typeof args === "string" && args.length <= 64) return args;
  return undefined;
}

const isRecord = Schema.is(Schema.Record(Schema.String, Schema.Unknown));
export const readRecord = (value: unknown) => (isRecord(value) ? value : undefined);

function readString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

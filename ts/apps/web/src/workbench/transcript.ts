import type { Mention } from "@pe/agent-contracts";
import type { Item, PageCard, SessionView } from "@pe/agent-contracts/pea-session";
import { DateTime, Schema } from "effect";

type ToolOutcome = { result?: unknown } & (
  | { status: "in_progress" }
  | { status: "completed" }
  | { status: "failed"; error: string }
  /** A cancel stopped it mid-run: not a failure. */
  | { status: "cancelled" }
);

export type ToolCall = {
  id: string;
  title: string;
  args: unknown;
  target?: string;
  /** Display caption from the session item. */
  caption?: string;
  parentMessageId?: string;
  /** Images the call produced so far. */
  images: string[];
} & ToolOutcome;

export type ChatPart =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "plan"; steps: Extract<Item, { kind: "plan" }>["steps"] }
  | { type: "image"; image: string; name?: string }
  | { type: "file"; name: string; mimeType: string; size: number; data?: string }
  | { type: "tool-call"; call: ToolCall }
  /** A Page publication from the host's journal; `laterId` names a later card that republished it. */
  | { type: "page"; card: PageCard; laterId?: string };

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
  const messages: ChatMessage[] = session.items.map((item) => {
    const run = item.run ? runs.get(item.run.turn) : undefined;
    return {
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
  });
  return withPageCards(session, messages);
}

const runKey = (run: { thread: string; turn: string }) => JSON.stringify([run.thread, run.turn]);
/** The id a card's own row registers under, so a folded earlier card can jump to it. */
export const pageCardMessageId = (card: PageCard) => `page:${card.id}`;

/**
 * Each run's Page cards sit after that run's last tool row (after its last row while it has none),
 * in journal order. The card is the journal's, not the row's: the engine passes Pea no per-call
 * id on Codex, so a card belongs to its turn. An earlier publication of a Page that was published
 * again folds to a line that points at the later card.
 */
function withPageCards(session: SessionView, messages: ChatMessage[]): ChatMessage[] {
  const cards = session.pages ?? [];
  if (cards.length === 0) return messages;
  const after = new Map<number, PageCard[]>();
  for (const [key, group] of Map.groupBy(cards, (card) => runKey(card.run))) {
    const rows = session.items.flatMap((item, index) =>
      item.run && runKey(item.run) === key ? [{ item, index }] : [],
    );
    const anchor = (rows.findLast(({ item }) => item.kind === "tool") ?? rows.at(-1))?.index;
    if (anchor !== undefined) after.set(anchor, group);
  }
  // Only a card this transcript shows can be the later one an earlier card points at.
  const latest = new Map<string, PageCard>();
  for (const card of [...after.values()].flat().sort((a, b) => cards.indexOf(a) - cards.indexOf(b)))
    if (card.outcome.state === "published") latest.set(card.slug, card);
  return messages.flatMap((message, index) => {
    const group = after.get(index);
    if (!group) return [message];
    return [
      message,
      ...group.map((card) => {
        const later = latest.get(card.slug);
        return {
          id: pageCardMessageId(card),
          role: "assistant" as const,
          parts: [
            {
              type: "page" as const,
              card,
              ...(card.outcome.state === "published" &&
                later &&
                later.id !== card.id && { laterId: pageCardMessageId(later) }),
            },
          ],
          turnId: card.run.turn,
          running: false,
        };
      }),
    ];
  });
}

function itemParts(item: Item): ChatPart[] {
  switch (item.kind) {
    case "tool": {
      const result = toolValue(item.output);
      const outcome: ToolOutcome =
        item.phase === "failed"
          ? { status: "failed", error: typeof result === "string" ? result : item.title, result }
          : { status: item.phase === "done" ? "completed" : "in_progress", result };
      return [
        {
          type: "tool-call",
          call: {
            id: item.call,
            title: item.name,
            caption: item.title,
            args: item.input,
            target: toolTarget(item.input),
            images: toolImages(result),
            ...outcome,
          },
        },
      ];
    }
    case "plan":
      return [{ type: "plan", steps: item.steps }];
    case "reasoning":
      return [{ type: "reasoning", text: item.text }];
    default:
      return [{ type: "text", text: item.text }];
  }
}

function toolValue(result: unknown): unknown {
  const record = readRecord(result);
  const content = record?.content ?? readRecord(record?.result)?.content;
  const blocks = Array.isArray(content) ? content : result;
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
 * - a record needs an `image/*` media type AND either base64 `data` (or a `data:image/` URL in it)
 *   or an `image`/`url` field holding a `data:image/` or http(s) URL;
 * - a bare string must be a `data:image/…;base64,` URL.
 * `field` names where the bytes sit, for the display projection below.
 */
function toolImage(part: unknown): { url: string; mime: string; field?: string } | undefined {
  if (typeof part === "string") {
    const mime = DATA_IMAGE.exec(part)?.[1];
    return mime && looksBase64(part.slice(part.indexOf(",") + 1)) ? { url: part, mime } : undefined;
  }
  const record = readRecord(part);
  const source = readRecord(record?.source);
  const mime =
    readString(record?.mediaType) ?? readString(record?.mimeType) ?? readString(source?.media_type);
  if (!record || !mime?.startsWith("image/")) return undefined;
  const data = readString(record.data) ?? readString(source?.data);
  if (data !== undefined) {
    if (DATA_IMAGE.test(data))
      return looksBase64(data.slice(data.indexOf(",") + 1))
        ? { url: data, mime, field: source ? "source" : "data" }
        : undefined;
    return looksBase64(data)
      ? { url: `data:${mime};base64,${data}`, mime, field: source ? "source" : "data" }
      : undefined;
  }
  for (const field of ["image", "url"]) {
    const url = readString(record[field]);
    if (url && (DATA_IMAGE.test(url) || /^https?:\/\//i.test(url))) return { url, mime, field };
  }
  return undefined;
}

const DATA_IMAGE = /^data:(image\/[\w.+-]+);base64,/;

// A durable-event truncation marker must never become a broken image URL.
const looksBase64 = (value: string) =>
  value.length > 0 && value.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(value);

const outputEntries = (output: unknown): unknown[] => (Array.isArray(output) ? output : [output]);

/** Which images a tool call produced. The transcript strip reads this. */
function toolImages(output: unknown): string[] {
  return [...new Set(outputEntries(output).flatMap((part) => toolImage(part)?.url ?? []))];
}

/**
 * The tool output as the `out` block shows it: each inline image payload becomes a short
 * placeholder, so the block never spells base64. Display only; the output itself is untouched.
 */
export function toolOutputForDisplay(output: unknown): unknown {
  let count = 0;
  const swap = (part: unknown): unknown => {
    const image = toolImage(part);
    if (!image?.url.startsWith("data:")) return part;
    count += 1;
    const base64 = image.url.slice(image.url.indexOf(",") + 1);
    const bytes = Math.floor((base64.length * 3) / 4) - (base64.match(/=+$/)?.[0].length ?? 0);
    const label = `<image ${count}: ${image.mime}, ${formatBytes(bytes)}>`;
    return image.field ? { ...readRecord(part), [image.field]: label } : label;
  };
  return Array.isArray(output) ? output.map(swap) : swap(output);
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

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

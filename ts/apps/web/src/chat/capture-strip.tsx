// The capture strip under the composer: every picture, file and model the thread pointed at, as
// thumbnails (protoui ruling 2026-10-13, agent ledger; composer ruling 2026-11-29). Hover previews
// and lights the message; a press on a model `@`s it, on anything else scrolls to its message. The
// list at its lead holds all of them, since a narrow strip clips the oldest. What `@` on a capture,
// image or file means is owed (agent ledger), so those carry no mention press.
import { useEffect, useState } from "react";
import { Check, Copy, FileText, Image as ImageIcon, Images } from "lucide-react";
import { mentionToken, type Mention } from "@pe/agent-contracts";
import {
  formatBytes,
  toolImageSrc,
  type ChatMessage,
  type ToolImage,
} from "#/workbench/transcript";
import { Button } from "@pe/kit/lang/button";
import { Command, type CommandItem } from "@pe/kit/lang/command";
import { Popover, PopoverContent, PopoverTrigger } from "@pe/kit/lang/popover";
import { Thumb } from "#/chat/thumb";
import { Tooltip, TooltipContent, TooltipHint, TooltipTrigger } from "@pe/kit/lang/tooltip";
import { useCopy } from "@pe/kit/lib/utils";
import { pngBlob } from "#/workbench/thumbnail";
import type { ChatDraft } from "#/workbench/prompt";
import { RevitMark } from "./revit-mark";

export type ThreadAsset = {
  /** The message that carried it: hover lights it, a press scrolls to it. */
  messageId: string;
  turn: number;
  name: string;
} & (
  | { kind: "capture"; image: ToolImage }
  | { kind: "file"; mimeType: string; size: number; data?: string }
  | { kind: "model"; mention: Mention }
);

const MODEL_KINDS = new Set(["document", "recent"]);

/** The thread's assets in transcript order: a user turn's model mentions and attachments, then
 *  each tool call's captures. */
export function threadAssets(messages: ChatMessage[]): ThreadAsset[] {
  let turn = 0;
  return messages.flatMap((message) => {
    if (message.role === "user") turn += 1;
    const at = { messageId: message.id, turn: Math.max(1, turn) };
    const mentions = (message.mentions ?? [])
      .filter((mention) => MODEL_KINDS.has(mention.kind))
      .map((mention): ThreadAsset => ({ ...at, kind: "model", name: mention.title, mention }));
    const parts = message.parts.flatMap((part): ThreadAsset[] => {
      if (part.type === "file") return [{ ...at, kind: "file", ...part }];
      if (part.type !== "tool-call") return [];
      const { call } = part;
      const name = call.target ? (call.target.split(/[\\/]/).at(-1) ?? call.target) : call.label;
      return call.images.map((image, index) => ({
        ...at,
        kind: "capture" as const,
        name: call.images.length > 1 ? `${name} ${index + 1}` : name,
        image,
      }));
    });
    return [...mentions, ...parts];
  });
}

/** The draft with a model re-mentioned: the same mention Pea received, joined once. */
export function referModel(draft: ChatDraft, mention: Mention): ChatDraft {
  const gap = draft.text && !draft.text.endsWith(" ") ? " " : "";
  return {
    ...draft,
    text: `${draft.text}${gap}${mentionToken(mention)} `,
    mentions: [...draft.mentions.filter((held) => held.key !== mention.key), mention],
  };
}

const FILTERS = [
  { word: "captures", test: (asset: ThreadAsset) => asset.kind === "capture" },
  { word: "files", test: (asset: ThreadAsset) => asset.kind === "file" },
  { word: "model", test: (asset: ThreadAsset) => asset.kind === "model" },
] as const;

/** The status line's count: captures, then files, then model mentions, each apart. */
export function assetCount(assets: readonly ThreadAsset[]) {
  const [captures, files, models] = FILTERS.map(({ test }) => assets.filter(test).length);
  return [
    `${captures} capture${captures === 1 ? "" : "s"}`,
    files ? `${files} file${files === 1 ? "" : "s"}` : undefined,
    models ? `${models} model${models === 1 ? "" : "s"}` : undefined,
  ]
    .filter(Boolean)
    .join(" ");
}

const momentOf = (id: string) =>
  document.querySelector(`[data-annotation="moment"][data-key="${CSS.escape(id)}"]`);

/** Light the message an asset came from while it is hovered. */
function lightMessage(id: string | undefined) {
  for (const lit of document.querySelectorAll("[data-reel-lit]"))
    lit.removeAttribute("data-reel-lit");
  if (id) momentOf(id)?.setAttribute("data-reel-lit", "");
}

const keyOf = (asset: ThreadAsset, index: number) => `${asset.messageId}:${index}`;

function Glyph({ asset }: { asset: ThreadAsset }) {
  if (asset.kind === "model") return <RevitMark width="1em" height="1em" />;
  if (asset.kind === "file") return <FileText aria-hidden />;
  return <ImageIcon aria-hidden />;
}

const srcOf = (asset: ThreadAsset) =>
  asset.kind === "capture" ? toolImageSrc(asset.image) : undefined;

const detailOf = (asset: ThreadAsset) =>
  [
    asset.kind,
    asset.kind === "capture" ? "Pea captured" : "you added",
    `#${asset.turn}`,
    asset.kind === "file" ? formatBytes(asset.size) : undefined,
    asset.kind === "model" ? "press to @ it" : undefined,
  ]
    .filter(Boolean)
    .join(" · ");

export function CaptureStrip({
  assets,
  onMention,
  open,
  onOpenChange,
}: {
  assets: ThreadAsset[];
  onMention: (mention: Mention) => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  useEffect(() => () => lightMessage(undefined), []);
  const [filter, setFilter] = useState<string>();
  const toTurn = (asset: ThreadAsset) =>
    momentOf(asset.messageId)?.scrollIntoView({ behavior: "smooth", block: "center" });
  const press = (asset: ThreadAsset) =>
    asset.kind === "model" ? onMention(asset.mention) : toTurn(asset);
  const rows = assets.map((asset, index) => ({ asset, key: keyOf(asset, index) }));
  const test = FILTERS.find(({ word }) => word === filter)?.test;
  return (
    // The strip keeps its row when empty, so the first capture moves nothing. Newest first, so a
    // narrow pane clips the oldest; the list at the lead holds all of them in transcript order.
    <div
      className="flex h-5 min-w-0 items-stretch gap-1"
      role="group"
      aria-label="Captures and files"
    >
      <Popover open={open} onOpenChange={onOpenChange}>
        <TooltipHint content={assets.length ? assetCount(assets) : "No captures or files yet"}>
          <PopoverTrigger
            aria-haspopup="listbox"
            aria-label="Show the captures and files"
            className="inline-flex size-(--item-h) shrink-0 cursor-pointer items-center justify-center text-ink-2 data-popup-open:text-ink [&>svg]:size-[1.2em]"
          >
            <Images aria-hidden />
          </PopoverTrigger>
        </TooltipHint>
        <PopoverContent
          side="top"
          aria-label="Captures and files"
          className="flex w-[min(20rem,var(--available-width))] flex-col overflow-hidden p-1"
        >
          <Command<CommandItem & { asset: ThreadAsset }>
            label="Captures and files"
            autoFocus
            header={
              <div className="flex gap-1">
                {FILTERS.map(({ word, test: matches }) => {
                  const count = assets.filter(matches).length;
                  return (
                    <Button
                      key={word}
                      kind="quiet"
                      label={`${count} ${word}`}
                      pressed={filter === word}
                      onClick={() => setFilter(filter === word ? undefined : word)}
                    >
                      <span className="face-mono">
                        {count} {word}
                      </span>
                    </Button>
                  );
                })}
              </div>
            }
            groups={[
              {
                key: "assets",
                label: "",
                items: (test ? rows.filter(({ asset }) => test(asset)) : rows).map(
                  ({ asset, key }) => ({
                    value: key,
                    asset,
                    lead: <Glyph asset={asset} />,
                    label: asset.name,
                    actions: (
                      <>
                        <Button
                          label={`Go to turn ${asset.turn}`}
                          onClick={() => {
                            toTurn(asset);
                          }}
                        >
                          <span className="face-mono">#{asset.turn}</span>
                        </Button>
                        <CopyAsset asset={asset} />
                      </>
                    ),
                  }),
                ),
              },
            ]}
            empty={
              filter
                ? `No ${filter} in this thread`
                : "Nothing captured or attached in this thread yet"
            }
            detail={({ asset }) => <Preview asset={asset} />}
            onEscape={() => onOpenChange(false)}
            onPick={({ asset }) => {
              press(asset);
              onOpenChange(false);
            }}
          />
        </PopoverContent>
      </Popover>
      <div className="flex min-w-0 flex-1 gap-1 overflow-hidden">
        {[...rows].reverse().map(({ asset, key }) => (
          <Tooltip
            key={key}
            onOpenChange={(open) => lightMessage(open ? asset.messageId : undefined)}
          >
            <TooltipTrigger
              render={
                <Thumb
                  label={asset.kind === "model" ? `Mention ${asset.name}` : asset.name}
                  src={srcOf(asset)}
                  glyph={<Glyph asset={asset} />}
                  mine={asset.kind !== "capture"}
                  onClick={() => press(asset)}
                />
              }
            />
            <TooltipContent side="top">
              <div className="w-[280px]">
                <Preview asset={asset} />
              </div>
            </TooltipContent>
          </Tooltip>
        ))}
      </div>
    </div>
  );
}

/** A PDF previews in the browser's own viewer; Chromium draws a blob URL, never a data: one. */
function usePdfUrl(asset: ThreadAsset) {
  const data =
    asset.kind === "file" && asset.mimeType === "application/pdf" ? asset.data : undefined;
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    if (!data) return;
    const bytes = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
    const next = URL.createObjectURL(new Blob([bytes], { type: "application/pdf" }));
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [data]);
  return url;
}

function Preview({ asset }: { asset: ThreadAsset }) {
  const src = srcOf(asset);
  const pdf = usePdfUrl(asset);
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex min-w-0 items-center gap-1.5">
        <Glyph asset={asset} />
        <span className="truncate font-semibold">{asset.name}</span>
      </div>
      {src ? <img src={src} alt="" className="max-h-40 w-full object-contain" /> : null}
      {pdf ? (
        <object data={`${pdf}#toolbar=0&view=FitH`} type="application/pdf" className="h-40 w-full">
          {asset.name}
        </object>
      ) : null}
      <span className="text-ink-2">{detailOf(asset)}</span>
    </div>
  );
}

function CopyAsset({ asset }: { asset: ThreadAsset }) {
  const { copied, copy } = useCopy();
  const src = srcOf(asset);
  return (
    <Button
      label={copied ? "Copied" : src ? "Copy image" : "Copy name"}
      icon={copied ? <Check size={12} /> : <Copy size={12} />}
      onClick={() => copy(src ? pngBlob(src) : asset.name)}
    />
  );
}

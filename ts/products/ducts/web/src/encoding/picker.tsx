/**
 * proto: encoding — the one picker for what the drawing's lines say, under the globe beside the run
 * lens. A kit `Command` in a `Popover`: the face names the reading, the list says what each
 * one draws (its scale kind beside it, its sentence under the cursor row). The key rides
 * `page.encoding`, so the URL carries it.
 */
import { useState } from "react";
import { Command, type CommandItem } from "@pe/kit/lang/command";
import { Popover, PopoverContent, PopoverTrigger } from "@pe/kit/lang/popover";

import { encodingFor, ENCODING_KEYS, type EncodingKey, type ScaleKind } from "../encoding.tsx";

const KIND_WORD: Record<ScaleKind, string> = {
  plain: "plain ink",
  categorical: "categories",
  sequential: "one-hue ramp",
  weight: "line weight",
  flow: "arrows",
};

interface Option extends CommandItem {
  key: EncodingKey;
  says: string;
}

export function EncodingPicker({
  value,
  onPick,
}: {
  value: string;
  onPick: (key: EncodingKey) => void;
}) {
  const [open, setOpen] = useState(false);
  const options: Option[] = ENCODING_KEYS.map((key) => {
    const { label, says, kind } = encodingFor(key);
    return {
      key,
      value: key,
      label,
      says,
      aside: <span className="text-ink-2">{KIND_WORD[kind]}</span>,
      title: says,
      selected: key === value,
    };
  });
  const current = options.find((o) => o.key === value) ?? options.find((o) => o.key === "health")!;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        kind="framed"
        aria-haspopup="listbox"
        aria-label={`lines show ${current.label}`}
      >
        <span data-encoding-picker={current.key} className="whitespace-nowrap">
          <span className="text-ink-2">lines:</span> {current.label}
        </span>
        <span aria-hidden className="text-ink-2">
          ▾
        </span>
      </PopoverTrigger>
      <PopoverContent
        aria-label="what the lines show"
        className="flex w-[min(20rem,var(--available-width))] flex-col overflow-hidden p-1"
      >
        <Command<Option>
          label="what the lines show"
          searchable={false}
          autoFocus
          groups={[{ key: "encodings", label: "", items: options }]}
          empty="no reading"
          detail={(o) => o.says}
          onEscape={() => setOpen(false)}
          onPick={(o) => {
            onPick(o.key);
            setOpen(false);
          }}
        />
      </PopoverContent>
    </Popover>
  );
}

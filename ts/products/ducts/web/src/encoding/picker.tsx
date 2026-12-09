/**
 * proto: encoding — the one picker for what the drawing's lines say, under the globe beside the run
 * lens. List's `Menu`: the face names the reading, each row says what it draws (its scale kind
 * beside it, its sentence under it), the current one selected. The key rides `page.encoding`, so
 * the URL carries it.
 */
import { useMemo } from "react";
import { Menu, useCollection } from "@pe/ui/list";
import { Button } from "@pe/ui/write";

import { encodingFor, ENCODING_KEYS, type EncodingKey, type ScaleKind } from "../encoding.tsx";

const KIND_WORD: Record<ScaleKind, string> = {
  plain: "plain ink",
  categorical: "categories",
  sequential: "one-hue ramp",
  weight: "line weight",
  flow: "arrows",
};
const nodes = ENCODING_KEYS.map((key) => ({ key, item: encodingFor(key) }));

export function EncodingPicker({
  value,
  onPick,
}: {
  value: string;
  onPick: (key: EncodingKey) => void;
}) {
  const current = encodingFor(value); // an unknown key reads as health
  const of = useCollection({
    nodes,
    text: (e) => e.label,
    selected: useMemo(() => new Set([current.key]), [current.key]),
    onPick: (key) => onPick(key as EncodingKey),
  });
  return (
    <Menu
      of={of}
      label="what the lines show"
      row={(e) => ({ title: e.label, sub: e.says, meta: KIND_WORD[e.kind] })}
      trigger={(t) => (
        <Button {...t} label={`lines show ${current.label}`} aria-haspopup="listbox">
          <span data-encoding-picker={current.key} className="whitespace-nowrap">
            <span className="text-ink-2">lines:</span> {current.label}
          </span>
          <span aria-hidden className="text-ink-2">
            ▾
          </span>
        </Button>
      )}
    />
  );
}

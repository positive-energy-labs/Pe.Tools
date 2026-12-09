import { useId, useMemo, useState, type ReactNode } from "react";
import { jsonLanguage } from "@codemirror/lang-json";
import { highlightTree, tagHighlighter, tags } from "@lezer/highlight";
import { Button } from "../write/index.tsx";

/** One token vocabulary for `Code` and `JsonEditor`; `editor.css` maps each kind to a ground ink. */
export const tokens = tagHighlighter([
  { tag: tags.propertyName, class: "tk-key" },
  { tag: tags.string, class: "tk-string" },
  { tag: tags.number, class: "tk-number" },
  { tag: [tags.bool, tags.null], class: "tk-literal" },
  { tag: [tags.punctuation, tags.separator, tags.bracket], class: "tk-mark" },
]);

/** JSON as token spans. Past 64 KB the block shows plain text and never tokenizes (B16). */
function paint(code: string): ReactNode {
  if (code.length > 65_536) return code;
  const out: ReactNode[] = [];
  let at = 0;
  highlightTree(jsonLanguage.parser.parse(code), tokens, (from, to, cls) => {
    out.push(
      code.slice(at, from),
      <span key={from} className={cls}>
        {code.slice(from, to)}
      </span>,
    );
    at = to;
  });
  return [...out, code.slice(at)];
}

/**
 * The one read-only block (B14). It draws no plane: inside pane's `ArtifactFrame` it keeps the
 * artifact ground (B24). COHESION strikes every grammar but JSON and plain text, and Mermaid.
 */
export function Code(p: {
  code: string;
  lang: "json" | "plaintext";
  title?: string;
  head?: "full" | "copy";
  copyLabel?: string;
  wrap?: boolean;
  tone?: "caution" | "alarm";
  lines?: number;
}) {
  const [all, setAll] = useState(false);
  const body = useMemo(() => (p.lang === "json" ? paint(p.code) : p.code), [p.code, p.lang]);
  const n = p.code.split("\n").length;
  const cap = !all && n > (p.lines ?? 24) ? (p.lines ?? 24) : undefined;
  const name = p.title ?? p.lang;
  // COHESION 12: copy is write's named Button, so "copied" lands in its own outcome slot.
  const id = `--pe.code.copy.${useId()}` as const;
  return (
    <div role="group" aria-label={name} className="flex min-w-0 flex-col">
      <div className="flex items-center gap-gutter px-gutter">
        {p.head !== "copy" && (
          <span className={p.title ? "caps text-ink-2" : "font-mono"}>{name}</span>
        )}
        {p.head !== "copy" && (
          <span className="text-ink-2">{n === 1 ? "1 line" : `${n} lines`}</span>
        )}
        {cap && <Button kind="quiet" label="show all" onPress={() => setAll(true)} />}
        <Button
          name={id}
          kind="quiet"
          iconOnly
          icon="⧉"
          label={p.copyLabel ?? `copy ${name}`}
          act={async () => (
            await navigator.clipboard.writeText(p.code),
            { kind: "ok", text: "copied" }
          )}
        />
      </div>
      <pre
        data-tone={p.tone}
        className={`overflow-auto p-gutter font-mono ${p.wrap ? "whitespace-pre-wrap wrap-anywhere" : ""}`}
        style={{ maxBlockSize: cap && `${cap}lh` }}
      >
        {body}
      </pre>
    </div>
  );
}

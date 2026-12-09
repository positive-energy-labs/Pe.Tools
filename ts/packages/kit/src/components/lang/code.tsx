import { useMemo, useState } from "react";
import { Check, Copy } from "lucide-react";
import { createHighlighter, type HighlightDecoration } from "@tanstack/highlight/core";
import { css } from "@tanstack/highlight/languages/css";
import { diff } from "@tanstack/highlight/languages/diff";
import { html as htmlLang } from "@tanstack/highlight/languages/html";
import { js } from "@tanstack/highlight/languages/js";
import { json } from "@tanstack/highlight/languages/json";
import { jsx } from "@tanstack/highlight/languages/jsx";
import { markdown } from "@tanstack/highlight/languages/markdown";
import { plaintext } from "@tanstack/highlight/languages/plaintext";
import { python } from "@tanstack/highlight/languages/python";
import { shell } from "@tanstack/highlight/languages/shell";
import { sql } from "@tanstack/highlight/languages/sql";
import { toml } from "@tanstack/highlight/languages/toml";
import { ts } from "@tanstack/highlight/languages/ts";
import { tsx } from "@tanstack/highlight/languages/tsx";
import { yaml } from "@tanstack/highlight/languages/yaml";

import type { Tone } from "../../lib/token";
import { useCopy } from "../../lib/use-copy";
import { ArtifactFrame } from "./artifact-frame";
import { Button } from "./button";
import { csharp } from "./csharp-language";
import { diagramKind, useDiagram } from "./diagram";
import { TooltipHint } from "./tooltip";

import "./lang.css";

const highlighter = createHighlighter({
  fallbackLanguage: "plaintext",
  languages: [
    json,
    ts,
    tsx,
    js,
    jsx,
    python,
    shell,
    yaml,
    markdown,
    sql,
    htmlLang,
    css,
    diff,
    toml,
    plaintext,
    csharp,
  ],
});
export { stringify } from "@pe/host-contracts/agent/code-format";

const PLAIN_NAMES = new Set([plaintext.name, ...(plaintext.aliases ?? [])]);
const holdsGrammar = (tag: string): boolean => {
  const name = tag.trim().toLowerCase();
  return highlighter.normalizeLanguage(name) !== plaintext.name || PLAIN_NAMES.has(name);
};

const TOKENIZE_LIMIT = 64 * 1024;
const FRAME_CLASS =
  "not-prose [--rail-h:var(--item-h)] [&_[data-slot=button][data-icon-only]]:h-(--item-h)";

const CautionNote = ({ text }: { text: string }) => (
  <span className="t-small face-mono" data-tone="caution">
    {text}
  </span>
);

interface CodeProps {
  code: string;
  lang?: string;
  title?: string;
  copyLabel?: string;
  head?: "full" | "copy";
  decorations?: readonly HighlightDecoration[];
  lineNumbers?: boolean;
  clamp?: boolean;
  wrap?: boolean;
  tone?: Tone;
  complete?: boolean;
}

export function Code({
  code,
  lang,
  title,
  copyLabel,
  decorations,
  lineNumbers,
  clamp = true,
  wrap,
  tone,
  complete = true,
  head = "full",
}: CodeProps) {
  const { copied, copy } = useCopy();
  const [showAll, setShowAll] = useState(false);
  const gated = code.length > TOKENIZE_LIMIT;
  const mermaid = lang?.trim().toLowerCase() === "mermaid";
  const drawable = mermaid && !gated && diagramKind(code) === "supported";
  const [view, setView] = useState<"diagram" | "source">("diagram");
  const [sourceOpen, setSourceOpen] = useState(false);
  const diagram = useDiagram(code, drawable && complete);
  const failed = diagram && "error" in diagram ? diagram.error : undefined;
  const svg = view === "diagram" && diagram && "svg" in diagram ? diagram.svg : undefined;
  const shown = gated && !showAll ? code.slice(0, TOKENIZE_LIMIT) : code;
  const lines = useMemo(() => code.split("\n").length, [code]);
  const html = useMemo(
    () => (gated ? null : highlighter.highlightToHtml(code, { lang, decorations, lineNumbers })),
    [gated, code, lang, decorations, lineNumbers],
  );
  const noGrammar = lang !== undefined && !mermaid && !holdsGrammar(lang);
  const body = {
    "data-code-pane": "",
    "data-code-wrap": wrap ? "" : undefined,
    "data-tone": tone,
    className:
      "relative overflow-auto [tab-size:2] face-mono t-small [&_pre]:m-0 [&_pre]:px-3 [&_pre]:py-2 [&_pre]:whitespace-pre [&_pre]:[font:inherit] data-[code-wrap]:[&_pre]:whitespace-pre-wrap data-[code-wrap]:[&_pre]:[overflow-wrap:anywhere] data-[diagram]:px-3 data-[diagram]:py-2 data-[diagram]:[&_svg]:mx-auto data-[diagram]:[&_svg]:block data-[diagram]:[&_svg]:h-auto data-[diagram]:[&_svg]:max-w-full" +
      (clamp ? " max-h-[32rem]" : ""),
  };

  return (
    <ArtifactFrame
      className={FRAME_CLASS}
      label={title ?? lang ?? "code"}
      head={
        head === "copy" ? (
          <span />
        ) : (
          <>
            {title ? (
              <span className="t-small t-upper text-ink-2">{title}</span>
            ) : lang ? (
              <span className="t-small face-mono">{lang}</span>
            ) : null}
            {noGrammar ? <CautionNote text="no grammar" /> : null}
            {mermaid && complete && !drawable ? <CautionNote text="source only" /> : null}
          </>
        )
      }
      headTrail={
        <span className="flex items-center gap-2">
          {head === "full" && (
            <span className="t-small face-mono tabular-nums text-ink-mute">
              {lines} {lines === 1 ? "line" : "lines"}
            </span>
          )}
          {gated && !showAll ? (
            <Button kind="quiet" label="show all" onClick={() => setShowAll(true)}>
              show all
            </Button>
          ) : null}
          {failed ? (
            <>
              <TooltipHint content={failed}>
                <CautionNote text="invalid diagram" />
              </TooltipHint>
              <Button
                kind="quiet"
                label={sourceOpen ? "hide source" : "show source"}
                onClick={() => setSourceOpen(!sourceOpen)}
              >
                {sourceOpen ? "hide source" : "show source"}
              </Button>
            </>
          ) : drawable && complete ? (
            <Button
              kind="quiet"
              label={view === "diagram" ? "source" : "diagram"}
              onClick={() => setView(view === "diagram" ? "source" : "diagram")}
            >
              {view === "diagram" ? "source" : "diagram"}
            </Button>
          ) : null}
          <Button
            label={copied ? "Copied" : (copyLabel ?? `Copy ${title ?? lang ?? "code"}`)}
            icon={copied ? <Check size={13} /> : <Copy size={13} />}
            onClick={() => copy(code)}
          />
        </span>
      }
    >
      {failed && !sourceOpen ? null : svg !== undefined ? (
        // eslint-disable-next-line react/no-danger -- sanitized in `diagram.tsx`
        <div {...body} data-diagram="" dangerouslySetInnerHTML={{ __html: svg }} />
      ) : html === null ? (
        <div {...body}>
          <pre>{shown}</pre>
        </div>
      ) : (
        // eslint-disable-next-line react/no-danger -- highlighter output, escaped upstream
        <div {...body} dangerouslySetInnerHTML={{ __html: html }} />
      )}
    </ArtifactFrame>
  );
}

import { useEffect, useRef } from "react";
import {
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  type CompletionContext,
} from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, isolateHistory } from "@codemirror/commands";
import { Annotation } from "@codemirror/state";
import { json } from "@codemirror/lang-json";
import { bracketMatching, syntaxHighlighting, syntaxTree } from "@codemirror/language";
import { forceLinting, lintGutter, lintKeymap, linter } from "@codemirror/lint";
import { drawSelection, EditorView, highlightActiveLine, keymap } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { tokens } from "./code.tsx";
import {
  isNode,
  pathOf,
  problemsOf,
  schemaAt,
  schemaOf,
  type OptionSource,
  type Problem,
  type Shape,
  type Slice,
} from "./json.ts";

type Props = {
  value: string;
  onChange(text: string): void;
  /** The C#-generated JSON Schema, verbatim. */
  schema?: string;
  options?: OptionSource;
  onProblems?(problems: readonly Problem[]): void;
  "aria-label": string;
  className?: string;
};

/** House paint: tokens only; selection and the active line are fills, the one hue is alarm (B13). */
const theme = EditorView.theme({
  "&": { color: "var(--ink)", backgroundColor: "transparent" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: "var(--font-mono)", fontSizeAdjust: "0.5", lineHeight: "inherit" },
  ".cm-cursor": { borderLeftColor: "var(--ink)" },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground":
    { backgroundColor: "var(--select)" },
  "&.cm-focused .cm-activeLine": { backgroundColor: "var(--hover)" },
  ".cm-activeLine": { backgroundColor: "transparent" },
  "&.cm-focused .cm-matchingBracket": { backgroundColor: "var(--select)" },
  ".cm-gutters": { backgroundColor: "transparent", border: "none" },
  ".cm-lintRange-error": {
    backgroundImage: "none",
    textDecoration: "underline wavy var(--alarm)",
    textDecorationSkipInk: "none",
  },
  ".cm-lint-marker-error": {
    content: "none",
    width: "6px",
    height: "6px",
    borderRadius: "50%",
    backgroundColor: "var(--alarm)",
  },
  ".cm-tooltip": {
    backgroundColor: "var(--artifact)",
    border: "none",
    borderRadius: "var(--radius)",
    boxShadow: "var(--shadow-float)",
  },
  ".cm-tooltip-autocomplete ul li[aria-selected]": {
    backgroundColor: "var(--select)",
    color: "var(--ink)",
  },
  ".cm-diagnostic-error": { borderLeftColor: "var(--alarm)" },
});

const controlledUpdate = Annotation.define<boolean>();
const LEAF = /^(String|Number|True|False|Null|Array)$/;

/** The schema completes keys an object declares and has not written, and the values a field takes (B9–B11). */
export function complete(ctx: CompletionContext, p: Props) {
  const read = p.schema ? schemaOf(p.schema) : undefined;
  if (!read || read instanceof Error) return null;
  const s = (a: number, b: number) => ctx.state.sliceDoc(a, b);
  const leaf = syntaxTree(ctx.state).resolveInner(ctx.pos, -1);
  const node = (leaf.name === "[" || leaf.name === "{") && leaf.parent ? leaf.parent : leaf;
  const at =
    node.name === "Object" || node.name === "Array" ? { from: ctx.pos, to: ctx.pos } : node;
  const obj =
    node.name === "Object" ? node : node.name === "PropertyName" ? node.parent?.parent : null;
  const options = obj ? keysOf(read.root, s, obj, node.from) : valuesOf(read.root, s, node, p);
  // CodeMirror would fuzzy-match a closed `""` against quoted labels and drop them all: prefix here.
  const typed = s(at.from, ctx.pos);
  const kept = options?.filter((o) => o.label.startsWith(typed));
  return kept?.length ? { from: at.from, to: at.to, filter: false, options: kept } : null;
}

function keysOf(root: Shape, s: Slice, obj: SyntaxNode, from: number) {
  const props = schemaAt(root, pathOf(s, obj))?.properties;
  const have = obj.getChildren("Property").flatMap((q) => q.getChild("PropertyName") ?? []);
  const taken = new Set(have.filter((k) => k.from !== from).map((k) => s(k.from, k.to)));
  return Object.entries(isNode(props) ? props : {})
    .filter(([k]) => !taken.has(JSON.stringify(k)))
    .map(([k, c]) => ({
      label: JSON.stringify(k),
      apply: `${JSON.stringify(k)}: `,
      type: "property",
      info: isNode(c) && typeof c.description === "string" ? c.description : undefined,
    }));
}

function valuesOf(root: Shape, s: Slice, node: SyntaxNode, p: Props) {
  if (!LEAF.test(node.name)) return undefined;
  const g = schemaAt(root, [...pathOf(s, node), ...(node.name === "Array" ? ["0"] : [])]);
  const types = [g?.type].flat();
  const domain = isNode(g?.["x-options"]) ? p.options?.(String(g["x-options"].key)) : undefined;
  const values = [
    ...(Array.isArray(g?.enum) ? g.enum : []),
    ...(g && "const" in g ? [g.const] : []),
    ...(types.includes("boolean") ? [true, false] : []),
    ...(types.includes("null") ? [null] : []),
    ...(domain ?? []),
  ];
  return [...new Set(values.map((v) => JSON.stringify(v)))].map((label) => ({
    label,
    type: "enum",
  }));
}

/**
 * The one editable JSON surface (B1): controlled, linted by Ajv against the C#-owned schema, completed
 * from the same schema. It refuses nothing (B7) and draws no frame; callers frame it.
 */
export function JsonEditor(p: Props) {
  const [host, view, live] = [useRef<HTMLDivElement>(null), useRef<EditorView>(null), useRef(p)];
  live.current = p;
  useEffect(() => {
    const v = new EditorView({
      parent: host.current!,
      doc: live.current.value,
      extensions: [
        history(),
        drawSelection(),
        bracketMatching(),
        closeBrackets(),
        highlightActiveLine(),
        json(),
        syntaxHighlighting(tokens),
        theme,
        lintGutter(),
        keymap.of([...closeBracketsKeymap, ...defaultKeymap, ...historyKeymap, ...lintKeymap]),
        EditorView.contentAttributes.of({ "aria-label": p["aria-label"], spellcheck: "false" }),
        autocompletion({ override: [(ctx) => complete(ctx, live.current)] }),
        linter(
          (v) => {
            const found = problemsOf(v.state.doc.toString(), live.current.schema);
            live.current.onProblems?.(found);
            return found.map((q) => ({
              from: q.from ?? 0,
              to: q.to ?? 0,
              severity: "error",
              message: q.message,
            }));
          },
          { delay: 150 },
        ),
        EditorView.updateListener.of((u) => {
          if (u.docChanged && !u.transactions.some((t) => t.annotation(controlledUpdate)))
            live.current.onChange(u.state.doc.toString());
        }),
      ],
    });
    view.current = v;
    return () => v.destroy();
  }, []);
  // B2: an equal value keeps caret and history; a different one lands as one minimal, undoable change.
  useEffect(() => {
    const v = view.current;
    const doc = v?.state.doc.toString() ?? p.value;
    if (!v || doc === p.value) return;
    let [a, b] = [0, 0];
    while (a < doc.length && doc[a] === p.value[a]) a++;
    while (b < doc.length - a && b < p.value.length - a && doc.at(-1 - b) === p.value.at(-1 - b))
      b++;
    const insert = p.value.slice(a, p.value.length - b);
    v.dispatch({
      changes: { from: a, to: doc.length - b, insert },
      annotations: [isolateHistory.of("full"), controlledUpdate.of(true)],
    });
  }, [p.value]);
  useEffect(() => void (view.current && forceLinting(view.current)), [p.schema]);
  return <div ref={host} className={p.className} />;
}

/**
 * The one code/JSON editor: CodeMirror 6 owns every editing mechanic (selection, undo, bracket
 * matching, folding, completion); this file owns only the house paint and the schema lint.
 *
 * A `schema` is the C#-owned JSON Schema, verbatim. Ajv judges the parsed document and each
 * error lands on the syntax node its `instancePath` names, so the squiggle sits on the value
 * that is wrong, not on line 1. Ajv is configured exactly as the host configures it
 * (`apps/host/src/native-input.ts`), so the editor and the dispatch boundary agree.
 */
import { useEffect, useMemo, useRef } from "react";
import { Ajv, type ErrorObject, type ValidateFunction } from "ajv";
import {
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  type CompletionContext,
  type CompletionResult,
} from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { json } from "@codemirror/lang-json";
import {
  bracketMatching,
  ensureSyntaxTree,
  foldGutter,
  foldKeymap,
  HighlightStyle,
  indentOnInput,
  syntaxHighlighting,
  syntaxTree,
} from "@codemirror/language";
import { type Diagnostic, lintGutter, lintKeymap, linter } from "@codemirror/lint";
import { Compartment, EditorState, type Extension, type Text } from "@codemirror/state";
import {
  drawSelection,
  EditorView,
  highlightActiveLine,
  keymap,
  lineNumbers,
} from "@codemirror/view";
import { tags } from "@lezer/highlight";
import type { SyntaxNode } from "@lezer/common";

/** One schema or syntax problem, addressed by JSON pointer and by document range. */
export interface JsonProblem {
  /** JSON pointer of the offending value; `""` is the document root. */
  path: string;
  message: string;
  from: number;
  to: number;
}

const ajv = new Ajv({ strict: false, allErrors: true });
const compiled = new Map<string, ValidateFunction | Error>();

/** A schema as Ajv 8 takes it: the C# generator stamps draft-04, whose meta-schema Ajv refuses. */
function readSchema(schemaJson: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(schemaJson);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw new Error("a schema is a JSON object");
  const { $schema: _draft, ...schema } = { ...parsed, $schema: undefined };
  return schema;
}

function validatorOf(schemaJson: string): ValidateFunction | Error {
  let check = compiled.get(schemaJson);
  if (!check) {
    try {
      check = ajv.compile(readSchema(schemaJson));
    } catch (error) {
      check = error instanceof Error ? error : new Error(String(error));
    }
    compiled.set(schemaJson, check);
  }
  return check;
}

const VALUE_NODES = new Set(["Object", "Array", "String", "Number", "True", "False", "Null"]);

function childValue(doc: Text, node: SyntaxNode, segment: string): SyntaxNode | null {
  if (node.name === "Object") {
    for (let prop = node.firstChild; prop; prop = prop.nextSibling) {
      const name = prop.name === "Property" ? prop.getChild("PropertyName") : null;
      if (!name) continue;
      let key: unknown;
      try {
        key = JSON.parse(doc.sliceString(name.from, name.to));
      } catch {
        continue;
      }
      if (key !== segment) continue;
      const value = prop.lastChild;
      return value && VALUE_NODES.has(value.name) ? value : null;
    }
    return null;
  }
  if (node.name === "Array") {
    let index = Number(segment);
    for (let item = node.firstChild; item; item = item.nextSibling)
      if (VALUE_NODES.has(item.name) && index-- === 0) return item;
  }
  return null;
}

/** The syntax node a JSON pointer names, or the deepest ancestor the document still holds. */
function nodeAt(doc: Text, root: SyntaxNode, pointer: string): SyntaxNode {
  let node = root;
  for (const raw of pointer.split("/").slice(1)) {
    const next = childValue(doc, node, raw.replaceAll("~1", "/").replaceAll("~0", "~"));
    if (!next) break;
    node = next;
  }
  return node;
}

/** Where one Ajv error belongs: the unknown key itself, the object missing a key, else the value. */
function rangeOf(doc: Text, root: SyntaxNode, error: ErrorObject): { from: number; to: number } {
  const node = nodeAt(doc, root, error.instancePath);
  if (error.keyword === "additionalProperties" && node.name === "Object") {
    const extra = String(error.params.additionalProperty);
    for (let prop = node.firstChild; prop; prop = prop.nextSibling) {
      const name = prop.name === "Property" ? prop.getChild("PropertyName") : null;
      // A syntax node's `to` is a prototype getter: name both ends, never spread the node.
      if (name && doc.sliceString(name.from, name.to) === JSON.stringify(extra))
        return { from: name.from, to: name.to };
    }
  }
  // A missing key has no node of its own; mark the brace that should have held it.
  if (error.keyword === "required" && node.name === "Object")
    return { from: node.from, to: node.from + 1 };
  return { from: node.from, to: node.to };
}

function messageOf(error: ErrorObject): string {
  const params: Record<string, unknown> = error.params;
  if (error.keyword === "additionalProperties")
    return `unknown property "${String(params.additionalProperty)}"`;
  if (error.keyword === "required") return `missing required "${String(params.missingProperty)}"`;
  if (error.keyword === "enum" && Array.isArray(params.allowedValues))
    return `must be one of ${params.allowedValues.map((item) => JSON.stringify(item)).join(", ")}`;
  return error.message ?? error.keyword;
}

/** Offset of a `JSON.parse` failure, from whichever wording the engine used. */
function syntaxOffset(error: Error, doc: Text): number {
  const position = /position (\d+)/.exec(error.message);
  if (position) return Math.min(Number(position[1]), doc.length);
  const lineColumn = /line (\d+) column (\d+)/.exec(error.message);
  if (lineColumn && Number(lineColumn[1]) <= doc.lines)
    return Math.min(doc.line(Number(lineColumn[1])).from + Number(lineColumn[2]) - 1, doc.length);
  return 0;
}

/**
 * Every problem in one JSON document: a syntax failure alone, else each schema violation.
 * Empty text is no request, not an invalid one. Pure over `state`, so tests and heads can ask
 * the same question the gutter answers.
 */
function jsonProblems(state: EditorState, schemaJson?: string): readonly JsonProblem[] {
  const doc = state.doc;
  const text = doc.toString();
  if (!text.trim()) return [];
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error));
    const from = syntaxOffset(failure, doc);
    return [{ path: "", message: failure.message, from, to: Math.min(from + 1, doc.length) }];
  }
  if (!schemaJson) return [];
  const check = validatorOf(schemaJson);
  if (check instanceof Error)
    return [{ path: "", message: `schema unreadable: ${check.message}`, from: 0, to: 0 }];
  if (check(value)) return [];
  const root = ensureSyntaxTree(state, doc.length, 500)?.topNode.firstChild;
  return (check.errors ?? []).map((error) => ({
    path: error.instancePath,
    message: messageOf(error),
    ...(root ? rangeOf(doc, root, error) : { from: 0, to: 0 }),
  }));
}

/** The same judgement for a bare string: what a head's "valid" word reads. */
export function jsonTextProblems(text: string, schemaJson?: string): readonly JsonProblem[] {
  return jsonProblems(EditorState.create({ doc: text, extensions: json() }), schemaJson);
}

const schemaLint = (schemaJson: string | undefined): Extension =>
  linter(
    (view): Diagnostic[] =>
      jsonProblems(view.state, schemaJson).map((problem) => ({
        from: problem.from,
        to: problem.to,
        severity: "error",
        source: problem.path || undefined,
        message: problem.message,
      })),
    { delay: 150 },
  );

type SchemaNode = Record<string, unknown>;
const isNode = (value: unknown): value is SchemaNode =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Follow local `$ref`s and the first composed branch that declares a shape. */
function settle(root: SchemaNode, node: unknown, depth = 0): SchemaNode | undefined {
  if (!isNode(node) || depth > 8) return undefined;
  // A local reference is a pointer from the schema root: `#` then its path.
  if (typeof node.$ref === "string" && node.$ref.startsWith("#")) {
    let target: unknown = root;
    for (const part of node.$ref.slice(1).split("/").filter(Boolean))
      target = isNode(target) ? target[part] : null;
    return settle(root, target, depth + 1);
  }
  if (node.properties || node.items || node.enum || node["x-options"]) return node;
  for (const word of ["allOf", "anyOf", "oneOf"] as const) {
    const branches = node[word];
    if (!Array.isArray(branches)) continue;
    for (const branch of branches) {
      const found = settle(root, branch, depth + 1);
      if (found) return found;
    }
  }
  return node;
}

/** The schema node that governs one document path. */
function schemaAt(root: SchemaNode, path: readonly string[]): SchemaNode | undefined {
  let node = settle(root, root);
  for (const segment of path) {
    if (!node) return undefined;
    const properties = node.properties;
    node = settle(
      root,
      isNode(properties) && segment in properties ? properties[segment] : node.items,
    );
  }
  return node;
}

/** The path of keys and indexes from the root down to `node`'s value. */
function pathOf(doc: Text, node: SyntaxNode): string[] {
  const path: string[] = [];
  for (let at: SyntaxNode | null = node; at?.parent; at = at.parent) {
    const parent: SyntaxNode = at.parent;
    if (parent.name === "Property") {
      const name = parent.getChild("PropertyName");
      if (name && name !== at)
        try {
          path.unshift(String(JSON.parse(doc.sliceString(name.from, name.to))));
        } catch {
          return path;
        }
    } else if (parent.name === "Array" && VALUE_NODES.has(at.name)) {
      let index = 0;
      for (let item = parent.firstChild; item && item !== at; item = item.nextSibling)
        if (VALUE_NODES.has(item.name)) index++;
      path.unshift(String(index));
    }
  }
  return path;
}

/** Live values for a schema's `x-options.key` domain; the schema's own enum needs none. */
export type OptionSource = (key: string) => readonly string[] | undefined;

/**
 * Completion from the schema itself: property names the object declares and has not written,
 * and for a value its `enum`, its `examples`, and its `x-options` domain when a source answers.
 */
function schemaCompletion(schemaJson: string | undefined, options: () => OptionSource | undefined) {
  let root: SchemaNode | undefined;
  try {
    const parsed: unknown = schemaJson ? JSON.parse(schemaJson) : undefined;
    root = isNode(parsed) ? parsed : undefined;
  } catch {
    root = undefined;
  }
  return (context: CompletionContext): CompletionResult | null => {
    if (!root) return null;
    const doc = context.state.doc;
    const node = syntaxTree(context.state).resolveInner(context.pos, -1);
    if (node.name === "PropertyName" || (node.name === "Object" && context.explicit)) {
      const object = node.name === "Object" ? node : node.parent?.parent;
      if (!object) return null;
      const declared = schemaAt(root, pathOf(doc, object))?.properties;
      if (!isNode(declared)) return null;
      const written = new Set(
        object.getChildren("Property").flatMap((prop) => {
          const name = prop.getChild("PropertyName");
          return name && name !== node ? [doc.sliceString(name.from, name.to)] : [];
        }),
      );
      const inName = node.name === "PropertyName";
      return {
        from: inName ? node.from : context.pos,
        to: inName ? node.to : context.pos,
        options: Object.entries(declared)
          .filter(([key]) => !written.has(JSON.stringify(key)))
          .map(([key, child]) => ({
            label: JSON.stringify(key),
            type: "property",
            detail: isNode(child) && typeof child.type === "string" ? child.type : undefined,
            info:
              isNode(child) && typeof child.description === "string"
                ? child.description
                : undefined,
          })),
      };
    }
    if (!VALUE_NODES.has(node.name) || node.name === "Object" || node.name === "Array") return null;
    const governing = schemaAt(root, pathOf(doc, node));
    if (!governing) return null;
    const source = governing["x-options"];
    const domain = isNode(source) && typeof source.key === "string" ? options()?.(source.key) : [];
    const values = [
      ...(Array.isArray(governing.enum) ? governing.enum : []),
      ...(Array.isArray(governing.examples) ? governing.examples : []),
      ...(domain ?? []),
    ];
    if (values.length === 0) return null;
    return {
      from: node.from,
      to: node.to,
      options: [...new Set(values.map((item) => JSON.stringify(item)))].map((label) => ({
        label,
        type: "enum",
      })),
    };
  };
}

/**
 * The text a fresh request starts from: the example with the schema's declared defaults filled
 * in. Ajv applies the defaults, so the seed and the lint read one schema one way.
 */
const defaulting = new Ajv({ strict: false, useDefaults: true });
export function seedJson(schemaJson: string | undefined, exampleJson: string | undefined): string {
  let value: unknown = {};
  try {
    if (exampleJson) value = JSON.parse(exampleJson);
    if (schemaJson) defaulting.compile(readSchema(schemaJson))(value);
  } catch (error) {
    console.error("editor: seed could not be read", error);
  }
  return JSON.stringify(value, null, 2);
}

/** House paint: every value is a `base.css` token, so the editor follows the theme toggle. */
const houseTheme = EditorView.theme({
  "&": {
    color: "var(--pe-ink)",
    backgroundColor: "transparent",
    fontSize: "var(--type-small-size)",
    height: "100%",
  },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": {
    fontFamily: "var(--font-mono)",
    fontSizeAdjust: "var(--mono-adjust)",
    fontWeight: "var(--weight-mono)",
    lineHeight: "var(--type-small-line-height)",
  },
  ".cm-content": { padding: "8px 0", caretColor: "var(--pe-ink)" },
  ".cm-line": { padding: "0 12px 0 4px" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--pe-ink)" },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground":
    { backgroundColor: "color-mix(in srgb, var(--pe-ink) 18%, transparent)" },
  ".cm-activeLine": { backgroundColor: "transparent" },
  "&.cm-focused .cm-activeLine": { backgroundColor: "var(--pe-hover)" },
  ".cm-gutters": {
    backgroundColor: "transparent",
    color: "var(--pe-ink-mute)",
    border: "none",
    borderRight: "1px solid var(--pe-line)",
  },
  ".cm-activeLineGutter": { backgroundColor: "transparent", color: "var(--pe-ink)" },
  ".cm-lineNumbers .cm-gutterElement": { padding: "0 6px 0 8px", minWidth: "2ch" },
  ".cm-foldGutter .cm-gutterElement": { padding: "0 2px", cursor: "pointer" },
  ".cm-foldPlaceholder": {
    backgroundColor: "var(--pe-recess)",
    border: "1px solid var(--pe-line)",
    color: "var(--pe-ink-2)",
    borderRadius: "var(--radius)",
  },
  // Selection and matching are fills, never a hue and never a second frame.
  "&.cm-focused .cm-matchingBracket": { backgroundColor: "var(--pe-select)" },
  "&.cm-focused .cm-nonmatchingBracket": { backgroundColor: "transparent" },
  // The one hue here is alarm: the world (the schema) disagrees with this value.
  ".cm-lintRange-error": {
    backgroundImage: "none",
    textDecoration: "underline wavy var(--pe-alarm)",
    textDecorationSkipInk: "none",
    textUnderlineOffset: "3px",
  },
  ".cm-lint-marker-error": {
    content: "none",
    width: "6px",
    height: "6px",
    margin: "0 3px",
    borderRadius: "50%",
    backgroundColor: "var(--pe-alarm)",
  },
  ".cm-gutter-lint": { width: "12px" },
  ".cm-gutter-lint .cm-gutterElement": { padding: "0", display: "flex", alignItems: "center" },
  ".cm-tooltip": {
    backgroundColor: "var(--pe-artifact)",
    color: "var(--pe-ink)",
    border: "1px solid var(--pe-line-2)",
    borderRadius: "var(--radius)",
    boxShadow: "var(--shadow-float)",
    fontFamily: "var(--font-body)",
    fontSize: "var(--type-small-size)",
  },
  ".cm-diagnostic": { padding: "3px 8px", marginLeft: "0" },
  ".cm-diagnostic-error": { borderLeft: "2px solid var(--pe-alarm)" },
  ".cm-diagnosticSource": {
    fontFamily: "var(--font-mono)",
    color: "var(--pe-ink-mute)",
    opacity: "1",
  },
  ".cm-tooltip-autocomplete ul li[aria-selected]": {
    backgroundColor: "var(--pe-select)",
    color: "var(--pe-ink)",
  },
});

/** Token roles match the read-only `Code` block (`code.css`): keys lead, values stay quiet. */
const houseHighlight = HighlightStyle.define([
  { tag: tags.propertyName, color: "var(--pe-ink)", fontWeight: "var(--weight-medium)" },
  { tag: tags.string, color: "var(--pe-ink-2)" },
  { tag: tags.number, color: "var(--pe-commit)" },
  { tag: [tags.bool, tags.null], color: "var(--pe-caution)" },
  { tag: [tags.punctuation, tags.separator, tags.bracket], color: "var(--pe-ink-mute)" },
  { tag: tags.invalid, color: "var(--pe-alarm)" },
]);

export interface CodeEditorProps {
  value: string;
  /** Absent means read-only: the document can be selected, folded and copied, never changed. */
  onChange?: (next: string) => void;
  /** The C#-owned JSON Schema text. Violations show inline; the editor refuses nothing. */
  schema?: string;
  /** Every lint pass reports here, so a head can state the count the gutter shows. */
  onProblems?: (problems: readonly JsonProblem[]) => void;
  /** Answers a schema's `x-options` domains for completion. */
  options?: OptionSource;
  "aria-label": string;
  className?: string;
}

/**
 * Controlled CodeMirror 6 JSON editor. No head, no frame: a caller that wants the chrome wraps
 * it in `ArtifactFrame`, as with `Code`.
 */
export function CodeEditor({
  value,
  onChange,
  schema,
  onProblems,
  options,
  className,
  "aria-label": label,
}: CodeEditorProps) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const syncing = useRef(false);
  const live = useRef({ onChange, onProblems, options });
  live.current = { onChange, onProblems, options };
  const schemaRef = useRef(schema);
  schemaRef.current = schema;
  const slots = useMemo(() => ({ lint: new Compartment(), write: new Compartment() }), []);
  const readOnly = onChange === undefined;
  const schemaExtensions = (schemaJson: string | undefined): Extension => [
    schemaLint(schemaJson),
    autocompletion({ override: [schemaCompletion(schemaJson, () => live.current.options)] }),
  ];

  useEffect(() => {
    if (!host.current) return;
    const editor = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: value,
        extensions: [
          lineNumbers(),
          foldGutter(),
          lintGutter(),
          history(),
          drawSelection(),
          indentOnInput(),
          bracketMatching(),
          closeBrackets(),
          highlightActiveLine(),
          json(),
          syntaxHighlighting(houseHighlight),
          houseTheme,
          keymap.of([
            ...closeBracketsKeymap,
            ...defaultKeymap,
            ...historyKeymap,
            ...foldKeymap,
            ...lintKeymap,
            indentWithTab,
          ]),
          EditorState.tabSize.of(2),
          EditorView.contentAttributes.of({ "aria-label": label, spellcheck: "false" }),
          slots.lint.of(schemaExtensions(schema)),
          slots.write.of([EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)]),
          EditorView.updateListener.of((update) => {
            if (update.docChanged && !syncing.current)
              live.current.onChange?.(update.state.doc.toString());
            if (update.docChanged)
              live.current.onProblems?.(jsonProblems(update.state, schemaRef.current));
          }),
        ],
      }),
    });
    view.current = editor;
    live.current.onProblems?.(jsonProblems(editor.state, schemaRef.current));
    return () => {
      editor.destroy();
      view.current = null;
    };
    // The view is built once; value, schema and writability reach it through the effects below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const editor = view.current;
    if (!editor || editor.state.doc.toString() === value) return;
    syncing.current = true;
    try {
      editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: value } });
    } finally {
      syncing.current = false;
    }
  }, [value]);

  useEffect(() => {
    const editor = view.current;
    if (!editor) return;
    editor.dispatch({ effects: slots.lint.reconfigure(schemaExtensions(schema)) });
    live.current.onProblems?.(jsonProblems(editor.state, schema));
  }, [schema, slots]);

  useEffect(() => {
    view.current?.dispatch({
      effects: slots.write.reconfigure([
        EditorState.readOnly.of(readOnly),
        EditorView.editable.of(!readOnly),
      ]),
    });
  }, [readOnly, slots]);

  return <div ref={host} data-code-editor="" className={className} />;
}

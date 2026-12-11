/** editor falsifiers (src/editor/SPEC.md as amended by COHESION "Editor port rulings"), against the generated catalog. */
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import {
  CompletionContext,
  completionStatus,
  currentCompletions,
  startCompletion,
} from "@codemirror/autocomplete";
import { json } from "@codemirror/lang-json";
import { forEachDiagnostic } from "@codemirror/lint";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { undo } from "@codemirror/commands";
import { hostOpCatalog } from "@pe/host-contracts/catalog";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { Ajv } from "ajv";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  Code,
  JsonEditor,
  problemsOf,
  seedText,
  stringify,
  type Problem,
} from "../src/editor/index.tsx";
import { complete } from "../src/editor/json-editor.tsx";
import { press, type CommandName } from "../src/write/index.tsx";

afterEach(cleanup);

const op = (key: string) => hostOpCatalog.find((o) => o.key === key)!;
const families = op("revit.catalog.loaded-families");
const schema = families.requestSchemaJson;
const example = families.requestExamples![0]!.json;
/** The swatch's miswrite: first key set to 42 plus an unknown key (design-system/mount.tsx). */
const miswrite = JSON.stringify({ ...JSON.parse(example), filter: 42, notAField: true }, null, 2);

const labels = (doc: string, options?: (k: string) => readonly string[] | undefined) => {
  const pos = doc.indexOf("|");
  const state = EditorState.create({ doc: doc.replace("|", ""), extensions: json() });
  const props = { value: "", onChange() {}, schema, options, "aria-label": "t" };
  return (
    complete(new CompletionContext(state, pos, true), props)?.options.map((o) => o.label) ?? []
  );
};

describe("F1 problemsOf on the generated schema", () => {
  it("the op's own example is valid", () => expect(problemsOf(example, schema)).toEqual([]));
  it("the miswrite is exactly two problems on the nodes their paths name", () => {
    const found = problemsOf(miswrite, schema);
    expect(found.map((p) => [p.path, p.message])).toEqual([
      ["/filter", "must be object"],
      ["/notAField", "unknown property"],
    ]);
    expect(found.map((p) => miswrite.slice(p.from, p.to))).toEqual(["42", '"notAField"']);
  });
});

describe("kit bug 3: a union reports its closest branch once", () => {
  const doc = '{ "filter": { "familyNames": 5 }, "projection": "Rows" }';
  it("Ajv itself reports the union, the null branch and the real branch", () => {
    const check = new Ajv({ strict: false, allErrors: true, allowUnionTypes: true }).compile({
      ...JSON.parse(schema),
      $schema: undefined,
    });
    check(JSON.parse(doc));
    expect(check.errors!.length).toBeGreaterThanOrEqual(5);
  });
  it("problemsOf keeps one per violation", () =>
    expect(problemsOf(doc, schema).map((p) => [p.path, p.message])).toEqual([
      ["/filter/familyNames", "must be array"],
      ["/projection", "must be object"],
    ]));
});

describe("kit bug 1: the schema walk passes the null branch of oneOf [null, $ref]", () => {
  it("an explicit request in an empty filter lists every key", () =>
    expect(labels('{ "filter": {|} }')).toHaveLength(5));
  it("keys inside filter come from LoadedFamiliesFilter", () => {
    expect(labels('{ "filter": { "familyNames": [], "|" } }')).toEqual([
      '"familyNameContains"',
      '"categoryNames"',
      '"categoryNameContains"',
      '"placementScope"',
    ]);
  });
  it("an enum behind oneOf [$ref] completes", () =>
    expect(labels('{ "filter": { "placementScope": "|" } }')).toEqual([
      '"AllLoaded"',
      '"PlacedOnly"',
      '"UnplacedOnly"',
    ]));
});

describe("kit bug 2: an array's items inherit its x-options", () => {
  const options = (k: string) => (k === "family-names" ? ["M_Duct", "Air Terminal"] : undefined);
  it("a familyNames item offers the caller's domain", () =>
    expect(labels('{ "filter": { "familyNames": ["|"] } }', options)).toEqual([
      '"M_Duct"',
      '"Air Terminal"',
    ]));
  it("an empty array offers it too; an unread domain offers nothing", () => {
    expect(labels('{ "filter": { "familyNames": [|] } }', options)).toHaveLength(2);
    expect(labels('{ "filter": { "familyNames": ["|"] } }')).toEqual([]);
  });
  it("a suggestion never restricts", () =>
    expect(problemsOf('{ "filter": { "familyNames": ["Not In Any Domain"] } }', schema)).toEqual(
      [],
    ));
});

describe("blank text and syntax", () => {
  it("blank text is no request, not an invalid one", () => {
    expect(problemsOf("", schema)).toEqual([]);
    expect(problemsOf("  \n\t", schema)).toEqual([]);
  });
  it("a syntax failure is one problem and skips the schema", () => {
    const found = problemsOf('{ "filter": 42, }', schema);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ path: "" });
  });
});

describe("seedText", () => {
  const resolve = op("revit.resolve.family-instances");
  it("fills the schema's defaults into the safe default request", () =>
    expect(JSON.parse(seedText(resolve.requestSchemaJson, "{}"))).toEqual({ maxResults: 500 }));
  it("an unreadable example seeds {} with defaults; no schema seeds the example", () => {
    expect(JSON.parse(seedText(resolve.requestSchemaJson, "{ nope"))).toEqual({ maxResults: 500 });
    expect(seedText(undefined, example)).toBe(JSON.stringify(JSON.parse(example), null, 2));
  });
});

describe("stringify", () => {
  it("is JSON.stringify(v, null, 2) for plain data and stable through a round trip", () => {
    const v = JSON.parse(example);
    expect(stringify(v)).toBe(JSON.stringify(v, null, 2));
    expect(stringify(JSON.parse(stringify(v)))).toBe(stringify(v));
  });
  it("never throws: cycle, bigint, undefined; a shared non-cyclic reference is not a cycle", () => {
    const shared = { a: 1 };
    const cyclic: Record<string, unknown> = { shared, again: shared, n: 2n };
    cyclic.self = cyclic;
    expect(JSON.parse(stringify(cyclic))).toEqual({
      shared: { a: 1 },
      again: { a: 1 },
      n: "2n",
      self: "[circular]",
    });
    expect(stringify(undefined)).toBe("undefined");
  });
});

describe("JsonEditor mounted", () => {
  const view = () => EditorView.findFromDOM(document.querySelector(".cm-editor")!)!;
  it("F2: diagnostics land on 42 and the unknown key; onProblems names the paths", async () => {
    const seen = vi.fn<(p: readonly Problem[]) => void>();
    render(
      <JsonEditor
        value={miswrite}
        onChange={() => {}}
        schema={schema}
        onProblems={seen}
        aria-label="r"
      />,
    );
    await waitFor(() => expect(seen).toHaveBeenCalled());
    const spans: string[] = [];
    forEachDiagnostic(view().state, (_d, from, to) => spans.push(miswrite.slice(from, to)));
    expect(spans).toEqual(["42", '"notAField"']);
    expect(seen.mock.lastCall![0].map((p) => p.path)).toEqual(["/filter", "/notAField"]);
  });
  it("F3 through CodeMirror's own completion: a closed empty key and a closed empty value both offer", async () => {
    const domain = (k: string) => (k === "family-names" ? ["M_Duct"] : undefined);
    const offered = async (doc: string) => {
      const { unmount } = render(
        <JsonEditor
          value={doc.replace("|", "")}
          onChange={() => {}}
          schema={schema}
          options={domain}
          aria-label="r"
        />,
      );
      const v = view();
      act(() => v.dispatch({ selection: { anchor: doc.indexOf("|") } }));
      act(() => void startCompletion(v));
      await waitFor(() => expect(completionStatus(v.state)).toBe("active"));
      const got = currentCompletions(v.state).map((c) => c.label);
      unmount();
      return got;
    };
    expect(await offered('{ "filter": { "placementScope": "PlacedOnly", "|" } }')).toContain(
      '"familyNames"',
    );
    expect(await offered('{ "filter": { "placementScope": "|" } }')).toHaveLength(3);
    expect(await offered('{ "filter": { "familyNames": ["|"] } }')).toEqual(['"M_Duct"']);
  });
  it("F5: an equal value keeps history; a different value is one undo step", () => {
    const changed = vi.fn<(text: string) => void>();
    let set!: (v: string) => void;
    function Host() {
      const [v, setV] = useState("{}");
      set = setV;
      return (
        <JsonEditor
          value={v}
          aria-label="r"
          onChange={(text) => {
            changed(text);
            setV(text);
          }}
        />
      );
    }
    render(<Host />);
    const v = view();
    act(() => v.dispatch({ changes: { from: 1, insert: ' "a": 1 ' } }));
    act(() => set('{ "a": 1 }'));
    expect(v.state.doc.toString()).toBe('{ "a": 1 }');
    act(() => set('{ "a": 2 }'));
    expect(v.state.doc.toString()).toBe('{ "a": 2 }');
    expect(changed.mock.calls).toEqual([['{ "a": 1 }']]);
    act(() => void undo(v));
    expect(v.state.doc.toString()).toBe('{ "a": 1 }');
    act(() => void undo(v));
    expect(v.state.doc.toString()).toBe("{}");
  });
});

describe("Code", () => {
  it("paints JSON token kinds; past 64 KB paints none; plain text never", () => {
    const { container, rerender } = render(<Code code={example} lang="json" />);
    const kinds = new Set([...container.querySelectorAll("pre span")].map((s) => s.className));
    expect(kinds).toEqual(new Set(["tk-mark", "tk-key", "tk-string", "tk-number"]));
    const big = stringify(Array.from({ length: 4000 }, (_, i) => ({ i, name: "x".repeat(4) })));
    expect(big.length).toBeGreaterThan(65_536);
    rerender(<Code code={big} lang="json" />);
    expect(container.querySelectorAll("pre span")).toHaveLength(0);
    rerender(<Code code={example} lang="plaintext" />);
    expect(container.querySelectorAll("pre span")).toHaveLength(0);
  });
  it("head words; the copy press lands 'copied' on its own outcome slot", async () => {
    const writeText = vi.fn(async (_: string) => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    render(<Code code={"a\nb"} lang="plaintext" lines={1} />);
    expect(screen.getByText("plaintext")).toBeTruthy();
    expect(screen.getByText("2 lines")).toBeTruthy();
    expect(screen.getByRole("button", { name: "show all" })).toBeTruthy();
    // jsdom fires no `command` event for a click; the real click is the browser drive's E3.
    const copy = screen.getByRole("button", { name: "copy plaintext" });
    await act(async () => void (await press(copy.getAttribute("command") as CommandName, "human")));
    expect(writeText).toHaveBeenCalledWith("a\nb");
    await waitFor(() =>
      expect(document.querySelector("[data-outcome=ok]")?.textContent).toBe("copied"),
    );
  });
});

it("the pure half imports with no window", () => {
  const run = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `await import(${JSON.stringify(join(import.meta.dirname, "..", "src", "editor", "json.ts"))});`,
    ],
    { cwd: join(import.meta.dirname, ".."), encoding: "utf8" },
  );
  expect(run.stderr).toBe("");
  expect(run.status).toBe(0);
});

// @vitest-environment jsdom
import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { bindFile, settingsRouteState, type RouteStatePatch } from "@pe/host-contracts/agent";
import { basisDoor, FileEditor, fileStage, type SavedFile } from "./file-editor";

afterEach(cleanup);

// jsdom cannot drive CodeMirror: the editor's text is a plain textarea here.
vi.mock("@pe/ui/editor", () => ({
  problemsOf: () => [],
  JsonEditor: (p: { value: string; onChange: (text: string) => void }) => (
    <textarea aria-label="json" value={p.value} onChange={(e) => p.onChange(e.target.value)} />
  ),
}));

const saved = { text: '{\n  "a": 1\n}', sha256: "now" };
const doc = (value: object) => settingsRouteState.schema.parse(value);

test("no Work stages nothing: the candidate is the saved file", () => {
  expect(fileStage(undefined, saved)).toMatchObject({
    text: saved.text,
    staged: [],
    authors: [],
    drift: false,
  });
});

test("staged edits build the candidate and keep human and Pea apart", () => {
  const stage = fileStage(
    doc({
      fields: {
        "": { edit: { value: '{"a":2}', by: "human" } },
        "/b": { edit: { value: 3, by: "pea" } },
      },
    }),
    saved,
  );
  expect(JSON.parse(stage.text)).toEqual({ a: 2, b: 3 });
  expect(stage).toMatchObject({ staged: ["", "/b"], authors: ["human", "pea"], error: null });
});

test("edits keep the basis they were staged on: a moved file is drift, never a rebase", () => {
  const file = { home: "user", path: "Settings/fans.json" };
  const stage = fileStage(
    doc({
      basis: { file, rawContent: '{"a":0}', sha256: "then" },
      fields: { "/a": { edit: { value: 5, by: "pea" } } },
    }),
    saved,
  );
  expect(stage).toMatchObject({ drift: true });
  expect(JSON.parse(stage.text)).toEqual({ a: 5 });
});

test("a candidate that cannot be built says why and shows the saved bytes", () => {
  const stage = fileStage(doc({ fields: { "": { edit: { delete: true, by: "human" } } } }), saved);
  expect(stage).toMatchObject({
    text: saved.text,
    error: "The root edit must contain exact raw text.",
  });
});

const file = { home: "user", path: "Settings/fans.json" } as const;
const basisOf = (sha256: string) => ({ file, rawContent: '{"a":0}', sha256 });

/** `FileEditor` over an in-memory Work: `apply` lands edit patches as the host would. */
function mount(initial: object, onDisk: SavedFile, adopt: () => string | null = () => null) {
  const calls: string[] = [];
  const seen: {
    doc?: ReturnType<typeof doc>;
    adopt?: () => void;
    move?: (disk: SavedFile) => void;
    error?: string;
  } = {};
  function Harness() {
    const [value, setValue] = useState(() => doc(initial));
    const [disk, setDisk] = useState(onDisk);
    seen.doc = value;
    seen.move = setDisk;
    seen.adopt = () => setValue({ ...value, basis: basisOf(disk.sha256!), fields: {} });
    const apply = async (patches: readonly RouteStatePatch[]) => {
      calls.push(`apply ${JSON.stringify(patches.map((patch) => patch.value))}`);
      const fields = { ...value.fields };
      for (const { path, value: edit } of patches)
        if (edit === null) delete fields[String(path[1])];
        else fields[String(path[1])] = { edit: { ...(edit as object), by: "human" } } as never;
      setValue({ ...value, fields });
      return { ok: true, revision: 2 } as const;
    };
    return (
      <FileEditor
        label="fans"
        work={{ key: bindFile(file), doc: value, apply }}
        saved={disk}
        adoptBasis={async (sha256) => (calls.push(`adopt ${sha256}`), adopt())}
        onOutcome={(outcome) => void (seen.error = outcome.ok ? undefined : outcome.error)}
      />
    );
  }
  render(<Harness />);
  const press = (name: string) => act(async () => screen.getByRole("button", { name }).click());
  const type = (text: string) =>
    fireEvent.change(screen.getByLabelText("json"), { target: { value: text } });
  return { calls, seen, press, type };
}

test("the first Stage adopts the saved file's basis before it stages the edit", async () => {
  const { calls, seen, press, type } = mount({}, { text: '{"a":0}', sha256: "sha-old" });
  type('{"a":1}');
  await press("Stage fans");
  expect(calls).toEqual(["adopt sha-old"]);
  act(() => seen.adopt!());
  await waitFor(() => expect(calls).toEqual(["adopt sha-old", 'apply [{"value":"{\\"a\\":1}"}]']));
  expect(seen.doc).toMatchObject({ basis: { sha256: "sha-old" }, fields: { "": {} } });
});

test("a refused adoption stages nothing and says why", async () => {
  const { calls, seen, press, type } = mount({}, { text: "{}", sha256: "sha-old" }, () => "no");
  type('{"a":1}');
  await press("Stage fans");
  expect(calls).toEqual(["adopt sha-old"]);
  expect(seen).toMatchObject({ error: "no", doc: { basis: null, fields: {} } });
});

test("a file that moves after Stage is drift on the staged basis, shown, never rebased", async () => {
  const disk = { text: '{"a":9}', sha256: "sha-new" };
  const staged = {
    basis: basisOf("sha-old"),
    fields: { "/a": { edit: { value: 5, by: "human" } } },
  };
  const { seen, press } = mount(staged, disk);
  expect(fileStage(seen.doc, disk)).toMatchObject({ drift: true });
  expect(screen.getByText(/changed on disk after these edits were staged/)).toBeTruthy();

  await press("Discard staged fans");
  expect(seen.doc!.fields).toEqual({});
  expect(fileStage(seen.doc, disk)).toMatchObject({ staged: [], drift: false, blocked: null });
});

test("Stage over a stale basis with nothing staged adopts the current bytes first", async () => {
  const disk = { text: "{}", sha256: "sha-new" };
  const { calls, press, type } = mount({ basis: basisOf("sha-old") }, disk);
  expect(fileStage(doc({ basis: basisOf("sha-old") }), disk).text).toBe(disk.text);
  type('{"a":1}');
  await press("Stage fans");
  expect(calls).toEqual(["adopt sha-new"]);
});

test("typing after Discard pins the bytes it began over: a file that moves again refuses", async () => {
  const staged = {
    basis: basisOf("sha-old"),
    fields: { "/a": { edit: { value: 5, by: "human" } } },
  };
  const refusal = "The settings file changed; read it and adopt the current bytes";
  const { calls, seen, press, type } = mount(
    staged,
    { text: '{"a":9}', sha256: "sha-new" },
    () => refusal,
  );
  await press("Discard staged fans");
  // The editor shows the file as it is now, never the stale basis the discarded edits sat on.
  expect(screen.getByLabelText<HTMLTextAreaElement>("json").value).toBe('{"a":9}');

  type('{"a":10}');
  act(() => seen.move!({ text: '{"a":11}', sha256: "sha-newer" }));
  await press("Stage fans");
  // The adoption carries the hash the typing began over, so the host refuses the moved file.
  expect(calls).toEqual(["apply [null]", "adopt sha-new"]);
  expect(seen).toMatchObject({ error: refusal, doc: { basis: { sha256: "sha-old" }, fields: {} } });
});

test("basisDoor pins an absent file as a null hash", async () => {
  const run = vi.fn(async () => ({ kind: "done", id: "1", result: null }) as const);
  const key = bindFile(file);
  expect(await basisDoor(run, { key, revision: 3 })(null)).toBeNull();
  expect(run).toHaveBeenCalledWith({ sha256: null, work: { key, revision: 3 } });
});

test("edits staged with no basis are blocked until discarded", () => {
  const stage = fileStage(doc({ fields: { "/a": { edit: { value: 5, by: "pea" } } } }), saved);
  expect(stage).toMatchObject({ drift: false, blocked: expect.stringContaining("discard") });
});

import { expect, test } from "vite-plus/test";
import { settingsRouteState } from "@pe/host-contracts/agent";
import { fileStage } from "./file-editor";

const saved = { text: '{\n  "a": 1\n}', sha256: "now" };
const doc = (value: object) => settingsRouteState.schema.parse(value);

test("no Work stages nothing: the candidate is the saved file on its own hash", () => {
  expect(fileStage(undefined, saved)).toMatchObject({
    text: saved.text,
    staged: [],
    authors: [],
    drift: false,
    expectedSha256: "now",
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
  expect(stage).toMatchObject({ drift: true, expectedSha256: "then" });
  expect(JSON.parse(stage.text)).toEqual({ a: 5 });
});

test("a candidate that cannot be built says why and shows the saved bytes", () => {
  const stage = fileStage(doc({ fields: { "": { edit: { delete: true, by: "human" } } } }), saved);
  expect(stage).toMatchObject({
    text: saved.text,
    error: "The root edit must contain exact raw text.",
  });
});

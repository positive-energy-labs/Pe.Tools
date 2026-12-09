import { expect, test } from "vite-plus/test";

import { jsonTextProblems, seedJson } from "../src/components/lang/editor";

// Shaped as the C# generator emits request schemas: draft-04 stamp, closed object, a default.
const SCHEMA = JSON.stringify({
  $schema: "http://json-schema.org/draft-04/schema#",
  type: "object",
  additionalProperties: false,
  required: ["key"],
  properties: {
    key: { type: "string" },
    limit: { type: "integer", default: 25 },
    filter: { type: "object", properties: { names: { type: "array", items: { type: "string" } } } },
  },
});

const marked = (text: string, problem: { from: number; to: number }) =>
  text.slice(problem.from, problem.to);

test("each schema violation lands on the value or key that is wrong", () => {
  const text = '{\n  "key": 5,\n  "nope": true,\n  "filter": { "names": ["a", 7] }\n}';
  const problems = jsonTextProblems(text, SCHEMA);
  expect(problems.map((problem) => [problem.path, marked(text, problem)])).toEqual([
    ["", '"nope"'],
    ["/key", "5"],
    ["/filter/names/1", "7"],
  ]);
});

test("a missing required key marks the object that should hold it", () => {
  const [problem] = jsonTextProblems("{}", SCHEMA);
  expect(problem).toMatchObject({ path: "", message: 'missing required "key"', from: 0, to: 1 });
});

test("a syntax failure is the only problem, inside the document", () => {
  const text = '{ "key": ';
  const problems = jsonTextProblems(text, SCHEMA);
  expect(problems).toHaveLength(1);
  expect(problems[0]!.from).toBeLessThanOrEqual(text.length);
  expect(Number.isInteger(problems[0]!.to)).toBe(true);
});

test("empty text and schemaless JSON are not problems", () => {
  expect(jsonTextProblems("  ", SCHEMA)).toEqual([]);
  expect(jsonTextProblems('{ "anything": 1 }')).toEqual([]);
});

test("a seed is the example with the schema's defaults filled in", () => {
  expect(JSON.parse(seedJson(SCHEMA, '{ "key": "category-names" }'))).toEqual({
    key: "category-names",
    limit: 25,
  });
});

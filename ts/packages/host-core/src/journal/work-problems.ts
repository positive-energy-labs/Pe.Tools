import type { WorkPath, WorkProblem } from "@pe/host-contracts/agent";
import type { z } from "zod";
import { canonicalJson, changedPaths, overlaps, setAt, valueAt } from "./json.ts";

type ProblemsOf = (doc: unknown) => readonly WorkProblem[];

export function schemaProblems(schema: z.ZodType, doc: unknown): WorkProblem[] {
  const parsed = schema.safeParse(doc);
  if (parsed.success) return [];
  return parsed.error.issues.flatMap((issue) => {
    const path = issue.path as (string | number)[];
    return issue.code === "unrecognized_keys"
      ? issue.keys.map((key) => ({ path: [...path, key], message: "Unknown field" }))
      : [{ path, message: issue.message }];
  });
}

export const problemText = ({ path, message }: WorkProblem) =>
  path.length ? `${path.join(".")}: ${message}` : message;

const throughEdit = (path: WorkPath): WorkPath => {
  const edit = path.findIndex((key) => key === "edit" || key === "suggestion");
  return edit < 0 ? path : path.slice(0, edit + 1);
};

const touchedCells = (prior: unknown, next: unknown) => changedPaths(prior, next).map(throughEdit);

export const parsedEdits = (prior: unknown, next: unknown, parsed: unknown): unknown =>
  touchedCells(prior, next).reduce<unknown>((doc, path) => {
    const value = valueAt(parsed, path);
    return value === undefined ? doc : setAt(doc, path, value);
  }, next);

export function introducedProblem(
  problemsOf: ProblemsOf,
  prior: unknown,
  next: unknown,
): WorkProblem | undefined {
  const problems = problemsOf(next);
  if (!problems.length || prior === undefined) return problems[0];
  const held = new Set(problemsOf(prior).map(canonicalJson));
  const touched = touchedCells(prior, next);
  return problems.find(
    (problem) =>
      !held.has(canonicalJson(problem)) ||
      touched.some((path) => path.length <= problem.path.length && overlaps(path, problem.path)),
  );
}

function heldCell(doc: unknown, path: WorkPath): WorkPath {
  const edit = path.findIndex((key) => key === "edit" || key === "suggestion");
  let cell = edit > 0 ? path.slice(0, edit) : path;
  while (
    cell.length &&
    (valueAt(doc, cell) === undefined || Array.isArray(valueAt(doc, cell.slice(0, -1))))
  )
    cell = cell.slice(0, -1);
  return cell;
}

export function usableWork(problemsOf: ProblemsOf, doc: unknown): unknown {
  let usable = doc;
  for (;;) {
    const cells = problemsOf(usable).map(({ path }) => heldCell(usable, path));
    if (!cells.length) return usable;
    if (cells.some((cell) => !cell.length)) return null;
    usable = cells.reduce(
      (at, cell) => (valueAt(at, cell) === undefined ? at : setAt(at, cell, undefined)),
      usable,
    );
  }
}

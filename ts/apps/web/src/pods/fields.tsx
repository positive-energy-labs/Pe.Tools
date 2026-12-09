import { z } from "zod";
import { settingsRouteState } from "@pe/host-contracts/agent";
import { podsValue } from "../../../../packages/host-contracts/src/agent/pods-read.ts";

type Value = z.output<typeof podsValue>;
const pointer = (key: string) => `/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`;
const objectOf = (text: string | undefined) => {
  try {
    return (
      z.record(z.string(), z.unknown()).safeParse(JSON.parse((text ?? "").replace(/^\uFEFF/, "")))
        .data ?? null
    );
  } catch {
    return null;
  }
};
const hidden = (read: Value, under?: string) =>
  Object.entries(read.work?.fields ?? {})
    .filter(
      ([at, cell]) =>
        cell.edit &&
        (under === undefined
          ? at === "" || at.indexOf("/", 1) > 0 || cell.edit.delete
          : at.startsWith(`${under}/`)),
    )
    .map(([at, cell]) =>
      at === "" ? "the whole file as raw text" : cell.edit?.delete ? `delete ${at}` : at,
    );

export const fieldsEmpty = (raw: unknown) => {
  const read = raw === null ? null : podsValue.parse(raw);
  const ref = read?.scope;
  if (!ref?.pod || !ref.path) return "Pick a member on the left to edit its Work";
  if (!ref.path.endsWith(".json"))
    return `${ref.path} is source, not a JSON spec; pick a .json member`;
  if (!read?.member) return `Reading ${ref.pod} · ${ref.path}`;
  return objectOf(read.draft)
    ? null
    : "The draft is not a JSON object; Pea can repair it as raw text";
};

export const fieldsNote = (raw: unknown) => {
  const read = podsValue.parse(raw);
  const edits = read.scope.pod && read.member ? hidden(read) : [];
  return edits.length
    ? `Save also writes staged edits these cells do not show: ${edits.join(", ")}`
    : null;
};

/** The frozen binding Domain has no arbitrary JSON arm. Pod member values stay route-local,
 * over the same canonical Work cells and saved-file basis as before (BRIEF-NOTES S6). */
export function memberFields(raw: unknown, work?: unknown) {
  const read = podsValue.parse(raw);
  const doc = work === undefined ? read.work : settingsRouteState.schema.parse(work ?? {});
  const saved = objectOf(read.member?.content);
  return Object.keys((read.scope.pod && read.member && objectOf(read.draft)) || {}).map((key) => {
    const row = pointer(key),
      edit = doc?.fields[row]?.edit,
      beneath = hidden(read, row);
    const model = saved?.[key] ?? null;
    return {
      row,
      label: key,
      model,
      value: edit?.value ?? model,
      source: edit?.value !== undefined ? "work" : "model",
      ...(read.work?.basis
        ? {}
        : { refusal: "Open saved bytes before editing: this Work has no saved basis" }),
      ...(beneath.length
        ? { note: `Save also writes beneath this key: ${beneath.join(", ")}` }
        : {}),
    };
  });
}

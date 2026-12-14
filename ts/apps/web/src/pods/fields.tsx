import { z } from "zod";
import { settingsFieldPointer, type FileWorkDocument } from "@pe/host-contracts/agent";
import type { podsValue } from "@pe/host-contracts/agent/reads/pods";

const jsonObject = z.record(z.string(), z.unknown());
function objectOf(text: string) {
  try {
    return jsonObject.safeParse(JSON.parse(text.replace(/^\uFEFF/, ""))).data ?? null;
  } catch {
    return null;
  }
}

function editsHiddenFromGrid(
  doc: Pick<FileWorkDocument, "fields"> | null | undefined,
  under?: string,
) {
  return Object.entries(doc?.fields ?? {}).flatMap(([at, { edit }]) => {
    const hidden =
      under === undefined ? !at || at.includes("/", 1) || edit?.delete : at.startsWith(`${under}/`);
    return edit && hidden
      ? [!at ? "the whole file as raw text" : edit.delete ? `delete ${at}` : at]
      : [];
  });
}

/** The grid can display top-level fields. The file editor can display the whole draft. */
export function memberSheet(
  read: z.output<typeof podsValue> | undefined,
  work: FileWorkDocument | undefined,
) {
  const ref = read?.scope;
  const draft = read?.member ? objectOf(read.draft) : null;
  const empty =
    !ref?.pod || !ref.path
      ? "Pick a member on the left to edit its Work"
      : !ref.path.endsWith(".json")
        ? `${ref.path} is source, not a JSON spec; pick a .json member`
        : !read?.member
          ? `Reading ${ref.pod} · ${ref.path}`
          : draft
            ? null
            : "The draft is not a JSON object. Use the JSON editor to change it.";
  const doc = work ?? read?.work;
  const saved = read?.member ? objectOf(read.member.content) : null;
  const edits = editsHiddenFromGrid(doc);
  const cells = Object.keys(draft ?? {}).map((label) => {
    const row = settingsFieldPointer([label]);
    const edit = doc?.fields[row]?.edit;
    const beneath = editsHiddenFromGrid(doc, row);
    const model = saved?.[label] ?? null;
    return {
      row,
      label,
      model,
      value: edit?.value ?? model,
      staged: edit?.value !== undefined,
      note: beneath.length ? `Save also writes beneath this key: ${beneath.join(", ")}` : undefined,
    };
  });
  return {
    empty,
    cells,
    note: edits.length
      ? `Save also writes staged edits these cells do not show: ${edits.join(", ")}`
      : null,
    refusal: doc?.basis ? null : "Open saved bytes before editing: this Work has no saved basis",
  };
}

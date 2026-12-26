import {
  bindFile,
  canonicalRouteInput,
  cellTargetId,
  message,
  settingsFieldPointer,
  workKey,
  type CellEditRequest,
  type CellEditResult,
  type CellRefusal,
  type CellTarget,
  type CellWrite,
  type WorkHandle,
  type WorkKey,
} from "@pe/host-contracts/agent";
import { schemaOf, type Placement } from "@pe/host-contracts/agent/slots/sheet";
import { subjectCode } from "@pe/host-contracts/agent/subject-ref";
import type { Writer } from "@pe/host-core";
import { productCells, settingOwner } from "@pe/product-catalog/contracts";
import type { RouteWorkspace, StagedDraft } from "@pe/runtime";
import { openProject } from "./file-homes.ts";
import { settingsFileBytes } from "./settings-file-work.ts";
import { schemaOfData } from "./slots/sheet.ts";

type TextDomain = {
  readonly kind: string;
  readonly unit?: string;
  readonly fields?: Readonly<Record<string, TextDomain>>;
};
type Documents = Parameters<typeof openProject>[1];
type Taken = { readonly value: unknown } | { readonly clear: true } | { readonly refusal: string };

const PLAIN_NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;

export function readCellText(
  domain: TextDomain | undefined,
  text: string,
  accepts: (value: unknown) => boolean,
): Taken {
  const typed = text.trim();
  if (typed === "") return { clear: true };
  const fields = Object.entries(domain?.fields ?? {});
  if (fields.length === 1) {
    const [name, field] = fields[0]!;
    const inner = readCellText(field, typed, (value) => accepts({ [name]: value }));
    return "value" in inner ? { value: { [name]: inner.value } } : inner;
  }
  if (domain?.kind === "number")
    return PLAIN_NUMBER.test(typed)
      ? { value: Number(typed) }
      : {
          refusal: `"${typed}" is not a plain number. A value with a unit is read by Revit, and no Revit read it for this edit; type the number${domain.unit ? ` in ${domain.unit}` : ""}.`,
        };
  let parsed: unknown = typed;
  try {
    parsed = JSON.parse(typed);
  } catch {}
  return accepts(typed)
    ? { value: typed }
    : accepts(parsed)
      ? { value: parsed }
      : { refusal: `"${typed}" is not a value this cell takes` };
}

const taken = (
  edit: Exclude<CellWrite, { review: unknown }>,
  domain: TextDomain | undefined,
  accepts: (value: unknown) => boolean,
): Taken =>
  "drop" in edit
    ? { refusal: "This editor cannot drop a shared draft" }
    : "clear" in edit
      ? { clear: true }
      : "text" in edit
        ? readCellText(domain, edit.text, accepts)
        : edit.value === null || accepts(edit.value)
          ? edit
          : { refusal: `${JSON.stringify(edit.value)} is not a value this cell takes` };

export interface CellEditDeps {
  readonly workspace: RouteWorkspace;
  readonly documents: () => Promise<Documents>;
  readonly admit: (file: Extract<WorkKey, { binding: "file" }>["file"]) => Promise<string | null>;
  readonly closed: (route: string) => string | null;
}

export function cellEditor(deps: CellEditDeps) {
  return async (request: CellEditRequest, writer: Writer): Promise<CellEditResult> => {
    const refused: CellRefusal[] = [];
    const drafts = new Map<string, { -readonly [K in keyof StagedDraft]: StagedDraft[K] }>();
    const said = new Map<string, string>();
    const seen = (match: (key: WorkKey) => boolean) => request.seen.find(({ key }) => match(key));
    const put = (
      held: WorkHandle,
      target: CellTarget,
      patch: StagedDraft["cells"][number]["patches"][number],
      basis?: StagedDraft["basis"],
    ) => {
      const address = workKey(held.key);
      const draft = drafts.get(address) ?? { key: held.key, seen: held.revision, cells: [] };
      drafts.set(address, {
        ...draft,
        ...(basis !== undefined && { basis }),
        cells: [...draft.cells, { target, patches: [patch] }],
      });
    };
    const inDraft = (edit: CellWrite, product: string, cell: string, subject?: string) => {
      const held = seen((key) => key.route === product);
      if (!held) return `Read ${product} Work first and send the revision you saw`;
      const closed = deps.closed(product);
      if (closed) return closed;
      if (!deps.workspace.spec(product))
        return `Nothing here declares '${product}' Work. It stays readable, but cannot be changed.`;
      const sheet = deps.workspace.sheet(product);
      const path = [...cell.split("."), ...(subject === undefined ? [] : [subject])];
      if ("review" in edit) {
        put(held, edit.target, { path: [...path, "edit"], review: edit.review });
        return null;
      }
      const bound = sheet?.bindings[cell];
      const own = bound ? undefined : productCells(product)?.[cell];
      const shape = bound ? schemaOfData(bound.domain) : own && schemaOf(own.domain);
      const value = taken(
        edit,
        bound?.domain ?? own?.domain,
        (candidate) => shape?.safeParse(candidate).success ?? true,
      );
      if ("refusal" in value) return value.refusal;
      const staged = "clear" in value ? null : value.value;
      put(
        held,
        edit.target,
        sheet && !sheet.draft
          ? { path, value: staged }
          : { path: [...path, "edit"], value: staged === null ? null : { value: staged } },
      );
      return null;
    };
    const setting = async (edit: CellWrite, target: Extract<CellTarget, { at: "setting" }>) => {
      const owner = settingOwner(target.owner);
      const declared = owner?.at(target.path);
      if (!owner || !declared)
        return `No product declares the setting ${target.owner} ${target.path.join(".")}`;
      if (owner.managedBy) return `${target.owner} settings are changed through ${owner.managedBy}`;
      const shape = schemaOf(declared.domain);
      const value =
        "review" in edit
          ? edit
          : taken(edit, declared.domain, (candidate) => shape.safeParse(candidate).success);
      if ("refusal" in value) return value.refusal;
      if ("value" in value && !owner.accepts(target.path, value.value, target.tier))
        return declared.home.tiers.includes(target.tier)
          ? `${declared.label} does not take that value`
          : `${declared.label} is not set at the ${target.tier} tier`;
      const path = `Settings/${target.owner}.json`;
      const key =
        target.tier === "project"
          ? seen(
              (held) =>
                held.binding === "file" &&
                held.route === "settings" &&
                held.file.path === path &&
                held.file.home.startsWith("project:"),
            )?.key
          : bindFile({ home: target.tier, path });
      if (key?.binding !== "file") return "Open the project and read its settings file first";
      const held = seen((other) => workKey(other) === workKey(key));
      if (!held)
        return `Read the ${target.tier} ${target.owner} settings Work first and send the revision you saw`;
      const closed = await deps.admit(key.file);
      if (closed) return closed;
      const project =
        target.tier === "project" && openProject(key.file.home, await deps.documents());
      if (target.tier === "project" && !project) return "Open the project's model first";
      let basis: StagedDraft["basis"];
      try {
        const saved = settingsFileBytes({
          owner: target.owner,
          tier: target.tier,
          pointer: project ? project.pointer : null,
        });
        const read = { file: key.file, rawContent: saved.rawContent ?? "{}", sha256: saved.sha256 };
        basis = (stored) => {
          const { basis: held, fields = {} } = stored as {
            basis?: unknown;
            fields?: Record<string, { edit?: unknown } | undefined>;
          };
          return held && Object.values(fields).some((field) => field?.edit != null)
            ? undefined
            : read;
        };
      } catch (error) {
        return message(error);
      }
      put(
        held,
        target,
        {
          path: ["fields", settingsFieldPointer([...target.path]), "edit"],
          ...("review" in value
            ? { review: value.review }
            : { value: "clear" in value ? null : { value: value.value } }),
        },
        basis,
      );
      return null;
    };
    for (const edit of request.edits) {
      const { target } = edit;
      const id = cellTargetId(target);
      const { target: _target, ...input } = edit;
      const was = said.get(id);
      said.set(id, canonicalRouteInput(input));
      let reason: string | null = null;
      if (was !== undefined) {
        if (was !== said.get(id)) reason = "One cell was given two different values";
      } else if (request.into?.kind === "alternative")
        reason = "This editor cannot stage into an alternative";
      else if ("canonical" in target) reason = "This editor cannot stage a resolved parameter";
      else if ("review" in edit && edit.expectedVersion !== undefined)
        reason = "This editor cannot verify a suggestion version";
      else if (target.at === "setting") reason = await setting(edit, target);
      else if (target.at === "cell")
        reason = inDraft(edit, target.product, target.cell, target.subject);
      else {
        const product = request.product;
        const cells = Object.entries<{ readonly home: Placement }>(
          (product && (deps.workspace.sheet(product)?.bindings ?? productCells(product))) || {},
        ).filter(([, b]) => b.home.at === "parameter" && b.home.parameter === target.parameter);
        reason = !product
          ? "Name the product whose draft holds this parameter"
          : cells.length !== 1
            ? `${product} declares ${cells.length || "no"} cells on the parameter ${target.parameter}`
            : inDraft(
                edit,
                product,
                cells[0]![0],
                subjectCode({ keyKind: "UniqueId", key: target.element }),
              );
      }
      if (reason) refused.push({ target, reason });
    }
    if (refused.length)
      return {
        ok: false,
        kind: "refused",
        error: "A cell was refused. Nothing was staged.",
        hint: refused.map(({ reason }) => reason).join(" "),
        cells: refused,
      };
    return deps.workspace.stage([...drafts.values()], writer, {
      id: request.meta.gestureId,
      label: request.label ?? `Edit ${said.size === 1 ? "1 cell" : `${said.size} cells`}`,
    });
  };
}

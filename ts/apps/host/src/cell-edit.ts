import {
  bindFile,
  canonicalTargetKey,
  PARAMETER_VALUES_ROUTE,
  measuredValueSchema,
  type DocumentKey,
  type CanonicalTarget,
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
import { schemaOf } from "@pe/host-contracts/agent/slots/sheet";
import type {
  RevitDetailParameterValues,
  RevitResolveUnitValue,
} from "@pe/host-contracts/generated";
import { RequestIdentity, RevitRead, RevitFleet, type Writer } from "@pe/host-core";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { Effect } from "effect";
import type { RunAdmission } from "./catalog/families-admission.ts";
import { productCells, settingOwner } from "@pe/product-catalog/contracts";
import type { RouteWorkspace, StagedDraft } from "@pe/runtime";
import { openProject } from "./file-homes.ts";
import { keptSays } from "./kept.ts";
import { settingsFileBytes } from "./settings-file-work.ts";
import { schemaOfData } from "./slots/sheet.ts";

type TextDomain = {
  readonly kind: string;
  readonly unit?: string;
  readonly fields?: Readonly<Record<string, TextDomain>>;
};
type Documents = Parameters<typeof openProject>[1];
type Taken =
  | { readonly value: unknown }
  | { readonly drop: true }
  | { readonly clear: true }
  | { readonly refusal: string };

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
  if (domain?.kind === "number") {
    const number = domain.unit && measured(typed, domain.unit);
    if (number) return { value: Number(number.value) };
    return isPlainNumber(typed)
      ? { value: Number(typed) }
      : {
          refusal: `"${typed}" is not a plain number. A value with a unit is read by Revit, and no Revit read it for this edit; type the number${domain.unit ? ` in ${domain.unit}` : ""}.`,
        };
  }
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
    ? { drop: true }
    : "clear" in edit
      ? { clear: true }
      : "text" in edit
        ? readCellText(domain, edit.text, accepts)
        : edit.value === null || accepts(edit.value)
          ? edit
          : { refusal: `${JSON.stringify(edit.value)} is not a value this cell takes` };

type Detail = RevitDetailParameterValues.Res.Response;
type Edit = RevitDetailParameterValues.Req.ParameterValueEdit;
type Observation = RevitDetailParameterValues.Res.ParameterTarget;
type UnitReq = RevitResolveUnitValue.Req.Request;
type UnitRes = RevitResolveUnitValue.Res.Response;
type ParameterReads = {
  detail: (edits: Edit[]) => Promise<Detail>;
  parse: (request: UnitReq) => Promise<UnitRes>;
};

const units: Record<string, [string, number]> = {
  in: ["in", 1],
  '"': ["in", 1],
  ft: ["in", 12],
  "'": ["in", 12],
  mm: ["in", 1 / 25.4],
  cm: ["in", 10 / 25.4],
  m: ["in", 1000 / 25.4],
  cfm: ["CFM", 1],
  "ft³/min": ["CFM", 1],
  "l/s": ["CFM", 60 / 28.316846592],
  "m³/s": ["CFM", 60000 / 28.316846592],
  "m³/h": ["CFM", 1000 / 28.316846592 / 60],
  pa: ["Pa", 1],
  kpa: ["Pa", 1000],
  "in-wg": ["Pa", 249.08891],
};
const normalizedNumber = (value: number) => String(Number(value.toPrecision(15)));
const isPlainNumber = (text: string) => PLAIN_NUMBER.test(text) && Number.isFinite(Number(text));
function measured(text: string, into?: string) {
  const feet = /^([+-]?)(\d+)\s*'\s*(\d+(?:\.\d+)?)\s*"$/.exec(text);
  const input = feet
    ? `${(feet[1] === "-" ? -1 : 1) * (Number(feet[2]) * 12 + Number(feet[3]))} in`
    : text;
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*(.+)$/i.exec(input);
  if (!match) return;
  const from = units[match[2]!.toLowerCase().replace("3", "³")];
  const to = into ? units[into.toLowerCase().replace("3", "³")] : undefined;
  if (!from || (into && from[0] !== to?.[0])) return;
  const value = (Number(match[1]) * from[1]) / (to?.[1] ?? 1);
  if (Number.isFinite(value)) return { value: normalizedNumber(value), unit: into ?? from[0] };
}

async function parameterValue(
  edit: Exclude<CellWrite, { review: unknown } | { drop: unknown }>,
  observed?: Observation,
  reads?: ParameterReads | null,
) {
  if ("clear" in edit) return { delete: true };
  const input = "text" in edit ? edit.text : edit.value;
  const typed = measuredValueSchema.strict().safeParse(input).data;
  if (!typed && typeof input !== "string" && typeof input !== "number")
    throw Error("Use a parameter value, clear, or drop");
  if (observed?.storageType === "String") {
    if (typed) throw Error("A text parameter takes no unit");
    return { value: String(input) };
  }
  const text = typed ? `${typed.value} ${typed.unit}` : String(input).trim();
  const display = observed?.displayUnit;
  if (display?.refusal) throw Error(display.refusal);
  if (typed && typed.unit === display?.typeId && isPlainNumber(typed.value))
    return { value: { value: normalizedNumber(Number(typed.value)), unit: typed.unit } };
  if (reads && display?.typeId) {
    const unit = display.typeId;
    const answer = await reads.parse({ text, spec: display.specTypeId, unit });
    if (!answer.ok || answer.value == null || !Number.isFinite(answer.value)) {
      const label = display.symbol || display.label || display.typeId;
      const reason = answer.refusal?.trim();
      const generic =
        !reason ||
        /^Enter a value or a formula starting with "="\.\s*$/i.test(reason) ||
        /^Revit could not read\b/i.test(reason);
      throw Error(`Revit could not read "${text}" as ${label}${generic ? "." : `: ${reason}`}`);
    }
    return { value: { value: normalizedNumber(answer.value), unit } };
  }
  const unit = display?.symbol || display?.label || display?.typeId || undefined;
  if (
    !reads &&
    observed?.storageType === "Integer" &&
    (!isPlainNumber(text) || !Number.isInteger(Number(text)))
  )
    throw Error(`Cannot read "${text}" as an integer`);
  const value = measured(text, unit);
  if (value) return { value };
  if (isPlainNumber(text))
    return { value: unit ? { value: normalizedNumber(Number(text)), unit } : String(Number(text)) };
  if (observed && !reads && observed.storageType !== "ElementId")
    throw Error(`Cannot read "${text}" as ${unit ?? observed.storageType}`);
  if (!observed && "text" in edit)
    throw Error("Read the parameter before entering text without a known unit");
  if (typed) {
    if (!typed.unit.trim() || !isPlainNumber(typed.value)) throw Error("Use a number and a unit");
    return { value: { value: normalizedNumber(Number(typed.value)), unit: typed.unit } };
  }
  return { value: text };
}

export interface CellEditDeps {
  readonly standing?: (route: string) => boolean;
  readonly parameters?: (document: DocumentKey, writer: Writer) => Promise<ParameterReads | null>;
  readonly workspace: RouteWorkspace;
  readonly documents?: () => Promise<Documents>;
  readonly admit?: (file: Extract<WorkKey, { binding: "file" }>["file"]) => Promise<string | null>;
  readonly closed?: (route: string) => string | null;
}

export function parameterReader(run: RunAdmission): NonNullable<CellEditDeps["parameters"]> {
  return async (document, writer) => {
    const roster = await run(Effect.flatMap(RevitFleet, (fleet) => fleet.roster));
    const open = roster.documents.filter((row) => row.act.key === document);
    if (!open.length) return null;
    if (open.length !== 1) throw Error("The document is open in multiple sessions");
    const revitRead = await run(RevitRead);
    const parsed = new Map<string, Promise<UnitRes>>();
    const queue: [UnitReq, (v: UnitRes) => void, (e: unknown) => void][] = [];
    const target = { kind: "document" as const, ...open[0]!.act, session: open[0]!.sessionId };
    const provide = <A, E, R>(effect: Effect.Effect<{ readonly body: A }, E, R>) =>
      effect.pipe(
        Effect.provide(FeedDepsNoopLayer),
        Effect.provideService(RequestIdentity, writer),
        Effect.map(({ body }) => body),
      );
    const flush = () => {
      const batch = queue.splice(0);
      const items = batch.map(([r]) => r);
      const request = items.length === 1 ? items[0]! : { ...items[0]!, items };
      void run(
        provide(revitRead.native("revit.resolve.unit-value", { request, target, via: null })),
      ).then(
        (res) => {
          const list = items.length === 1 ? [res] : (res.results ?? []);
          batch.forEach(([, ok], i) =>
            ok(list[i] ?? { ok: false, refusal: "Missing unit result" }),
          );
        },
        (e) => batch.forEach(([, , err]) => err(e)),
      );
    };
    return {
      detail: (edits) =>
        run(
          provide(
            revitRead.native("revit.detail.parameter-values", {
              request: { edits, expectedDocumentKey: document },
              target,
              via: "sheet.plan",
            }),
          ),
        ),
      parse: (req) => {
        const k = canonicalRouteInput(req);
        const p =
          parsed.get(k) ??
          new Promise<UnitRes>((ok, err) => {
            if (queue.push([req, ok, err]) === 1) queueMicrotask(flush);
          });
        return (parsed.set(k, p), p);
      },
    };
  };
}

type Parameter = Extract<CellTarget, { at: "parameter" }>;
type ParameterWrite = CellWrite & { target: Parameter };
type Put = (
  held: WorkHandle,
  target: CellTarget,
  patch: StagedDraft["cells"][number]["patches"][number],
  basis?: StagedDraft["basis"],
  id?: string,
) => boolean;

const OBS_FIELDS = [
  "rawValue",
  "hasValue",
  "storageType",
  "uniqueId",
  "parameterId",
  "scope",
] as const;

function checkObservation(
  document: DocumentKey,
  current: Observation,
  expected?: Observation | null,
) {
  if (current.documentKey != null && current.documentKey !== document)
    throw Error("This cell belongs to another document");
  if (current.isReadOnly || current.readOnlyReason)
    throw Error(current.readOnlyReason ?? "The parameter is read-only");
  if (
    expected &&
    ((expected.documentKey != null && expected.documentKey !== document) ||
      OBS_FIELDS.some((k) => current[k] !== expected[k]) ||
      current.identity?.key !== expected.identity?.key)
  )
    throw Error("The observed parameter changed. Read it again.");
}

function owner(
  target: Parameter,
  current: Observation | undefined,
  live: boolean,
): CanonicalTarget {
  if ("canonical" in target) {
    const { canonical } = target;
    if (
      current &&
      (current.uniqueId !== canonical.stableTargetId ||
        current.parameterId !== canonical.parameterId ||
        (current.scope && current.scope !== canonical.scope))
    )
      throw Error("The parameter owner changed");
    return canonical;
  }
  if (
    !current ||
    (current.scope !== "type" && current.scope !== "instance") ||
    (!live && (target.element !== current.uniqueId || target.parameter !== current.parameterName))
  )
    throw Error("Open the model to resolve this parameter or send its canonical owner");
  return {
    ownerKind: current.scope === "type" ? "element-type" : "element",
    stableTargetId: current.uniqueId,
    parameterId: current.parameterId,
    scope: current.scope,
  };
}

async function stageParameters(
  request: CellEditRequest,
  deps: CellEditDeps,
  writer: Writer,
  put: Put,
  refused: CellRefusal[],
  partial: boolean,
  ids: Map<CellTarget, string>,
) {
  const parameters = request.edits.filter(
    (edit): edit is ParameterWrite => edit.target.at === "parameter",
  );
  if (!parameters.length) return;
  const shared = request.seen.filter(({ key }) => key.route === PARAMETER_VALUES_ROUTE);
  const held = shared.length === 1 ? shared[0] : undefined;
  try {
    if (held?.key.binding !== "document")
      throw Error("Send one parameter-values Work handle for the document");
    const document = held.key.target;
    const needsRead = (edit: ParameterWrite) =>
      !("canonical" in edit.target) || !("review" in edit || "drop" in edit);
    const discovery = parameters.filter(needsRead);
    const reads = discovery.length ? await deps.parameters?.(document, writer) : null;
    const detail = async (edits: Edit[]) => {
      if (!reads || !edits.length) return;
      const result = await reads.detail(edits);
      if (
        !result.dryRun ||
        (result.documentKey != null && result.documentKey !== document) ||
        result.results.length !== edits.length
      )
        throw Error("Revit did not confirm these cells in this document");
      return result.results;
    };
    const found = await detail(
      discovery.map(({ target }) => ({
        elementId: 0,
        value: "",
        ...("canonical" in target
          ? { uniqueId: target.canonical.stableTargetId, parameterId: target.canonical.parameterId }
          : { uniqueId: target.element, parameterName: target.parameter }),
      })),
    );
    const checks: { target: CellTarget; edit: Edit }[] = [];
    const IGNORABLE_CODES = ["invalid-value", "invalid-unit", "ambiguous-bare-number"];
    let cursor = 0;
    const rows = await Promise.all(
      parameters.map(async (edit) => {
        const index = needsRead(edit) ? cursor++ : -1;
        const { target } = edit;
        try {
          const result = found?.[index];
          if (
            found &&
            index >= 0 &&
            (result?.index !== index ||
              !result.current ||
              (result.code && !IGNORABLE_CODES.includes(result.code)))
          )
            throw Error(result?.error ?? "Revit could not resolve the owner");
          const expected = "observed" in edit ? edit.observed : undefined;
          const current = result?.current ?? expected;
          const canonical = owner(target, current, !!result);
          const id = canonicalTargetKey(canonical);
          ids.set(target, id);
          if (current) checkObservation(document, current, expected);
          const path = ["targets", id];
          if ("review" in edit || "drop" in edit) {
            const patch =
              "review" in edit
                ? { review: edit.review, expectedVersion: edit.expectedVersion }
                : { value: null };
            return { target, id, patch: { path: [...path, "edit"], ...patch } };
          }
          const column = expected?.displayUnit;
          if (
            reads &&
            column &&
            (column.specTypeId !== current?.displayUnit?.specTypeId || !column.typeId)
          )
            throw Error(
              column.refusal ||
                "Read the column again. Its unit does not match the live parameter.",
            );
          const observed =
            current && column
              ? {
                  ...current,
                  displayUnit: column,
                  displayValue: expected.displayValue ?? current.displayValue,
                }
              : current;
          const rung = await parameterValue(edit, observed, reads);
          const value = {
            target: canonical,
            name: current?.parameterName ?? null,
            ...(observed && { observed }),
            edit: rung,
          };
          const delta = rung.delete
            ? { clear: true }
            : typeof rung.value === "object"
              ? rung.value
              : { value: rung.value };
          return {
            target,
            id,
            patch: { path, value },
            check: {
              elementId: current?.elementId ?? 0,
              uniqueId: canonical.stableTargetId,
              parameterId: canonical.parameterId,
              expected: current,
              ...delta,
            },
          };
        } catch (error) {
          return { target, error: message(error) };
        }
      }),
    );
    for (const r of rows)
      if ("error" in r && r.error !== undefined)
        refused.push({ target: r.target, reason: r.error });
      else if ("patch" in r && put(held, r.target, r.patch, undefined, r.id) && r.check)
        checks.push({ target: r.target, edit: r.check });
    if (refused.length && !partial) return;
    for (const [index, result] of (await detail(checks.map(({ edit }) => edit)))?.entries() ?? []) {
      const { target, edit } = checks[index]!;
      try {
        if (!result.ok || result.index !== index || !result.current)
          throw Error(result.error ?? "Revit refused this parameter");
        checkObservation(document, result.current, edit.expected);
      } catch (error) {
        refused.push({ target, reason: message(error) });
      }
    }
  } catch (error) {
    for (const { target } of parameters) refused.push({ target, reason: message(error) });
  }
}

const keptAs = (target: CellTarget) =>
  target.at !== "cell"
    ? target.at
    : productCells(target.product)?.[target.cell]?.recordable
      ? "record"
      : "work";

export function cellEditor(deps: CellEditDeps) {
  return async (request: CellEditRequest, writer: Writer): Promise<CellEditResult> => {
    const refused: CellRefusal[] = [];
    const drafts = new Map<string, { -readonly [K in keyof StagedDraft]: StagedDraft[K] }>();
    const said = new Map<string, string>();
    const seen = (match: (key: WorkKey) => boolean) => request.seen.find(({ key }) => match(key));
    const put: Put = (held, target, patch, basis, id = cellTargetId(target)) => {
      const intent = canonicalRouteInput(patch);
      const was = said.get(id);
      if (was !== undefined) {
        if (was !== intent)
          refused.push({ target, reason: "One cell was given two different values" });
        return false;
      }
      said.set(id, intent);
      const address = workKey(held.key);
      const draft = drafts.get(address) ?? { key: held.key, seen: held.revision, cells: [] };
      drafts.set(address, {
        ...draft,
        ...(basis !== undefined && { basis }),
        cells: [...draft.cells, { target, patches: [patch] }],
      });
      return true;
    };
    const inDraft = (edit: CellWrite, product: string, cell: string, subject?: string) => {
      if (product === PARAMETER_VALUES_ROUTE && cell !== "putBack")
        return "Use a parameter target for shared edits";
      const held = seen((key) => key.route === product);
      if (!held) return `Read ${product} Work first and send the revision you saw`;
      const closed = deps.closed?.(product);
      if (closed) return closed;
      if (!deps.workspace.spec(product))
        return `Nothing here declares '${product}' Work. It stays readable, but cannot be changed.`;
      const sheet = deps.workspace.sheet(product);
      const path = [...cell.split("."), ...(subject === undefined ? [] : [subject])];
      if ("review" in edit) {
        put(held, edit.target, {
          path: [...path, "edit"],
          review: edit.review,
          expectedVersion: edit.expectedVersion,
        });
        return null;
      }
      const bound = sheet?.bindings[cell];
      const declared = bound ? undefined : productCells(product)?.[cell]?.domain;
      const domain = bound?.domain ?? declared;
      const shape = bound ? schemaOfData(bound.domain) : declared && schemaOf(declared);
      const value = taken(edit, domain, (c) => shape?.safeParse(c).success ?? true);
      if ("refusal" in value) return value.refusal;
      const staged = "value" in value ? value.value : null;
      const patch =
        sheet && !sheet.draft
          ? { path, value: staged }
          : { path: [...path, "edit"], value: staged === null ? null : { value: staged } };
      put(held, edit.target, patch);
      return null;
    };
    const setting = async (edit: CellWrite, target: Extract<CellTarget, { at: "setting" }>) => {
      if (!deps.admit || !deps.documents) return "Settings storage is unavailable";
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
              (h) =>
                h.binding === "file" &&
                h.route === "settings" &&
                h.file.path === path &&
                h.file.home.startsWith("project:"),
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
          const { basis: prior, fields = {} } = stored as {
            basis?: unknown;
            fields?: Record<string, { edit?: unknown; suggestion?: unknown } | undefined>;
          };
          return prior && Object.values(fields).some((f) => f?.edit != null || f?.suggestion)
            ? undefined
            : read;
        };
      } catch (error) {
        return message(error);
      }
      const patch =
        "review" in value
          ? { review: value.review, expectedVersion: value.expectedVersion }
          : {
              value:
                "drop" in value
                  ? null
                  : "clear" in value
                    ? { delete: true }
                    : { value: value.value },
            };
      put(
        held,
        target,
        { path: ["fields", settingsFieldPointer([...target.path]), "edit"], ...patch },
        basis,
      );
      return null;
    };
    const into = request.into?.kind === "alternative" ? request.into : undefined;
    const partial =
      request.partial === true &&
      writer.caller.kind === "human" &&
      !into &&
      request.edits.every((e) => e.target.at === "parameter" && ("text" in e || "value" in e));
    const ids = new Map<CellTarget, string>();
    await stageParameters(request, deps, writer, put, refused, partial, ids);
    if (partial && refused.length) {
      const id = (target: CellTarget) => ids.get(target) ?? cellTargetId(target);
      const blocked = new Set(refused.map(({ target }) => id(target)));
      for (const [address, draft] of drafts) {
        draft.cells = draft.cells.filter(({ target }) => !blocked.has(id(target)));
        if (!draft.cells.length) drafts.delete(address);
      }
    }
    for (const edit of request.edits) {
      const { target } = edit;
      if (target.at === "parameter") continue;
      const reason =
        into && target.at === "setting"
          ? "A design alternative cannot hold settings"
          : target.at === "setting"
            ? await setting(edit, target)
            : inDraft(edit, target.product, target.cell, target.subject);
      if (reason) refused.push({ target, reason });
    }
    if (refused.length && (!partial || !drafts.size))
      return {
        ok: false,
        kind: "refused",
        error: "A cell was refused. Nothing was staged.",
        hint: refused.map(({ reason }) => reason).join(" "),
        cells: refused,
      };
    const staged = await deps.workspace.stage(
      [...drafts.values()],
      writer,
      {
        id: request.meta.gestureId,
        asked: request.asked,
        standing: deps.standing,
        label: request.label ?? `Edit ${said.size === 1 ? "1 cell" : `${said.size} cells`}`,
      },
      into && { id: into.id },
    );
    const kept = request.edits.flatMap((e) =>
      "text" in e || "value" in e ? [keptSays[keptAs(e.target)]] : [],
    );
    if (!staged.ok) return staged;
    return {
      ...staged,
      ...(kept.length && { kept: [...new Set(kept)] }),
      ...(refused.length && { cells: refused }),
    };
  };
}

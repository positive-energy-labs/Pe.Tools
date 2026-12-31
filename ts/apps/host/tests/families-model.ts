import { runAction, runPatch, runWork, runCells } from "./run-helpers.ts";
import { sha256Hex } from "@pe/host-core";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, onTestFinished } from "vite-plus/test";
import { runsDirectory } from "../src/settings.ts";
import { DOC_KEY } from "./action-host.ts";
import { isOpen } from "./families-unread-world.ts";
import { bootRooms } from "./rooms-house-world.ts";

export const SUPPLY = "Supply Diffuser";
export const GRILLE = "Return Grille";
export const EXHAUST = "Exhaust Grille";
export const FAN = "Exhaust Fan";
export const TYPE = "24x24";
export const FAN_TYPE = "EF-1";
const NAMES = [SUPPLY, GRILLE, EXHAUST];
export const CATEGORY = "Air Terminals";
export const PATCHES = "/schemas/settings/FamilyFoundry/patches.json";
export const MODELS = "/schemas/settings/FamilyFoundry/models.json";

type Values = Record<string, string>;
const TEXT = { storageType: "String" };
const CFM_UNIT = {
  specTypeId: "autodesk.spec.aec.hvac:airFlow-2.0.0",
  typeId: "autodesk.unit.unit:cubicFeetPerMinute-1.0.1",
  label: "CFM",
  symbol: "CFM",
};
const PARAM_IDS: Record<string, number> = {
  Model: 101,
  Manufacturer: 102,
  Quantity: 103,
  Width: 104,
  Flow: 901,
  Mark: 902,
};
const KINDS: Record<
  string,
  {
    storageType: string;
    displayUnit?: Omit<typeof CFM_UNIT, "symbol"> & { symbol: string | null };
    specTypeId?: string;
  }
> = {
  Model: TEXT,
  Manufacturer: TEXT,
  Quantity: { storageType: "Integer" },
  Width: {
    storageType: "Double",
    specTypeId: "autodesk.spec.aec:length-2.0.0",
    displayUnit: {
      specTypeId: "autodesk.spec.aec:length-2.0.0",
      typeId: "autodesk.unit.unit:inches-1.0.1",
      label: "Inches",
      symbol: null,
    },
  },
  Flow: {
    storageType: "Double",
    specTypeId: CFM_UNIT.specTypeId,
    displayUnit: CFM_UNIT,
  },
};
type Root = { origin: string; id: string | null; path: string; sha256: string };
const POD = "firm-patches";
const save = (path: string, content: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
};
type Spec = { select?: Record<string, unknown>; patch: { types: Record<string, Values> } };
const readSpec = (specJson: string): Spec => {
  const { $schema, ...spec } = JSON.parse(specJson);
  return $schema?.toLowerCase().endsWith(MODELS.toLowerCase()) ? { patch: spec } : spec;
};
const mergeRightWins = (left: any, right: any): any => {
  const isObject = (value: unknown) =>
    value !== null && typeof value === "object" && !Array.isArray(value);
  if (!isObject(left) || !isObject(right)) return right;
  const merged = Object.entries(right).map(([key, value]) => [
    key,
    key in left ? mergeRightWins(left[key], value) : value,
  ]);
  return { ...left, ...Object.fromEntries(merged) };
};
const composeIn = (pods: string) => (request: any) => {
  const { $preset, ...own } = JSON.parse(request.content);
  const [owner, ...rest] = $preset.slice(1).split("/");
  const id = owner === "local" ? request.pod : owner;
  const path = `settings/${rest.join("/")}`;
  const bytes = readFileSync(join(pods, id, path));
  const { $schema: _, ...composed } = mergeRightWins(JSON.parse(bytes.toString()), own);
  if (JSON.stringify(composed).match(/"\$(preset|include)"/))
    throw Error("The stand-in composes one $preset at the top of a file");
  return {
    composed: JSON.stringify(composed),
    source: request.source,
    dependencies: [{ id, path, sha256: sha256Hex(bytes), bytesBase64: bytes.toString("base64") }],
    diagnostics: [],
  };
};
const CRITERIA = [
  "names",
  "includeNames",
  "excludeNames",
  "includeByCondition",
  "categories",
  "placedOnly",
];
const diagnostic = (code: string, path: string, message: string) => ({
  code,
  path,
  message,
  suggestion: null,
});

function familyModel(extra?: {
  readonly includeFan?: boolean;
  readonly projectBound?: readonly string[];
}) {
  const familyNames = extra?.includeFan ? [...NAMES, FAN] : [...NAMES];
  const held: Record<string, Values> = {
    [SUPPLY]: { Model: "SD-20", Manufacturer: "First" },
    [GRILLE]: { Model: "RG-10", Manufacturer: "First" },
    [EXHAUST]: { Model: "EG-10", Manufacturer: "First" },
    ...(extra?.includeFan ? { [FAN]: { Flow: "500", Manufacturer: "Greenheck" } } : {}),
  };
  const ids: Record<string, number> = {
    [SUPPLY]: 1,
    [GRILLE]: 2,
    [EXHAUST]: 3,
    ...(extra?.includeFan ? { [FAN]: 4 } : {}),
  };
  const typeNameOf = (name: string) => (name === FAN ? FAN_TYPE : TYPE);
  const typeUidOf = (name: string) => `sym-uid-${ids[name]}`;
  const placedOf = (name: string) => (name === FAN ? 6 : 2);
  const unrelated = {
    uniqueId: "inst-unrelated-1",
    elementId: 888,
    parameterId: PARAM_IDS.Mark!,
    parameterName: "Mark",
    rawValue: "M-1",
  };
  const planned: string[][] = [];
  const applied: { families: string[]; types: Spec["patch"]["types"] }[] = [];
  const parameterWrites: any[] = [];
  const sources: Root[] = [];
  const failing = new Set<string>();
  const unconverged = new Set<string>();
  const refusing = new Map<string, string>();
  const unread = new Set<string>();
  const now = { revision: 1 };
  const nameOf = (id: number) => familyNames.find((name) => ids[name] === id)!;
  const rowOf = (name: string) => ({
    familyId: ids[name]!,
    familyUniqueId: `uid-${ids[name]}`,
    familyName: name,
    categoryName: CATEGORY,
  });
  const typeEntryOf = (name: string) => ({
    typeId: ids[name]! + 10,
    typeUniqueId: typeUidOf(name),
    typeName: typeNameOf(name),
    placedInstanceCount: placedOf(name),
  });
  const displayOf = (parameter: string, raw: string) => {
    const kind = KINDS[parameter];
    if (kind?.displayUnit?.symbol && raw !== "") return `${raw} ${kind.displayUnit.symbol}`;
    return raw;
  };
  const targetOf = (uniqueId: string, parameterId: number) => {
    if (uniqueId === unrelated.uniqueId && parameterId === unrelated.parameterId) {
      return {
        documentKey: DOC_KEY,
        elementId: unrelated.elementId,
        uniqueId: unrelated.uniqueId,
        parameterId: unrelated.parameterId,
        parameterName: unrelated.parameterName,
        storageType: "String",
        isReadOnly: false,
        hasValue: true,
        rawValue: unrelated.rawValue,
        elementLabel: "Other Equipment",
        scope: "instance",
        displayValue: unrelated.rawValue,
      };
    }
    const family = familyNames.find((name) => typeUidOf(name) === uniqueId);
    const paramEntry = Object.entries(PARAM_IDS).find(([, id]) => id === parameterId);
    if (!family || !paramEntry) return null;
    const [parameter] = paramEntry;
    const kind = KINDS[parameter] ?? TEXT;
    const raw = held[family]?.[parameter] ?? "";
    return {
      documentKey: DOC_KEY,
      elementId: ids[family]! + 10,
      uniqueId,
      parameterId,
      parameterName: parameter,
      storageType: kind.storageType,
      isReadOnly: refusing.has(family),
      readOnlyReason: refusing.get(family) ?? null,
      hasValue: raw !== "",
      rawValue: raw,
      elementLabel: `${family} ${typeNameOf(family)}`,
      scope: "type",
      displayValue: raw === "" ? "unset" : displayOf(parameter, raw),
      specTypeId: kind.specTypeId ?? null,
      displayUnit: kind.displayUnit ?? null,
    };
  };
  const parameters = (name: string) =>
    Object.entries(unread.has(name) ? {} : held[name]!).map(([parameter, value]) => {
      const kind = KINDS[parameter] ?? TEXT;
      const display = displayOf(parameter, value);
      return {
        definition: {
          identity: { key: `name:${parameter}`, kind: "NameFallback", name: parameter },
          isInstance: false,
          dataTypeId: kind.specTypeId ?? null,
        },
        kind: extra?.projectBound?.includes(parameter)
          ? "ProjectSharedParameter"
          : "FamilyParameter",
        scope: extra?.projectBound?.includes(parameter) ? "ProjectBindingOnly" : "Family",
        storageType: kind.storageType,
        ...(kind.displayUnit ? { displayUnit: kind.displayUnit } : {}),
        formulaState: "None",
        valuesPerType: { [typeNameOf(name)]: display },
        cellsByTypeUniqueId: {
          [typeUidOf(name)]: {
            parameterId: PARAM_IDS[parameter] ?? 500,
            scope: "type",
            rawValue: value,
            isReadOnly: false,
            hasValue: value !== "",
            displayValue: display,
            displayUnit: kind.displayUnit ?? null,
            specTypeId: kind.specTypeId ?? null,
          },
        },
      };
    });
  const authored = (name: string) => ({
    ...rowOf(name),
    versionGuid: null,
    typeNames: [typeNameOf(name)],
    issues: unread.has(name) ? [isOpen(name)] : [],
    isPartial: unread.has(name),
  });
  const planOf = (name: string, { patch }: Spec) => {
    const changes = Object.entries(patch.types).flatMap(([type, values]) => {
      if (type !== TYPE) throw Error(`The stand-in family has no type ${type}`);
      return Object.entries(values)
        .filter(([parameter, after]) => held[name]![parameter] !== after)
        .map(([parameter, after]) => ({
          section: "types.cell",
          key: `${type}/${parameter}`,
          kind: "Update",
          before: held[name]![parameter] ?? null,
          after,
        }));
    });
    return { changes, planHash: sha256Hex(JSON.stringify([name, held[name], patch])) };
  };
  const refused = (code: string, path: string, message: string) => ({
    families: [],
    diagnostics: [diagnostic(code, path, message)],
  });
  const phases: Record<string, (body: any) => unknown> = {
    Check: ({ since }) => ({
      families: [],
      issues: [],
      relevance: {
        verdict: since.revision === now.revision ? "Unaffected" : "Unknown",
        familyIds: [],
        span: { before: since, after: { ...since, revision: now.revision } },
        reason: null,
      },
    }),
    Prepare: () => ({
      families: [],
      authoredSnapshots: [],
      issues: [],
      source: {
        families: familyNames.map((name) => ({
          ...rowOf(name),
          typeCount: 1,
          placedInstanceCount: placedOf(name),
          types: [typeEntryOf(name)],
        })),
        revitVersion: "2026",
        version: "saved",
        copyPath: null,
        copyRefusal: "Reading unsaved changes in this instance.",
      },
    }),
    Extract: ({ familyId }) => {
      const name = nameOf(familyId);
      return {
        families: [],
        authoredSnapshots: [{ ...authored(name), authoredParameters: parameters(name) }],
        issues: [],
        elapsedMs: 1,
      };
    },
    Matrix: ({ filter }) => {
      const names = familyNames.filter(
        (name) => !filter?.familyNames?.length || filter.familyNames.includes(name),
      );
      return {
        families: names.map((name) => ({
          ...authored(name),
          types: [typeEntryOf(name)],
          parameters: parameters(name),
          placedInstanceCount: placedOf(name),
          scheduleNames: [],
        })),
        issues: [],
        page: { totalCount: names.length, returnedCount: names.length, isTruncated: false },
      };
    },
  };
  const native: Record<string, (body: any) => unknown> = {
    "settings.schema": () => ({ schemaJson: JSON.stringify({ type: "object" }) }),
    "settings.validate": () => ({ isConfigured: true, issues: [] }),
    "revit.catalog.loaded-families": () => ({
      families: familyNames.map((name) => ({
        ...rowOf(name),
        typeCount: 1,
        placedInstanceCount: placedOf(name),
        types: [typeEntryOf(name)],
      })),
      summary: {
        totalFamilies: familyNames.length,
        placedFamilies: familyNames.length,
        unplacedFamilies: 0,
        totalTypes: familyNames.length,
        totalPlacedInstances: familyNames.reduce((sum, name) => sum + placedOf(name), 0),
        truncated: false,
      },
      issues: [],
    }),
    "revit.matrix.loaded-families": (body) => phases[body.phase ?? "Matrix"]!(body),
    "revit.resolve.unit-value": (req: { text: string; items?: readonly { text: string }[] }) => {
      const parse = (t: string) => {
        const match = /^([+-]?(?:\d+\.?\d*|\.\d+))(?:\s*(?:cfm|in))?$/i.exec(t.trim());
        return match
          ? { ok: true, value: Number(match[1]) }
          : { ok: false, refusal: `Revit could not read "${t}"` };
      };
      return Array.isArray(req.items)
        ? {
            ok: true,
            value: null,
            text: null,
            refusal: null,
            results: req.items.map((i) => parse(i.text)),
          }
        : parse(req.text);
    },
    "revit.detail.parameter-values": ({ edits }: { edits: any[] }) => {
      const typeUids = new Set<string>();
      const results = edits.map((edit, index) => {
        const paramId = edit.parameterId ?? PARAM_IDS[edit.parameterName];
        const current = targetOf(edit.uniqueId, paramId);
        if (!current) return { index, ok: false, error: `Unknown target ${edit.uniqueId}` };
        if (current.scope === "type") typeUids.add(current.uniqueId);
        if (current.isReadOnly)
          return { index, ok: false, current, error: current.readOnlyReason ?? "Read-only" };
        if (edit.clear && current.storageType !== "String")
          return { index, ok: false, current, error: "Numeric parameter cannot be cleared" };
        if (
          !edit.clear &&
          !String(edit.value ?? "").trim() &&
          (current.storageType === "Double" || current.storageType === "Integer")
        )
          return {
            index,
            ok: false,
            current,
            code: "invalid-value",
            error: `A value is required for ${current.storageType} parameter '${current.parameterName}'.`,
          };
        if (
          current.storageType === "Integer" &&
          edit.value &&
          !/^[+-]?\d+$/.test(String(edit.value))
        )
          return { index, ok: false, current, error: "Enter a whole number" };
        return { index, ok: true, current };
      });
      const types = [...typeUids].map((uid) => {
        const name = familyNames.find((n) => typeUidOf(n) === uid)!;
        const count = placedOf(name);
        return {
          uniqueId: uid,
          name: `${name} ${typeNameOf(name)}`,
          affectedCount: count,
          placedUniqueIds: Array.from({ length: count }, (_, i) => `${uid}-inst-${i + 1}`),
        };
      });
      return { dryRun: true, applied: 0, documentKey: DOC_KEY, types, results };
    },
    "revit.apply.parameter-values": (request: { edits: any[] }) => {
      parameterWrites.push(request);
      const results = request.edits.map((edit, index) => {
        const was = targetOf(edit.uniqueId, edit.parameterId);
        if (!was) return { index, ok: false, error: "Target not found" };
        if (was.isReadOnly || (edit.expected && edit.expected.rawValue !== was.rawValue))
          return { index, ok: false, current: was, error: was.readOnlyReason ?? "Changed" };
        const nextVal = edit.clear ? "" : String(edit.value ?? "");
        if (was.uniqueId === unrelated.uniqueId) {
          unrelated.rawValue = nextVal;
        } else {
          const family = familyNames.find((n) => typeUidOf(n) === was.uniqueId)!;
          held[family]![was.parameterName] = nextVal;
        }
        const kept = targetOf(edit.uniqueId, edit.parameterId)!;
        return { index, ok: true, current: was, kept, canPutBack: true };
      });
      return {
        dryRun: false,
        documentKey: DOC_KEY,
        applied: results.filter((r) => r.ok).length,
        results,
      };
    },
    "families.plan": ({ specJson, familyNames }: { specJson: string; familyNames?: string[] }) => {
      if (!familyNames) throw Error("The stand-in does not match families by select");
      planned.push(familyNames);
      const spec = readSpec(specJson);
      const unknown = Object.keys(spec.select ?? {}).find(
        (key) => !CRITERIA.some((each) => each.toLowerCase() === key.toLowerCase()),
      );
      if (unknown)
        return refused(
          "InvalidSpecJson",
          "$.specJson",
          `Could not find member '${unknown}' on object of type 'PatchSelect'.`,
        );
      if (!familyNames.length)
        return refused("family-names-empty", "$.familyNames", "Name at least one family.");
      const twice = familyNames.find((name, index) => familyNames.indexOf(name) !== index);
      if (twice)
        return refused(
          "family-name-duplicate",
          "$.familyNames",
          `'${twice}' is named more than once.`,
        );
      return {
        diagnostics: [],
        families: familyNames.map((name) => {
          const loaded = NAMES.includes(name);
          const said = loaded ? refusing.get(name) : `No loaded family named '${name}'.`;
          const plan = said ? { changes: [], planHash: "" } : planOf(name, spec);
          return {
            familyId: loaded ? ids[name] : null,
            familyName: name,
            ...plan,
            runEffects: [],
            refusals: said
              ? [
                  diagnostic(
                    loaded ? "FamilyEditRefused" : "family-not-found",
                    "$.familyNames",
                    said,
                  ),
                ]
              : [],
            warnings: [],
          };
        }),
      };
    },
    "families.apply": ({ specJson, familyNames, expectedPlanHashes, source }) => {
      const spec = readSpec(specJson);
      const { origin, id, path, sha256 }: Root = source.root;
      sources.push({ origin, id, path, sha256 });
      applied.push({ families: Object.values(familyNames), types: spec.patch.types });
      const receipts = Object.entries<string>(expectedPlanHashes).map(([id, hash]) => {
        const name: string = familyNames[id];
        const error =
          ids[name] !== Number(id)
            ? `'${name}' was reloaded since this plan; plan again.`
            : planOf(name, spec).planHash !== hash
              ? "The family changed since this plan; plan again."
              : failing.has(name)
                ? "The family is locked by another user"
                : null;
        const success = !error && !unconverged.has(name);
        if (success) {
          Object.assign(held[name]!, spec.patch.types[TYPE]);
          ids[name]! += 100;
        }
        return {
          familyId: Number(id),
          familyName: name,
          success,
          converged: success,
          error,
          residue: error || success ? [] : planOf(name, spec).changes,
          errors: [],
        };
      });
      const failed = receipts.filter((row) => !row.success);
      const saved = origin === "SavedMember";
      if (id)
        save(
          join(runsDirectory(id).path, `run-${applied.length}`, "receipt.json"),
          JSON.stringify({
            podId: id,
            memberPath: saved ? path : null,
            memberSha256: saved ? sha256 : null,
            origin,
            operation: "families.apply",
            planHash: null,
            outcome: failed.length ? "Failed" : "Succeeded",
            outputs: [],
            reason: null,
          }),
        );
      return {
        diagnostics: [],
        receipts,
        reason: failed.length
          ? `${failed.length} of ${receipts.length} families failed; the first, ${failed[0]!.familyName}: ${failed[0]!.error ?? "failed with no message"}`
          : null,
      };
    },
  };
  return {
    held,
    planned,
    applied,
    parameterWrites,
    typeUidOf,
    paramIdOf: (name: string) => PARAM_IDS[name]!,
    unrelated,
    sources,
    failing,
    unconverged,
    refusing,
    unread,
    now,
    native,
  };
}

export async function familiesHost(
  options: {
    readonly webRoot?: string;
    readonly transport?: Parameters<typeof bootRooms>[0]["transport"];
    readonly isolatedRoot?: string;
    readonly includeFan?: boolean;
    readonly projectBound?: readonly string[];
  } = {},
) {
  const model = familyModel({
    includeFan: options.includeFan,
    projectBound: options.projectBound,
  });
  const pods = { root: "" };
  const host = await bootRooms({
    documentPath: "C:/models/Clinic.rvt",
    plans: [],
    native: {
      ...model.native,
      "pod.member.compose": (request) => composeIn(pods.root)(request),
    },
    ...options,
  });
  if (!options.transport) onTestFinished(() => host.close());
  pods.root = join(host.userHome, "Pods");
  const pea = await host.pea();
  const peaStages = async (patches: { path: string[]; value?: unknown }[], asked = true) => {
    const { revision: expectedRevision } = await host.work("families");
    const said = await runPatch(pea, "families", expectedRevision, {
      patches,
      ...(asked && { asked }),
    });
    expect(said.parsed, said.text).toMatchObject({ status: "succeeded", result: { ok: true } });
  };
  if (!options.isolatedRoot)
    await peaStages([
      {
        path: ["scope", "edit"],
        value: {
          value: { categoryNames: [CATEGORY], familyNames: [], placementScope: "AllLoaded" },
        },
      },
    ]);
  return {
    ...model,
    host,
    peaStages,
    async peaDoes(key: string, input: object = {}) {
      const asked = { work: await host.work("families"), ...input };
      return (await runAction(pea, key, asked)).text;
    },
    run: async (key: string, input: object = {}, id = randomUUID()) =>
      host.act(key, { work: await host.work("families"), ...input }, id),
    savesPodFile(path: string, file: object, id = POD) {
      const pod = join(pods.root, id);
      const content = JSON.stringify(file);
      const about = { schemaVersion: 2, id, name: "Firm patches", version: "1.0.0" };
      save(join(pod, "pod.json"), JSON.stringify(about));
      save(join(pod, path), content);
      return { pod: id, path, sha256: sha256Hex(content) };
    },
    storesOldChoice(review: object = {}) {
      const content = JSON.stringify({
        $schema: PATCHES,
        select: { names: [SUPPLY] },
        patch: { types: { [TYPE]: { Manufacturer: "Acme" } } },
      });
      const value = { source: { path: "edit/pea.json", content }, familyNames: [SUPPLY] };
      using db = new DatabaseSync(host.dbPath);
      const { changes } = db
        .prepare(
          "UPDATE subject SET doc_json = json_set(doc_json, '$.writeIntent', json(?)) WHERE scope_key LIKE 'families/%'",
        )
        .run(JSON.stringify({ "families.apply": { edit: { value, by: "pea", ...review } } }));
      expect(changes).toBe(1);
    },
    async doc() {
      const read = await runWork(pea, "families");
      return (read.parsed.result as { doc: any }).doc;
    },
    async paramWork() {
      const read = await runWork(pea, "parameter-values");
      return read.parsed.result as { doc: any; revision: number; handle: any };
    },
    async peaEditsParams(edits: object[], asked = false) {
      const { revision: expectedRevision } = await this.paramWork();
      const said = await runCells(pea, "parameter-values", expectedRevision, {
        edits,
        ...(asked && { asked }),
      });
      expect(said.parsed, said.text).toMatchObject({ status: "succeeded", result: { ok: true } });
      return said.parsed.result;
    },
  };
}

export const readFamilies = async ({ run }: Awaited<ReturnType<typeof familiesHost>>) =>
  expect(await run("families.read", { readId: randomUUID() })).toMatchObject({
    state: "succeeded",
  });

import { sha256Hex } from "@pe/host-core";
import { randomUUID } from "node:crypto";
import { expect, onTestFinished } from "vite-plus/test";
import { DOC_KEY, SESSION_ID } from "./action-host.ts";
import { bootRooms } from "./rooms-house-world.ts";

export const SUPPLY = "Supply Diffuser";
export const GRILLE = "Return Grille";
export const EXHAUST = "Exhaust Grille";
export const TYPE = "24x24";
const NAMES = [SUPPLY, GRILLE, EXHAUST];
export const CATEGORY = "Air Terminals";
export const PATCHES = "/schemas/settings/FamilyFoundry/patches.json";
export const MODELS = "/schemas/settings/FamilyFoundry/models.json";

type Values = Record<string, string>;
type Spec = { select?: Record<string, unknown>; patch: { types: Record<string, Values> } };
const readSpec = (specJson: string): Spec => {
  const { $schema, ...spec } = JSON.parse(specJson);
  return $schema?.toLowerCase().endsWith(MODELS.toLowerCase()) ? { patch: spec } : spec;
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

function familyModel() {
  const held: Record<string, Values> = {
    [SUPPLY]: { Model: "SD-20", Manufacturer: "First" },
    [GRILLE]: { Model: "RG-10", Manufacturer: "First" },
    [EXHAUST]: { Model: "EG-10", Manufacturer: "First" },
  };
  const ids: Record<string, number> = { [SUPPLY]: 1, [GRILLE]: 2, [EXHAUST]: 3 };
  const planned: string[][] = [];
  const applied: { families: string[]; types: Spec["patch"]["types"] }[] = [];
  const failing = new Set<string>();
  const refusing = new Map<string, string>();
  const now = { revision: 1 };
  const nameOf = (id: number) => NAMES.find((name) => ids[name] === id)!;
  const rowOf = (name: string) => ({
    familyId: ids[name]!,
    familyUniqueId: `uid-${ids[name]}`,
    familyName: name,
    categoryName: CATEGORY,
  });
  const parameters = (name: string) =>
    Object.entries(held[name]!).map(([parameter, value]) => ({
      definition: {
        identity: { key: `name:${parameter}`, kind: "NameFallback", name: parameter },
        isInstance: false,
      },
      kind: "FamilyParameter",
      scope: "Family",
      storageType: "String",
      formulaState: "None",
      valuesPerType: { [TYPE]: value },
    }));
  const authored = (name: string) => ({
    ...rowOf(name),
    versionGuid: null,
    typeNames: [TYPE],
    issues: [],
    isPartial: false,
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
        families: NAMES.map((name) => ({
          ...rowOf(name),
          typeCount: 1,
          placedInstanceCount: 2,
          types: [],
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
      const names = NAMES.filter(
        (name) => !filter?.familyNames?.length || filter.familyNames.includes(name),
      );
      return {
        families: names.map((name) => ({
          ...authored(name),
          parameters: parameters(name),
          placedInstanceCount: 2,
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
      families: NAMES.map((name) => ({
        ...rowOf(name),
        typeCount: 1,
        placedInstanceCount: 2,
        types: [{ typeId: ids[name]! + 10, typeName: TYPE }],
      })),
      summary: {
        totalFamilies: 3,
        placedFamilies: 3,
        unplacedFamilies: 0,
        totalTypes: 3,
        totalPlacedInstances: 6,
        truncated: false,
      },
      issues: [],
    }),
    "revit.matrix.loaded-families": (body) => phases[body.phase ?? "Matrix"]!(body),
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
    "families.apply": ({ specJson, familyNames, expectedPlanHashes }) => {
      const spec = readSpec(specJson);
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
        if (!error) {
          Object.assign(held[name]!, spec.patch.types[TYPE]);
          ids[name]! += 100;
        }
        return {
          familyId: Number(id),
          familyName: name,
          success: !error,
          converged: !error,
          error,
          residue: [],
          errors: [],
        };
      });
      const failed = receipts.filter((row) => row.error);
      return {
        diagnostics: [],
        receipts,
        reason: failed.length
          ? `${failed.length} of ${receipts.length} families failed; the first, ${failed[0]!.familyName}: ${failed[0]!.error}`
          : null,
      };
    },
  };
  return { held, planned, applied, failing, refusing, now, native };
}

export async function familiesHost(options: { readonly webRoot?: string } = {}) {
  const model = familyModel();
  const host = await bootRooms({
    documentPath: "C:/models/Clinic.rvt",
    plans: [],
    native: model.native,
    ...options,
  });
  onTestFinished(() => host.close());
  const pea = await host.pea();
  const at = { documentKey: DOC_KEY, session: SESSION_ID };
  const peaStages = async (patches: { path: string[]; value?: unknown }[]) => {
    const { revision: expectedRevision } = await host.work("families");
    const said = await pea.callTool("pe_do", {
      key: "route:families.edit",
      ...at,
      expectedRevision,
      input: { patches },
    });
    expect(said.parsed, said.text).toMatchObject({ ok: true });
  };
  await peaStages([
    {
      path: ["scope", "edit"],
      value: { value: { categoryNames: [CATEGORY], familyNames: [], placementScope: "AllLoaded" } },
    },
  ]);
  return {
    ...model,
    host,
    peaStages,
    async peaDoes(key: string, input: object = {}) {
      const asked = { work: await host.work("families"), ...input };
      return (await pea.callTool("pe_do", { key: `op:${key}`, ...at, input: asked })).text;
    },
    run: async (key: string, input: object = {}) =>
      host.act(key, { work: await host.work("families"), ...input }),
    async doc() {
      const read = await pea.callTool("pe_read", { key: "route:families", ...at });
      return (read.parsed.result as { doc: any }).doc;
    },
  };
}

export const readFamilies = async ({ run }: Awaited<ReturnType<typeof familiesHost>>) =>
  expect(await run("families.read", { readId: randomUUID() })).toMatchObject({
    state: "succeeded",
  });

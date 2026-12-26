import { familyCellValueSchema } from "@pe/host-contracts/agent";
import { loadedFamilyCellSchema } from "@pe/host-contracts/agent/reads/families";
import type {
  LoadedFamilyCell,
  TypeValues,
  TypeRow,
  ParamColumn,
  PivotRow,
  PivotFamily,
} from "@pe/host-contracts/agent/reads/families";
import type {
  RevitApplyParameterValues,
  RevitCatalogLoadedFamilies,
  RevitMatrixLoadedFamilies,
} from "@pe/host-contracts/generated";

type FamilySnapshotRecord = RevitMatrixLoadedFamilies.Res.FamilySnapshotRecord;
type CatalogFamily = RevitCatalogLoadedFamilies.Res.LoadedFamilyCatalogEntry;
type LoadedType = RevitCatalogLoadedFamilies.Res.LoadedFamilyTypeEntry;
type KeptTarget = RevitApplyParameterValues.Res.ParameterTarget;

const visibleParameters = (family: FamilySnapshotRecord) =>
  family.parameters.filter((p) => p.excludedReason == null);
const cellText = (value: string | null | undefined) => value ?? "";
const typeRowKey = (family: { familyName: string }, type: LoadedType) =>
  type.typeUniqueId || JSON.stringify([family.familyName, type.typeName]);
const isYesNo = (id: string | null | undefined) =>
  id?.startsWith("autodesk.spec:spec.bool") === true;
export const keptCellKey = (uniqueId: string, parameterId: number) => `${uniqueId}\0${parameterId}`;

const resolvedTypes = (
  family: FamilySnapshotRecord,
  catalogByUid: ReadonlyMap<string, CatalogFamily>,
): readonly LoadedType[] =>
  family.types?.length
    ? family.types
    : (catalogByUid.get(family.familyUniqueId)?.types ??
      family.typeNames.map((typeName) => ({
        typeName,
        typeId: 0,
        typeUniqueId: "",
        placedInstanceCount: 0,
      })));

export function matrixModel(
  families: readonly FamilySnapshotRecord[],
  catalogFamilies: readonly CatalogFamily[] = [],
  keptTargets?: ReadonlyMap<string, KeptTarget>,
) {
  const catalogByUid = new Map(catalogFamilies.map((f) => [f.familyUniqueId, f]));
  const params = new Map<string, ParamColumn & { seen: Set<string> }>();
  const rows: TypeRow[] = [];
  for (const family of families) {
    const visible = visibleParameters(family);
    for (const param of visible) {
      const key = param.definition.identity.key;
      const entry =
        params.get(key) ??
        params
          .set(key, {
            key,
            name: param.definition.identity.name,
            kind: param.kind,
            isInstance: param.definition.isInstance ?? false,
            isBuiltIn: param.definition.identity.kind === "BuiltInParameter",
            isProjectOnly: param.kind === "ProjectParameter",
            familyCount: 0,
            yesNo: isYesNo(param.definition.dataTypeId),
            displayUnit: param.displayUnit ?? null,
            seen: new Set<string>(),
          })
          .get(key)!;
      if (!entry.seen.has(family.familyUniqueId)) {
        entry.seen.add(family.familyUniqueId);
        entry.familyCount += 1;
      }
    }
    const types = resolvedTypes(family, catalogByUid);
    for (const type of types) {
      const values: TypeRow["values"] = {};
      const cells: Record<string, LoadedFamilyCell> = {};
      const scopes: TypeRow["scopes"] = {};
      const formulas: TypeRow["formulas"] = {};
      const storageTypes: TypeRow["storageTypes"] = {};
      const displayUnits: NonNullable<TypeRow["displayUnits"]> = {};
      const yesNos: NonNullable<TypeRow["yesNos"]> = {};
      for (const param of visible) {
        const key = param.definition.identity.key;
        const snap = type.typeUniqueId ? param.cellsByTypeUniqueId?.[type.typeUniqueId] : undefined;
        const kept =
          snap?.scope === "type" && type.typeUniqueId
            ? keptTargets?.get(keptCellKey(type.typeUniqueId, snap.parameterId))
            : undefined;
        const src = kept ?? snap;
        const displayUnit = src?.displayUnit ?? param.displayUnit ?? null;
        const specTypeId = src?.specTypeId ?? param.definition.dataTypeId ?? null;
        values[key] = cellText(
          kept
            ? kept.hasValue
              ? (kept.displayValue ?? kept.rawValue ?? "")
              : ""
            : (snap?.displayValue ?? param.valuesPerType[type.typeName] ?? null),
        );
        if (snap && src) {
          cells[key] = {
            parameterId: snap.parameterId,
            scope: loadedFamilyCellSchema.shape.scope.parse(snap.scope),
            rawValue: src.rawValue ?? null,
            isReadOnly: snap.scope === "instance" || src.isReadOnly,
            hasValue: src.hasValue,
            displayValue: src.displayValue ?? null,
            displayUnit,
            specTypeId,
            ...(src.identity !== undefined ? { identity: src.identity } : {}),
          };
        }
        scopes[key] = param.scope;
        formulas[key] = param.formulaState;
        storageTypes[key] = familyCellValueSchema.shape.storageType.safeParse(
          param.storageType,
        ).data;
        displayUnits[key] = displayUnit;
        yesNos[key] = isYesNo(specTypeId);
      }
      rows.push({
        key: typeRowKey(family, type),
        familyId: family.familyId,
        familyUniqueId: family.familyUniqueId,
        familyName: family.familyName,
        categoryName: family.categoryName ?? "",
        typeId: type.typeId,
        typeUniqueId: type.typeUniqueId,
        typeName: type.typeName,
        placedInstanceCount: type.placedInstanceCount,
        typeCount: types.length,
        values,
        cells,
        scopes,
        formulas,
        storageTypes,
        displayUnits,
        yesNos,
      });
    }
  }
  return { rows, params: [...params.values()].map(({ seen: _seen, ...rest }) => rest) };
}

export function splitRows(rows: readonly TypeRow[]) {
  const facts: Record<string, Omit<TypeRow, keyof TypeValues>> = {};
  const values = rows.map(({ scopes, formulas, storageTypes, displayUnits, yesNos, ...row }) => {
    facts[row.familyId] ??= { scopes, formulas, storageTypes, displayUnits, yesNos };
    return row;
  });
  return { rows: values, facts };
}
const filledValue = (value: string | undefined) => value !== undefined && value.trim() !== "";

export function buildPivot(
  rows: readonly TypeRow[],
  params: readonly ParamColumn[],
  families: readonly FamilySnapshotRecord[],
) {
  const byFamilyRows = new Map<string, TypeRow[]>();
  for (const row of rows) {
    const own = byFamilyRows.get(row.familyName) ?? [];
    own.push(row);
    byFamilyRows.set(row.familyName, own);
  }
  const pivotRows: PivotRow[] = params.map((param) => {
    const filledByFamily: Record<string, number> = {};
    let filled = 0;
    let present = 0;
    for (const family of families) {
      const carrying = (byFamilyRows.get(family.familyName) ?? []).filter(
        (row) => row.scopes[param.key] && row.scopes[param.key] !== "Unresolved",
      );
      if (!carrying.length) continue;
      const values = carrying.map((row) => row.values[param.key] ?? "");
      present += values.length;
      const nonBlank = values.filter(filledValue).length;
      filled += nonBlank;
      filledByFamily[family.familyName] = nonBlank;
    }
    return {
      key: param.key,
      name: param.name,
      kind: param.isBuiltIn ? "built-in" : param.isProjectOnly ? "project" : param.kind,
      families: param.familyCount,
      filled,
      present,
      filledByFamily,
    };
  });
  const pivotFamilies: PivotFamily[] = families.map((family) => ({
    familyId: family.familyId,
    familyUniqueId: family.familyUniqueId,
    name: family.familyName,
    category: family.categoryName ?? "",
    types: family.types?.length || family.typeNames.length,
    placed: family.placedInstanceCount ?? 0,
    params: pivotRows.filter((row) => Object.hasOwn(row.filledByFamily, family.familyName)).length,
  }));
  return { pivotRows, pivotFamilies };
}

export type BindingKind = "instance" | "type" | "combined" | "calculated" | "system";

export type CellActor = "human" | "pea";

export interface NumericRange {
  readonly min: number;
  readonly max: number;
}

export interface CombinedConstituentDef {
  readonly paramName: string;
  readonly label: string;
  readonly separator: string;
  readonly unit: string;
  readonly hiddenColumnKey?: string;
  readonly range?: NumericRange;
}

export interface PdfBboxProvenance {
  readonly id: string;
  readonly pdfId: string;
  readonly pdfName: string;
  readonly page: number;
  /** Normalized 0..100 coordinates on the submittal plate. */
  readonly bbox: readonly [x: number, y: number, w: number, h: number];
  readonly excerpt: string;
  readonly extractedValue: string;
  readonly confidence: "high" | "check";
  readonly rowId: string;
  readonly columnKey: string;
  readonly label: string;
}

export interface VariesMember {
  readonly instanceKey: string;
  readonly tag: string;
  readonly level: string;
  readonly room: string;
  readonly value: string;
}

export interface FormatOptionsDef {
  readonly UnitTypeId?: string;
  readonly SymbolTypeId?: string;
  readonly Accuracy?: number;
}

export interface ScheduleColumnDef {
  readonly key: string;
  readonly paramName: string;
  readonly label: string;
  readonly headerGroup?: string;
  readonly width: number;
  readonly unit?: string;
  readonly kind: "text" | "number";
  readonly pinned?: boolean;
  readonly binding: BindingKind;
  readonly readOnlyReason?: string;
  readonly combinedParts?: readonly CombinedConstituentDef[];
  readonly isHidden?: boolean;
  readonly fragmentSource?: string;
  readonly formatOptions?: FormatOptionsDef;
  readonly range?: NumericRange;
  /** Other schedules in this project that also bind this Type/Shared parameter. */
  readonly crossSchedules?: readonly string[];
}

export interface ScheduleRowModel {
  readonly id: string;
  readonly tag: string;
  readonly count: number;
  readonly typeKey: string;
  readonly typeName: string;
  readonly familyName: string;
  readonly level: string;
  readonly elementCount: number;
  readonly values: Readonly<Record<string, string>>;
  /** Underlying values for combined parameter constituents, keyed by constituent paramName. */
  readonly constituentValues?: Readonly<Record<string, string>>;
  /** When a non-itemized row cell shows "<varies>", lists the grouped Revit instances. */
  readonly variesByColumn?: Readonly<Record<string, readonly VariesMember[]>>;
}

export interface SeededOverlay {
  readonly value?: string;
  readonly stagedBy?: CellActor;
  readonly driftValue?: string;
  readonly driftReason?: string;
  readonly peaReason?: string;
  readonly pdfRefId?: string;
  readonly constituentValues?: Readonly<Record<string, string>>;
}

export interface SpecFieldItem {
  readonly $include?: string;
  readonly ParameterName?: string;
  readonly ColumnHeaderOverride?: string;
  readonly HeaderGroup?: string;
  readonly ColumnWidth?: number;
  readonly IsHidden?: boolean;
  readonly FormatOptions?: FormatOptionsDef;
  readonly CombinedParameters?: readonly {
    readonly ParameterName: string;
    readonly Separator: string;
  }[];
}

export interface SpecFilterRule {
  readonly FieldName: string;
  readonly FilterType: "Contains" | "NotContains" | "Equals" | "NotEquals" | "HasValue";
  readonly Value: string;
}

export interface SpecSortRule {
  readonly FieldName: string;
  readonly Ascending?: boolean;
}

export interface ScheduleSpecDoc {
  readonly Name: string;
  readonly CategoryName: string;
  readonly ViewTemplateName: string;
  readonly ColumnHeaderVerticalAlignment?: "Top" | "Center" | "Bottom";
  readonly IsItemized: boolean;
  readonly Fields: readonly SpecFieldItem[];
  readonly SortGroup?: readonly SpecSortRule[];
  readonly Filters?: readonly SpecFilterRule[];
}

export interface SpecFragmentDef {
  readonly id: string;
  readonly includeRef: string;
  readonly label: string;
  readonly shortLabel: string;
  readonly description: string;
  readonly fields: readonly SpecFieldItem[];
}

export type SpecSyncStatus = "aligned" | "drifted" | "missing-in-revit" | "missing-params";

export interface ScheduleDiffItem {
  readonly kind:
    | "add-field"
    | "missing-param"
    | "template-mismatch"
    | "filter-diff"
    | "hidden-format";
  readonly field: string;
  readonly detail: string;
  readonly severity: "info" | "caution" | "alarm";
}

export interface ScheduleDataset {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly shortName: string;
  readonly category: string;
  readonly discipline: "Mechanical" | "Air Terminals" | "Plumbing";
  readonly sheet: string | null;
  readonly viewTemplate: string;
  readonly isItemized: boolean;
  readonly inRevit: boolean;
  readonly specStatus: SpecSyncStatus;
  readonly specDiffs: readonly ScheduleDiffItem[];
  readonly fragments: readonly string[];
  readonly columns: readonly ScheduleColumnDef[];
  readonly rows: readonly ScheduleRowModel[];
  readonly seededOverlays: Readonly<Record<string, SeededOverlay>>;
  readonly spec: ScheduleSpecDoc;
  readonly pdfIds: readonly string[];
  /** Total category elements before schedule filters (for Visual Filter Funnel). */
  readonly categoryElementTotal: number;
}

export interface PdfSubmittalDoc {
  readonly id: string;
  readonly filename: string;
  readonly vendor: string;
  readonly equipmentFamily: string;
  readonly pages: number;
  readonly parsedAt: string;
  readonly scheduleId: string;
  readonly titleBlock: {
    readonly project: string;
    readonly submittalNo: string;
    readonly rev: string;
    readonly date: string;
  };
  readonly tableHeaders: readonly string[];
  readonly tableRows: readonly {
    readonly tag: string;
    readonly cells: readonly string[];
  }[];
  readonly notes: readonly string[];
  readonly bboxes: readonly PdfBboxProvenance[];
}

export interface BatchScheduleEntry {
  readonly filePath: string;
  readonly scheduleId: string;
  readonly name: string;
  readonly category: string;
  readonly inRevit: boolean;
  readonly status: SpecSyncStatus;
  readonly sheet: string | null;
  readonly rowCount: number;
  readonly fieldCount: number;
  readonly missingParams: readonly string[];
  readonly warnings: readonly string[];
}

export interface BatchApplyReceipt {
  readonly filePath: string;
  readonly name: string;
  readonly action: "created" | "reconciled" | "skipped" | "unchanged";
  readonly fieldsApplied: number;
  readonly fieldsSkipped: readonly string[];
  readonly warnings: readonly string[];
  readonly durationMs: number;
}

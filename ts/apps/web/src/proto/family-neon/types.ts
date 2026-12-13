/**
 * Cleanroom Family Foundry domain types for the `/proto-family-neon` exploration.
 * Covers both single-`.rfa` deep authoring and project-wide `.rvt` loaded-family operations.
 */

export type FamilyId = "magic-aire-hcb" | "cap-ahu-horizontal";

export type ProvenanceKind = "cited" | "derived" | "estimated" | "ungrounded";

export interface PdfBbox {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface PdfCitation {
  readonly id: string;
  readonly page: 6 | 7;
  readonly blockId: string;
  /** Letter key on that specific table/page (e.g. "A" on p.6 = Depth; "A" on p.7 = Blower Clearance). */
  readonly letter?: string;
  readonly tableName: string;
  readonly label: string;
  readonly rawValue?: string;
  readonly bbox: PdfBbox;
  /** Optional secondary bbox on the engineering drawing view for the same dimension letter. */
  readonly drawingBbox?: PdfBbox;
  readonly note?: string;
}

export interface ParamProvenance {
  readonly kind: ProvenanceKind;
  readonly summary: string;
  readonly citationId?: string;
  readonly formulaSource?: string;
  readonly estimateReason?: string;
}

export type ParamRole =
  | "dimensions"
  | "connectors"
  | "electrical"
  | "mechanical"
  | "toggles"
  | "clearances"
  | "identity";

export interface FamilyParamDef {
  readonly name: string;
  readonly shared: boolean;
  readonly sharedGuid?: string;
  readonly specId?: string;
  readonly dataType?: string;
  readonly isInstance: boolean;
  readonly formula?: string;
  readonly tooltip?: string;
  readonly role: ParamRole;
  readonly unit?: string;
  readonly kind: "number" | "text" | "yesno";
  readonly drivesConnectors: readonly string[];
  readonly drivesDimensions: readonly string[];
  readonly drivesForms: readonly string[];
  readonly drivesNested: readonly string[];
  readonly provenance: ParamProvenance;
}

export interface ConnectorDef {
  readonly id: string;
  readonly domain: "Duct" | "Pipe" | "Electrical";
  readonly systemType: string;
  readonly hostPlane: string;
  readonly shape?: string;
  readonly flowDirection?: string;
  readonly flowConfiguration?: string;
  readonly wiredParams: Readonly<Record<string, string>>;
  /** Optional hazard if toggle leaves connector dangling or parameter is unwired/hardcoded. */
  readonly hazard?: string;
}

export interface RefPlaneDef {
  readonly name: string;
  readonly normal: string;
  readonly at: string;
  readonly isReference?: string;
}

export interface DimensionDef {
  readonly id: string;
  readonly between: readonly string[];
  readonly view: string;
  readonly label?: string;
  readonly equality?: boolean;
}

export interface FormDef {
  readonly id: string;
  readonly kind: string;
  readonly visibleParam?: string;
  readonly startPlane: string;
  readonly endPlane: string;
}

export interface NestedDef {
  readonly id: string;
  readonly family: string;
  readonly associate: Readonly<Record<string, string>>;
}

export interface PeaProposal {
  readonly id: string;
  readonly familyId: FamilyId;
  readonly paramName: string;
  readonly typeName: string;
  readonly currentValue: string;
  readonly proposedValue: string;
  readonly provenanceKind: ProvenanceKind;
  readonly citationId?: string;
  readonly letter?: string;
  readonly rationale: string;
  readonly confidence: "high" | "medium" | "estimated";
  readonly status: "pending" | "accepted" | "flagged-estimated" | "dismissed";
}

export interface LookRenderView {
  readonly id: "plan" | "front" | "side" | "iso";
  readonly label: string;
  readonly status: "ok" | "warning";
  readonly note: string;
}

export interface LoadTestFinding {
  readonly id: string;
  readonly severity: "ok" | "caution" | "alarm";
  readonly subject: string;
  readonly summary: string;
  readonly detail: string;
}

export interface FamilyModelFixture {
  readonly id: FamilyId;
  readonly name: string;
  readonly shortName: string;
  readonly manufacturer: string;
  readonly category: string;
  readonly template: string;
  readonly placement: string;
  readonly rfaPath: string;
  readonly planHash: string;
  readonly submittalName: string;
  readonly hasPdfImages: boolean;
  readonly types: readonly string[];
  readonly params: readonly FamilyParamDef[];
  /** typeName -> paramName -> string value */
  readonly values: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly connectors: readonly ConnectorDef[];
  readonly refPlanes: readonly RefPlaneDef[];
  readonly refLines: readonly {
    readonly id: string;
    readonly on: string;
    readonly from: readonly string[];
    readonly to: readonly string[];
  }[];
  readonly dimensions: readonly DimensionDef[];
  readonly forms: readonly FormDef[];
  readonly nested: readonly NestedDef[];
  readonly lookViews: readonly LookRenderView[];
  readonly loadTestFindings: readonly LoadTestFinding[];
  readonly rawJson: string;
}

export interface StagedCellEdit {
  readonly familyId: FamilyId;
  readonly paramName: string;
  readonly typeName: string;
  readonly value: string;
  readonly stagedBy: "human" | "pea";
  readonly timestamp: string;
  readonly note?: string;
}

export interface ModelDriftCell {
  readonly familyId: FamilyId;
  readonly paramName: string;
  readonly typeName: string;
  readonly revitValue: string;
  readonly holder: string;
}

export type MigratorPresetId = "HP" | "Fan" | "BASE";

export interface MigratorStepSummary {
  readonly id: string;
  readonly stage: string;
  readonly summary: string;
  readonly detail: string;
  readonly enabled: boolean;
}

export interface MigratorPreset {
  readonly id: MigratorPresetId;
  readonly title: string;
  readonly fileName: string;
  readonly description: string;
  readonly familyNames: readonly string[];
  readonly steps: readonly MigratorStepSummary[];
  readonly formulas: readonly {
    readonly parameter: string;
    readonly expression: string;
    readonly kind: "Formula" | "Value";
  }[];
  readonly connectorWiring?: Readonly<Record<string, string>>;
  readonly rawJson: string;
}

export interface LoadedFamilyRow {
  readonly id: string;
  readonly name: string;
  readonly category: "Mechanical Equipment" | "Air Terminals" | "Specialty Equipment";
  readonly vendor: string;
  readonly presetIds: readonly MigratorPresetId[];
  readonly typeCount: number;
  readonly placedCount: number;
  readonly sharedParamCoverage: number; // 0..100
  readonly hasElectricalConnector: boolean;
  readonly hasStandardFormulas: boolean;
  /** True when Revit loaded family differs from .rfa on disk */
  readonly diskDrift: "synced" | "project-override" | "no-rfa-on-disk";
  readonly linkedFoundryId?: FamilyId;
  /** Surgical live parameter values across project families */
  readonly values: {
    readonly PE_G___TagInstance: string;
    readonly PE_E___Voltage: string;
    readonly PE_E___MCA: string;
    readonly PE_E___NumberOfPoles: string;
    readonly PE_E___ApparentPower: string;
    readonly PE_M_Fan_AirFlow: string;
  };
  /** Simulated dry-run plan result for the active migrator patch */
  readonly patchPlan: {
    readonly status: "ready" | "converged" | "refused" | "drift-blocked";
    readonly addParams: number;
    readonly mapParams: number;
    readonly formulasToSet: number;
    readonly connectorAction: "create" | "rewire" | "keep";
    readonly planHash: string;
    readonly refusalReason?: string;
    readonly residue?: readonly string[];
  };
}

export interface AnatomySelection {
  readonly kind: "connector" | "form" | "nested" | "plane" | "toggle" | "citation";
  readonly id: string;
  readonly label: string;
  readonly relatedParams: readonly string[];
}

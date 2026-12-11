import type {
  RevitDetailParameterLinks,
  RevitMatrixLoadedFamilies,
} from "@pe/host-contracts/generated";
import { useHint } from "@pe/ui/overlay";
import { Provenance } from "@pe/ui/pane";
import { Empty } from "@pe/ui/write";
import { KVGrid, OpTable, type OpColumn } from "#/ops/primitives";
import { Issues, type OpViewProps, UnrecognizedShape, asRecord } from "#/ops/registry";
import { linkValueText } from "./sheets";

export function ParameterLinksView({ data }: OpViewProps) {
  const rec = asRecord(data);
  if (!rec || !asRecord(rec.status)) return <UnrecognizedShape />;
  const res = rec as unknown as RevitDetailParameterLinks.Res.Response;
  const defs = new Map((res.profile?.definitions ?? []).map((d) => [d.id, d]));
  const writes = res.evaluation?.writes ?? [];
  const issues = res.evaluation?.issues ?? [];
  const issueByTarget = new Map<string, RevitDetailParameterLinks.Res.ParameterLinkIssue>();
  for (const issue of issues) {
    if (issue.targetElementUniqueId) issueByTarget.set(issue.targetElementUniqueId, issue);
  }

  const columns: OpColumn<RevitDetailParameterLinks.Res.ParameterLinkWrite>[] = [
    {
      field: "target",
      label: "target",
      value: (w) => `${w.targetElementName ?? w.targetElementId} ${w.targetElementId}`,
      cell: (w) => (
        <span {...useHint(w.targetElementUniqueId)}>
          {w.targetElementName ?? w.targetElementId}{" "}
          <span className="text-ink-2">{w.targetElementId}</span>
        </span>
      ),
    },
    { field: "parameter", label: "target parameter", value: (w) => w.targetParameter.name },
    {
      field: "source",
      label: "source",
      value: (w) => {
        const def = defs.get(w.definitionId);
        if (!def) return w.definitionId;
        return `${def.sourceParameter.name ?? def.sourceParameter.identity?.name ?? "?"} (${def.relationship}, ${def.reducer})`;
      },
    },
    {
      field: "current",
      label: "current",
      numeric: true,
      value: (w) => linkValueText(w.currentValue),
    },
    {
      field: "proposed",
      label: "proposed",
      numeric: true,
      value: (w) => linkValueText(w.proposedValue),
      cell: (w) => (
        <span data-tone={w.changed ? "caution" : undefined}>{linkValueText(w.proposedValue)}</span>
      ),
    },
    {
      field: "issue",
      label: "issue",
      value: (w) => issueByTarget.get(w.targetElementUniqueId)?.code ?? "",
      cell: (w) => (
        <span data-tone="caution">{issueByTarget.get(w.targetElementUniqueId)?.code}</span>
      ),
    },
  ];

  return (
    <div className="flex flex-col gap-3">
      <KVGrid
        columns={3}
        items={[
          { label: "stored profile", value: res.status.hasStoredProfile ? "yes" : "no" },
          { label: "updater registered", value: res.status.updaterRegistered ? "yes" : "no" },
          { label: "definitions", value: res.status.activeDefinitionCount },
          { label: "assignments", value: res.status.activeAssignmentCount },
          {
            label: "proposed changes",
            value: res.evaluation ? res.evaluation.changedWriteCount : "not evaluated",
            tone: (res.evaluation?.changedWriteCount ?? 0) > 0 ? "caution" : undefined,
          },
          {
            label: "issues",
            value: issues.length,
            tone: issues.length > 0 ? "caution" : undefined,
          },
        ]}
      />
      {writes.length > 0 ? (
        <OpTable
          label="proposed writes"
          caption="proposed writes (nothing applied)"
          columns={columns}
          rows={writes}
          rowKey={(w) => `${w.assignmentId}:${w.targetElementUniqueId}:${w.targetParameter.key}`}
        />
      ) : res.evaluation ? (
        <Empty story="scope" exit="every link target already matches its source">
          no proposed writes
        </Empty>
      ) : (
        <Empty story="scope" exit="request evaluation to see what would be written">
          evaluation not requested
        </Empty>
      )}
      <Issues issues={issues.filter((i) => !i.targetElementUniqueId)} />
      {res.evaluation && (
        <Provenance>
          {res.evaluation.sourceElementCount} source · {res.evaluation.targetElementCount} target
          elements evaluated · {res.appliedWriteCount} writes applied this call
        </Provenance>
      )}
    </div>
  );
}

const MAX_TYPE_COLUMNS = 8;

function FamilyMatrix({ family }: { family: RevitMatrixLoadedFamilies.Res.FamilySnapshotRecord }) {
  const typeNames = family.typeNames.slice(0, MAX_TYPE_COLUMNS);
  const overflow = family.typeNames.length - typeNames.length;
  const columns: OpColumn<RevitMatrixLoadedFamilies.Res.FamilyParameterSnapshot>[] = [
    {
      field: "parameter",
      label: "parameter",
      value: (p) => p.definition.identity.name,
      cell: (p) => (
        <span {...useHint(p.definition.identity.key)}>
          {p.definition.identity.name}{" "}
          <span className="text-ink-2">
            {p.definition.isInstance == null ? "" : p.definition.isInstance ? "inst" : "type"}
          </span>
        </span>
      ),
    },
    ...typeNames.map((typeName) => ({
      field: `t:${typeName}`,
      label: typeName,
      numeric: true,
      value: (p: RevitMatrixLoadedFamilies.Res.FamilyParameterSnapshot) =>
        p.valuesPerType[typeName] ?? "∅",
      cell: (p: RevitMatrixLoadedFamilies.Res.FamilyParameterSnapshot) => (
        <span {...useHint(p.formulaState === "Present" && p.formula ? `= ${p.formula}` : null)}>
          {p.valuesPerType[typeName] ?? "∅"}
        </span>
      ),
    })),
  ];
  return (
    <div>
      <OpTable
        label={family.familyName}
        caption={`${family.familyName}${family.categoryName ? ` — ${family.categoryName}` : ""}`}
        columns={columns}
        rows={family.parameters}
        rowKey={(p) => p.definition.identity.key}
      />
      <Provenance>
        {family.typeNames.length} types
        {overflow > 0 ? ` (${overflow} not shown)` : ""} · {family.placedInstanceCount} placed
        instances
        {family.isPartial ? " · partial snapshot" : ""}
        {family.scheduleNames?.length ? ` · in schedules: ${family.scheduleNames.join(", ")}` : ""}
      </Provenance>
      <Issues issues={family.issues} />
    </div>
  );
}

export function LoadedFamiliesView({ data }: OpViewProps) {
  const rec = asRecord(data);
  if (!rec || !Array.isArray(rec.families)) return <UnrecognizedShape />;
  const res = rec as unknown as RevitMatrixLoadedFamilies.Res.Response;
  if (res.families.length === 0)
    return (
      <Empty story="filter" exit="widen the family filter">
        no families matched
      </Empty>
    );

  return (
    <div className="flex flex-col gap-4">
      {res.families.map((family) => (
        <FamilyMatrix key={family.familyUniqueId} family={family} />
      ))}

      <Issues issues={res.issues.slice(0, 5)} />
      {res.issues.length > 5 && (
        <Provenance>+{res.issues.length - 5} more issues — see raw response</Provenance>
      )}
      {res.page && (
        <Provenance>
          {res.page.returnedCount} of {res.page.totalCount} families
          {res.page.isTruncated ? " · truncated by budget" : ""}
        </Provenance>
      )}
    </div>
  );
}

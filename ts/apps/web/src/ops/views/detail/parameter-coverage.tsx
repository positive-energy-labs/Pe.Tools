import { useNativeObservation } from "@pe/web-kernel/revit/observation";
import type {
  RevitMatrixParameterCoverage,
  RevitMatrixScheduleCoverage,
} from "@pe/host-contracts/generated";
import { SubjectText } from "@pe/ui/teach";
import { Provenance, Section } from "@pe/ui/pane";
import { Chip, Empty } from "@pe/ui/write";
import { mention } from "@pe/web-kernel/attention";
import { elementKey } from "@pe/web-kernel/element-index";
import { useRevitSubjectProps } from "@pe/web-kernel/revit/element-menu";
import { CoverageBar } from "#/ops/coverage-bar";
import { Issues, type OpViewProps, UnrecognizedShape, asRecord } from "#/ops/registry";
import { pageNote } from "./schedules";

/**
 * Sample elements as named Subjects (I1): each by its Revit name with a footnote, never its id,
 * and each answers right-click with Selection Box and Select in the document the op read.
 */
function Samples({
  label,
  handles,
}: {
  label: string;
  handles: readonly { elementId: number; uniqueId: string; displayName: string }[];
}) {
  const refProps = useRevitSubjectProps();
  const doc = useNativeObservation().scope?.document ?? "unbound:ops";
  const byId = new Map(handles.map((h) => [String(h.elementId), h]));
  return (
    <Provenance>
      {label}:{" "}
      <SubjectText
        parts={handles.flatMap((h, i) => [...(i ? [", "] : []), { id: String(h.elementId) }])}
        word={({ id }) => {
          const h = byId.get(id)!;
          // The element menu's declaration rides the mark: teach's Word has no slot of its own for it.
          const mark = {
            ...mention({ doc, key: elementKey(h.uniqueId) }),
            ...refProps(h.elementId),
          };
          return { mark, name: h.displayName, kind: "element" };
        }}
      />
    </Provenance>
  );
}

export function ParameterCoverageView({ data }: OpViewProps) {
  const rec = asRecord(data);
  if (!rec || !Array.isArray(rec.parameters)) return <UnrecognizedShape />;
  const res = rec as unknown as RevitMatrixParameterCoverage.Res.Response;
  if (res.parameters.length === 0)
    return (
      <Empty story="filter" exit="widen the parameter or category scope">
        no parameters in scope
      </Empty>
    );

  return (
    <div className="flex flex-col gap-4">
      {res.parameters.map((entry) => (
        <div key={`${entry.identity.key}:${entry.categoryName ?? ""}`}>
          <div className="mb-1 flex items-baseline gap-2">
            <span>{entry.identity.name}</span>
            {entry.categoryName && <Chip hint="category">{entry.categoryName}</Chip>}
            <span className="text-ink-2">{entry.elementCount} elements</span>
          </div>
          {entry.elementCount > 0 ? (
            <CoverageBar
              total={entry.elementCount}
              segments={[
                { label: "present", count: entry.presentCount, viz: 2 },
                { label: "blank", count: entry.blankCount, viz: 6 },
                { label: "default", count: entry.defaultCount, viz: 3 },
              ]}
            />
          ) : (
            <Empty story="scope" exit="no elements carry this parameter — widen the scope">
              nothing to measure
            </Empty>
          )}
          {entry.samples.length > 0 && <Samples label="samples" handles={entry.samples} />}
          {entry.missingCount > 0 && (
            <Provenance>
              {entry.missingCount} elements lack the parameter entirely (unaccounted band)
            </Provenance>
          )}
        </div>
      ))}
      <Issues issues={res.issues} />
      <Provenance>
        {res.totalElements} elements in scope{pageNote(res.page)}
      </Provenance>
    </div>
  );
}

export function ScheduleCoverageView({ data }: OpViewProps) {
  const rec = asRecord(data);
  if (!rec || typeof rec.totalElements !== "number") return <UnrecognizedShape />;
  const res = rec as unknown as RevitMatrixScheduleCoverage.Res.Response;

  return (
    <div className="flex flex-col gap-3">
      <Section
        label="schedule coverage"
        aside={<span>{res.scheduleCount} schedules considered</span>}
      >
        {res.totalElements > 0 ? (
          <CoverageBar
            total={res.totalElements}
            segments={[
              { label: "scheduled", count: res.coveredElements, viz: 2 },
              { label: "unscheduled", count: res.missingElements, viz: 6 },
            ]}
          />
        ) : (
          <Empty story="scope" exit="widen the category scope, or model something first">
            no elements in scope
          </Empty>
        )}
      </Section>
      {(res.roleSummaries?.length ?? 0) > 0 && (
        <div className="flex flex-wrap gap-1">
          {res.roleSummaries?.map((role) => (
            <Chip key={role.role} hint={role.scheduleNames.join(", ")}>
              {role.role}: {role.scheduleCount} sched / {role.coveredElementCount} elems
            </Chip>
          ))}
        </div>
      )}
      {(res.matchedScheduleNames?.length ?? 0) > 0 && (
        <Provenance>matched schedules: {res.matchedScheduleNames?.join(", ")}</Provenance>
      )}
      {res.missingHandles?.length ? (
        <Samples label="unscheduled samples" handles={res.missingHandles} />
      ) : null}
      <Issues issues={res.issues} />
      <Provenance>
        {res.totalElements} elements in scope{pageNote(res.page)}
      </Provenance>
    </div>
  );
}

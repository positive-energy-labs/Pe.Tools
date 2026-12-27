import { useRef, useState, type ReactNode } from "react";
import type { z } from "zod";
import {
  citationUrl,
  decisionKeyCode,
  detectCitationDiscrepancies,
  isSourceRevisionKey,
  regionSchema,
  sourceRevisionsOf,
  type Author,
  type CellAnchor,
  type Citation,
  type CitationDiscrepancy,
  type CitedIn,
  type Decision,
  type decisionsCommands,
  type DecisionKey,
  type DecisionsReading,
  type RecordedStanding,
  type SourceRevision,
} from "@pe/host-contracts/agent";
import { Button, Chip, Empty, Input, OutcomeLine } from "@pe/ui/write";
import {
  discrepancyLabel,
  EvidenceViewer,
  isInlineCitation,
  type EvidenceViewerProps,
} from "./evidence-viewer.tsx";

export { EvidenceViewer, isInlineCitation, type EvidenceViewerProps };

export type RecordInput = z.output<(typeof decisionsCommands)["decisions.record"]["input"]>;
type RecordedValue = Extract<RecordInput["decision"], { kind: "value" }>;
export interface DecisionDraftRow extends Pick<RecordedValue, "basis" | "fingerprints"> {
  readonly key: DecisionKey;
  readonly label: string;
  readonly value: string | null;
  readonly by?: Author;
}
type Row = Pick<DecisionDraftRow, "key" | "label"> & {
  readonly standing?: RecordedStanding;
  readonly draft?: DecisionDraftRow;
};
interface InspectedEvidence {
  readonly citation: Citation;
  readonly cell: CellAnchor;
  readonly heading: string;
  readonly recordedValue: string | null;
  readonly discrepancy: CitationDiscrepancy | null;
}

const when = (at: string) => new Date(at).toLocaleString();
const cellAnchorKey = ({ rowId, columnKey }: CellAnchor) => `${rowId}\0${columnKey}`;
const defaultCellAnchor = (key: DecisionKey): CellAnchor => ({
  rowId: key.subject,
  columnKey: key.cell,
});
const valueOf = (decision: Decision) =>
  decision.kind === "withdrawal"
    ? "withdrawn"
    : [
        typeof decision.value === "string" ? decision.value : JSON.stringify(decision.value),
        decision.unit,
      ]
        .filter(Boolean)
        .join(" ");
const again = ({ key, why, ...decision }: Decision, label: string, said: string) => {
  const common = { key, label, why: said || why };
  if (decision.kind === "withdrawal") return { ...common, kind: decision.kind };
  const { value, unit, basis, fingerprints, citations } = decision;
  return { ...common, kind: decision.kind, value, unit, basis, fingerprints, citations };
};

export function Citations({
  of,
  at,
  discrepancies = [],
  onInspect,
}: {
  of: readonly Citation[] | undefined;
  at: CitedIn;
  discrepancies?: readonly CitationDiscrepancy[];
  onInspect?: (citation: Citation, discrepancy: CitationDiscrepancy | null) => void;
}) {
  return of?.map((citation, index) => {
    const match = discrepancies.find((entry) => entry.cited.sha256 === citation.sha256) ?? null;
    const targetName = `${citation.label ?? "document"}${citation.page ? `, page ${citation.page}` : ""}`;
    return (
      <span key={index} className="inline-flex flex-wrap items-center gap-1 text-ink-2">
        <span>
          from{" "}
          <a href={citationUrl(citation, at)} target="_blank" rel="noopener" className="underline">
            {citation.label ?? "a document"}
            {citation.page && `, page ${citation.page}`}
          </a>
          {citation.supports && ` for ${citation.supports}`}
        </span>
        {onInspect && isInlineCitation(citation) && (
          <Button
            kind="quiet"
            label={`Inspect ${targetName}`}
            onPress={() => onInspect(citation, match)}
          >
            Inspect
          </Button>
        )}
        {match && (
          <span
            data-discrepancy={match.kind}
            data-tone="caution"
            className="inline-flex flex-wrap items-center gap-1"
          >
            <Chip tone="caution">{discrepancyLabel(match.kind)}</Chip>
            <span className="text-small text-ink-2">
              cited {match.citedBasis} · revised {match.revisedBasis} · model unchanged
            </span>
          </span>
        )}
      </span>
    );
  });
}

function ManualCitationForm({
  label,
  refusal,
  busy,
  onAttach,
  onCancel,
}: {
  label: string;
  refusal: string | null;
  busy?: boolean;
  onAttach: (citation: {
    path: string;
    page: number;
    region: { left: number; top: number; width: number; height: number };
    supports?: string;
  }) => void;
  onCancel: () => void;
}) {
  const [path, setPath] = useState("");
  const [page, setPage] = useState("1");
  const [left, setLeft] = useState("0.1");
  const [top, setTop] = useState("0.1");
  const [width, setWidth] = useState("0.4");
  const [height, setHeight] = useState("0.2");
  const [supports, setSupports] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);

  const submit = () => {
    const trimmed = path.trim();
    if (!trimmed) {
      setValidationError("Enter a PDF file path.");
      return;
    }
    const pageNumber = Number(page);
    if (!Number.isInteger(pageNumber) || pageNumber < 1) {
      setValidationError("Page must be a positive whole number.");
      return;
    }
    const parsedRegion = regionSchema.safeParse({
      left: Number(left),
      top: Number(top),
      width: Number(width),
      height: Number(height),
    });
    if (!parsedRegion.success) {
      setValidationError(parsedRegion.error.issues[0]?.message ?? "Invalid region coordinates.");
      return;
    }
    setValidationError(null);
    onAttach({
      path: trimmed,
      page: pageNumber,
      region: parsedRegion.data,
      ...(supports.trim() ? { supports: supports.trim() } : {}),
    });
  };

  return (
    <div
      data-manual-citation-form=""
      className="flex flex-col gap-1 border border-line bg-(--artifact) p-gutter"
    >
      <div className="flex flex-wrap items-center gap-1">
        <Input
          aria-label={`PDF path for ${label}`}
          className="font-mono"
          placeholder="/path/to/manual.pdf"
          value={path}
          onChange={(event) => setPath(event.target.value)}
        />
        <Input
          aria-label={`PDF page for ${label}`}
          type="number"
          min={1}
          step={1}
          className="w-16 font-mono"
          placeholder="Page"
          value={page}
          onChange={(event) => setPage(event.target.value)}
        />
        <Input
          aria-label={`Supports for ${label}`}
          placeholder="Supports (optional)"
          value={supports}
          onChange={(event) => setSupports(event.target.value)}
        />
      </div>
      <div className="flex flex-wrap items-center gap-1">
        <Input
          aria-label={`Region left for ${label}`}
          type="number"
          min={0}
          max={1}
          step={0.01}
          className="w-20 font-mono"
          placeholder="Left"
          value={left}
          onChange={(event) => setLeft(event.target.value)}
        />
        <Input
          aria-label={`Region top for ${label}`}
          type="number"
          min={0}
          max={1}
          step={0.01}
          className="w-20 font-mono"
          placeholder="Top"
          value={top}
          onChange={(event) => setTop(event.target.value)}
        />
        <Input
          aria-label={`Region width for ${label}`}
          type="number"
          min={0.01}
          max={1}
          step={0.01}
          className="w-20 font-mono"
          placeholder="Width"
          value={width}
          onChange={(event) => setWidth(event.target.value)}
        />
        <Input
          aria-label={`Region height for ${label}`}
          type="number"
          min={0.01}
          max={1}
          step={0.01}
          className="w-20 font-mono"
          placeholder="Height"
          value={height}
          onChange={(event) => setHeight(event.target.value)}
        />
        <Button label="Attach citation" refusal={refusal} busy={busy} onPress={submit} />
        <Button kind="quiet" label="Cancel" onPress={onCancel} />
      </div>
      {validationError && <OutcomeLine kind="error" text={validationError} />}
    </div>
  );
}

function DecisionRow({
  row: { key, label, standing, draft },
  cell,
  selected,
  onSelect,
  registerNode,
  at,
  refusal,
  revisions,
  review,
  onInspect,
  record,
}: {
  row: Row;
  cell: CellAnchor;
  selected: boolean;
  onSelect: () => void;
  registerNode: (node: HTMLLIElement | null) => void;
  at: CitedIn;
  refusal: string | null;
  revisions: readonly SourceRevision[];
  review: ((standing: RecordedStanding) => ReactNode) | undefined;
  onInspect: (evidence: InspectedEvidence) => void;
  record: (input: RecordInput) => Promise<string | null>;
}) {
  const [why, setWhy] = useState("");
  const [citing, setCiting] = useState(false);
  const [state, setState] = useState<{ busy?: true; error?: string | null }>({});
  const send = async (
    decision: RecordInput["decision"],
    proposedBy?: RecordInput["proposedBy"],
  ) => {
    setState({ busy: true });
    const error = await record({
      decision,
      saw: standing?.replaces ?? [],
      proposedBy,
    });
    setState({ error });
    if (!error) {
      setWhy("");
      setCiting(false);
    }
  };
  const act = (
    verb: string,
    decision: () => RecordInput["decision"],
    proposedBy?: RecordInput["proposedBy"],
  ) => (
    <Button
      label={verb}
      refusal={refusal}
      busy={state.busy}
      onPress={() => void send(decision(), proposedBy)}
    />
  );
  const records = standing?.open ?? [];
  const waiting = standing?.waiting;
  const draftAuthor = draft?.by === "pea" ? ({ kind: "pea" } as const) : undefined;
  const canWithdraw = !draft && standing?.inEffect && !standing.contested;
  const activeValue =
    standing?.inEffect?.decision.kind === "value" ? standing.inEffect.decision : null;
  const canCite = !draft && !!activeValue && !standing?.contested;
  const withdraw = () => ({ kind: "withdrawal" as const, key, label, why });
  return (
    <li
      ref={registerNode}
      tabIndex={-1}
      data-decision={label}
      data-cell-row={cell.rowId}
      data-cell-column={cell.columnKey}
      data-selected={selected ? "true" : undefined}
      aria-selected={selected ? "true" : "false"}
      onClick={onSelect}
      className="flex flex-col gap-1 border-b border-line py-1"
    >
      <p>
        {label}
        {standing?.contested && <span data-tone="caution"> · people disagree, newest is used</span>}
      </p>
      {(waiting ? [...records, waiting] : records).map(({ sha256, decision }) => {
        const pending = sha256 === waiting?.sha256;
        const discrepancies =
          decision.kind === "value" ? detectCitationDiscrepancies(decision, revisions) : [];
        return (
          <div key={sha256} className="flex flex-wrap items-center gap-1">
            <span>
              {valueOf(decision)}{" "}
              <span className="text-ink-2">
                {decision.recordedBy}
                {pending
                  ? " · Pea suggestion awaiting review"
                  : decision.proposedBy.kind === "pea" && " · proposed by Pea"}{" "}
                · {when(decision.recordedAt)}
                {decision.why && ` · ${decision.why}`}
              </span>
            </span>
            {decision.kind === "value" && (
              <Citations
                of={decision.citations}
                at={at}
                discrepancies={discrepancies}
                onInspect={(citation, discrepancy) => {
                  onSelect();
                  onInspect({
                    citation,
                    cell,
                    heading: label,
                    recordedValue: valueOf(decision),
                    discrepancy,
                  });
                }}
              />
            )}
            {pending
              ? act(
                  decision.kind === "withdrawal"
                    ? "Accept withdrawal"
                    : `Accept ${valueOf(decision)}`,
                  () => again(decision, label, why),
                  decision.proposedBy,
                )
              : (standing?.contested || waiting) &&
                act(
                  decision.kind === "withdrawal" ? "Keep withdrawn" : `Keep ${valueOf(decision)}`,
                  () => again(decision, label, why),
                  decision.proposedBy,
                )}
          </div>
        );
      })}
      {standing && review?.(standing)}
      {draft && (
        <p>
          <span className="font-strong">{draft.value ?? "withdraw"}</span>{" "}
          <span className="text-ink-2">not recorded, only on this computer</span>
        </p>
      )}
      <div className="flex flex-wrap items-center gap-1">
        {(draft || canWithdraw || standing?.contested) && (
          <Input
            aria-label={`Why, for ${label}`}
            placeholder="Why"
            value={why}
            onChange={(event) => setWhy(event.target.value)}
          />
        )}
        {draft &&
          (draft.value === null
            ? act("Record withdrawal", withdraw, draftAuthor)
            : act(
                `Record ${draft.value}`,
                () => {
                  const { value, basis, fingerprints } = draft;
                  return { kind: "value", key, label, value, why, basis, fingerprints };
                },
                draftAuthor,
              ))}
        {canCite && !citing && (
          <Button
            kind="quiet"
            label={`Cite PDF for ${label}`}
            refusal={refusal}
            onPress={() => {
              onSelect();
              setCiting(true);
            }}
          >
            Cite PDF
          </Button>
        )}
        {canWithdraw && act("Withdraw", withdraw)}
      </div>
      {canCite && citing && activeValue && (
        <ManualCitationForm
          label={label}
          refusal={refusal}
          busy={state.busy}
          onCancel={() => setCiting(false)}
          onAttach={(citation) => {
            const { value, unit, basis, fingerprints, citations } = activeValue;
            void send({
              kind: "value",
              key,
              label,
              value,
              unit,
              why: why || activeValue.why,
              basis,
              fingerprints,
              citations: [...(citations ?? []), citation],
            });
          }}
        />
      )}
      {state.error && <OutcomeLine kind="error" text="Not recorded." detail={state.error} />}
    </li>
  );
}

export function Decisions({
  reading: { problem, decisions, heard, unusable, sourceRevisions },
  at,
  drafts = [],
  revisedSources = [],
  cellAnchorOf,
  labelOf,
  review,
  onReturnToCell,
  record,
}: {
  reading: DecisionsReading;
  at: CitedIn;
  drafts?: readonly DecisionDraftRow[];
  revisedSources?: readonly SourceRevision[];
  cellAnchorOf?: (key: DecisionKey) => CellAnchor | null | undefined;
  labelOf?: (key: DecisionKey) => string | null | undefined;
  review?: (standing: RecordedStanding) => ReactNode;
  onReturnToCell?: (cell: CellAnchor) => void;
  record: (input: RecordInput) => Promise<string | null>;
}) {
  const [selectedCell, setSelectedCell] = useState<CellAnchor | null>(null);
  const [inspecting, setInspecting] = useState<InspectedEvidence | null>(null);
  const cellNodes = useRef(new Map<string, HTMLLIElement>());

  const revisions = sourceRevisionsOf(decisions, [...(sourceRevisions ?? []), ...revisedSources]);
  const rows = new Map<string, Row>(
    decisions.flatMap((standing) => {
      const first = standing.open[0] ?? standing.waiting;
      const { key } = standing;
      if (!first || isSourceRevisionKey(key)) return [];
      const label = labelOf?.(key) || first.decision.label;
      return [[decisionKeyCode(key), { key, label, standing }] as const];
    }),
  );
  for (const draft of drafts) {
    const code = decisionKeyCode(draft.key);
    const existing = rows.get(code);
    rows.set(code, {
      ...draft,
      ...existing,
      label: existing?.label || labelOf?.(draft.key) || draft.label,
      draft,
    });
  }

  const handleCloseViewer = (returned: CellAnchor | null) => {
    setInspecting(null);
    if (!returned) return;
    setSelectedCell(returned);
    if (onReturnToCell) {
      onReturnToCell(returned);
      return;
    }
    cellNodes.current.get(cellAnchorKey(returned))?.focus({ preventScroll: true });
  };

  return (
    <section aria-label="Team decisions" className="flex flex-col gap-1">
      {problem && (
        <p role="status" data-tone="caution" data-decisions-problem={problem.code}>
          {problem.message}
        </p>
      )}
      {unusable > 0 && (
        <p role="status" data-tone="caution">
          {unusable} {unusable === 1 ? "file" : "files"} cannot be read yet, so a coworker’s
          decision may still be arriving.
        </p>
      )}
      {!problem && !rows.size && (
        <Empty story="scope" exit="Record a decision">
          Nothing recorded here yet
        </Empty>
      )}
      <ul>
        {[...rows]
          .sort(([, a], [, b]) => a.label.localeCompare(b.label))
          .map(([code, row]) => {
            const cell = cellAnchorOf?.(row.key) ?? defaultCellAnchor(row.key);
            const cellKey = cellAnchorKey(cell);
            const selected = selectedCell !== null && cellAnchorKey(selectedCell) === cellKey;
            return (
              <DecisionRow
                key={code}
                row={row}
                cell={cell}
                selected={selected}
                onSelect={() => setSelectedCell(cell)}
                registerNode={(node) => {
                  if (node) cellNodes.current.set(cellKey, node);
                  else cellNodes.current.delete(cellKey);
                }}
                at={at}
                refusal={problem?.message ?? null}
                revisions={revisions}
                review={review}
                onInspect={(evidence) => setInspecting(evidence)}
                record={record}
              />
            );
          })}
      </ul>
      {heard.length > 0 && (
        <p className="text-ink-2">
          Last heard from{" "}
          {heard
            .map(({ person, lastRecordedAt }) => `${person} ${when(lastRecordedAt)}`)
            .join(", ")}
        </p>
      )}
      <EvidenceViewer
        open={inspecting !== null}
        citation={inspecting?.citation ?? null}
        at={at}
        cell={inspecting?.cell ?? null}
        heading={inspecting?.heading}
        recordedValue={inspecting?.recordedValue ?? null}
        discrepancy={inspecting?.discrepancy ?? null}
        onClose={handleCloseViewer}
      />
    </section>
  );
}

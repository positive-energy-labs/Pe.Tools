import { useHint } from "@pe/ui/overlay";
import { Provenance, Section } from "@pe/ui/pane";
import { Chip, Empty } from "@pe/ui/write";
import { KVGrid } from "#/ops/primitives";
import {
  type OpViewProps,
  UnrecognizedShape,
  asNumber,
  asRecord,
  asRecords,
  asString,
  text,
} from "#/ops/registry";

export function handleId(handle: Record<string, unknown> | undefined): string {
  if (!handle) return "∅";
  const elementId = asNumber(handle.elementId);
  if (elementId !== undefined) return String(elementId);
  return asString(handle.uniqueId) ?? "∅";
}

function handleLabel(handle: Record<string, unknown> | undefined): string {
  return (handle && asString(handle.label)) || "∅";
}

export function HandleChip({ handle }: { handle: Record<string, unknown> }) {
  const kind = asString(handle.kind);
  return <Chip hint={`${kind ?? "?"} · ${handleId(handle)}`}>{handleLabel(handle)}</Chip>;
}

function truncateMiddle(value: string, max = 64): string {
  if (value.length <= max) return value;
  const head = Math.ceil((max - 1) / 2);
  const tail = Math.floor((max - 1) / 2);
  return `${value.slice(0, head)}…${value.slice(value.length - tail)}`;
}

function docKind(doc: Record<string, unknown>): string {
  return doc.isFamilyDocument === true ? "rfa" : "rvt";
}

function DocFactChips({ doc }: { doc: Record<string, unknown> }) {
  return (
    <>
      {doc.isWorkshared === true && (
        <Chip hint="worksharing is enabled on this document">workshared</Chip>
      )}
      {doc.isModelInCloud === true && <Chip hint="this model lives in the cloud">cloud</Chip>}
      {doc.isReadOnly === true && (
        <Chip tone="caution" hint="document is read-only — no write can land">
          read-only
        </Chip>
      )}
      {doc.isModifiable === false && doc.isReadOnly !== true && (
        <Chip tone="caution" hint="document is not modifiable right now">
          not modifiable
        </Chip>
      )}
    </>
  );
}

export function ContextSummaryView({ data }: OpViewProps) {
  const res = asRecord(data);
  const documents = res && asRecord(res.documents);
  if (!res || !documents) return <UnrecognizedShape />;

  const activeDoc = asRecord(documents.activeDocument);
  const activeView = asRecord(res.activeView);
  const selection = asRecord(res.selection) ?? {};
  const browser = asRecord(res.browser) ?? {};
  const visibleCategories = asRecords(res.visibleCategories);

  const selectedCount = asNumber(selection.selectedElementCount) ?? 0;
  const returnedCount = asNumber(selection.returnedElementCount) ?? 0;
  const sheetPlacements = activeView ? asRecords(activeView.sheetPlacements) : [];

  const docPath = activeDoc && asString(activeDoc.path);

  return (
    <div className="flex flex-col gap-5">
      <div className="min-w-0">
        <div className="caps text-ink-2">document</div>
        <div className="mt-0.5 flex min-w-0 items-baseline gap-2">
          <span
            {...useHint(activeDoc && text(activeDoc.title))}
            className="min-w-0 truncate text-title"
          >
            {activeDoc ? text(activeDoc.title) : "no active document"}
          </span>
          {activeDoc && <span className="shrink-0 font-mono text-ink-2">{docKind(activeDoc)}</span>}
        </div>
        {docPath && (
          <div {...useHint(docPath)} className="mt-0.5 font-mono text-ink-2">
            {truncateMiddle(docPath, 72)}
          </div>
        )}
        {activeDoc && (
          <div className="mt-1.5 flex flex-wrap items-center gap-1">
            <DocFactChips doc={activeDoc} />
          </div>
        )}

        {activeView && (
          <div className="mt-2.5 flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 pt-2">
            <span className="caps text-ink-2">on stage</span>
            <Chip hint="view kind">{text(activeView.viewType)}</Chip>
            <span {...useHint(text(activeView.title))} className="min-w-0 truncate">
              {text(activeView.title)}
            </span>
            <span className="font-mono">1:{text(activeView.scale)}</span>
            {asString(activeView.levelName) && (
              <Chip hint="level of the active view">{text(activeView.levelName)}</Chip>
            )}
            {asString(activeView.viewTemplateName) && (
              <Chip hint="view template applied to the active view">
                {text(activeView.viewTemplateName)}
              </Chip>
            )}
            {sheetPlacements.map((p, i) => (
              <span
                key={i}
                {...useHint(p.isActiveSheet === true ? "this is the active sheet" : null)}
                className={p.isActiveSheet === true ? undefined : "text-ink-2"}
              >
                on {text(p.sheetNumber)} {text(p.sheetName)}
              </span>
            ))}
          </div>
        )}
      </div>

      <Section label="session">
        <KVGrid
          columns={3}
          items={[
            { label: "selection", value: `${selectedCount} selected` },
            { label: "open documents", value: text(documents.openDocumentCount) },
            { label: "views", value: text(browser.viewCount) },
            { label: "sheets", value: text(browser.sheetCount) },
            { label: "schedules", value: text(browser.scheduleCount) },
            { label: "families", value: text(browser.familyCount) },
          ]}
        />
        {selectedCount !== returnedCount && (
          <Provenance>
            selection: {returnedCount} of {selectedCount} entries returned
          </Provenance>
        )}
      </Section>

      <Section
        label="visible categories"
        aside={<span>{visibleCategories.length} categories</span>}
      >
        {visibleCategories.length === 0 ? (
          <Empty story="scope" exit="open a view with model elements and re-run">
            no visible categories reported
          </Empty>
        ) : (
          <div className="flex flex-wrap gap-1">
            {visibleCategories.map((cat, i) => {
              const handle = asRecord(cat.handle);
              return (
                <Chip key={i} hint={handle ? handleId(handle) : "no handle"}>
                  {handle ? handleLabel(handle) : "?"} {text(cat.elementCount)}
                </Chip>
              );
            })}
          </div>
        )}
        <Provenance>
          scope: active view · counts are observed at call time, not proven complete
        </Provenance>
      </Section>
    </div>
  );
}

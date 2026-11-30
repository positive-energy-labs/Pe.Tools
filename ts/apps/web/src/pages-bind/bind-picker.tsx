/**
 * Bind a Page (opened by the Page's chip, "Bind…"): pin a document or unbind.
 * The app is the human door; the Page only shows what the host resolved. Wave 1 binds the
 * `default` slot.
 */
import { type PageChoice, type PageTargetReading } from "@pe/agent-contracts";

import { Button } from "@pe/kit/lang/button";
import { EmptyState } from "@pe/kit/lang/empty";
import { Row } from "@pe/kit/lang/row";
import { emptyListState, listOf, useList } from "@pe/kit/lang/collection";
import { ListView } from "@pe/kit/lang/list-view";
import { Section } from "@pe/kit/lang/section";

/** One open lifetime a pin can name, including detached and unsaved documents. */
export interface Pinnable {
  title: string;
  address: string | null;
  revit: string;
  key: import("@pe/agent-contracts").DocumentKey;
}

/** What a write would do, in the chip's own words. */
const writeMark = (write: PageTargetReading["write"]) => (!write ? "—" : write.kind);

const subjectOf = (reading: PageTargetReading) =>
  reading.resolution.kind === "resolved"
    ? (reading.document?.title ?? "")
    : reading.resolution.kind === "choose"
      ? `choose: ${reading.resolution.reason}`
      : reading.resolution.kind;

const BINDING = "Binding… the host answers once it has listed the Pods.";
const keyOf = (doc: Pinnable) => doc.key;

export function BindPicker({
  slug,
  back,
  reading,
  documents,
  inventory,
  outcome,
  binding: busy = false,
  onBack,
  onBind,
}: {
  slug: string;
  /** The viewed Page's link, its query intact. */
  back: string;
  reading: PageTargetReading | null;
  documents: readonly Pinnable[] | null;
  inventory?: import("@pe/agent-contracts").Reading<unknown>;
  /** The last bind's answer: the host's refusal, or null. */
  outcome: { ok: boolean; message: string } | null;
  /** A bind is in flight: every option is inert and says why, and the form is `aria-busy`. */
  binding?: boolean;
  /** Returns to the viewed Page in this document; the href alone stays for a new tab. */
  onBack?: () => void;
  onBind: (slot: PageChoice) => void;
}) {
  const binding = reading?.binding ?? null;
  const items = documents ?? [];
  const bound =
    binding?.kind === "pinned" ? items.find((doc) => doc.key === binding.key) : undefined;
  const list = useList({
    ...(inventory ? listOf(inventory, () => items) : {}),
    items,
    keyOf,
    search: (doc) => ({ text: [doc.title, doc.revit, doc.address] }),
    state: { ...emptyListState(), selected: bound ? [keyOf(bound)] : [] },
    refusalOf: () => (busy ? BINDING : null),
    onPick: (doc) => onBind({ kind: "pinned", key: doc.key }),
  });
  return (
    <div
      className="flex min-h-0 flex-1 flex-col gap-4"
      data-testid="pages-bind"
      aria-busy={busy || undefined}
    >
      <Section
        label={`Bind ${reading?.page ?? slug}`}
        aside={
          <>
            <a
              href={back}
              onClick={
                onBack &&
                ((event) => {
                  if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey)
                    return;
                  event.preventDefault();
                  onBack();
                })
              }
            >
              Back to the Page
            </a>
            <Button
              label="Unbind"
              kind="framed"
              refusal={busy ? BINDING : binding?.kind === "none" ? "This Page is not bound." : null}
              onClick={() => onBind({ kind: "none" })}
            />
          </>
        }
      >
        {reading ? (
          <Row
            label={subjectOf(reading) || "no document"}
            aside={binding?.kind ?? ""}
            meta={<span className="face-mono">{writeMark(reading.write)}</span>}
            title={reading.write?.kind === "read" ? reading.write.refusal.reason : undefined}
          />
        ) : (
          <EmptyState story="scope" exit="reading the Page's binding from the host">
            no reading yet
          </EmptyState>
        )}
        {busy ? (
          <p className="m-0 t-small text-ink-2" role="status">
            {BINDING}
          </p>
        ) : outcome ? (
          <p
            className={`m-0 t-small ${outcome.ok ? "text-ink-2" : ""}`}
            data-tone={outcome.ok ? undefined : "caution"}
            role="status"
          >
            {outcome.message}
          </p>
        ) : null}
      </Section>
      <ListView
        list={list}
        aria-label="bind targets"
        empty={
          documents === null
            ? {
                message: "reading open documents",
                exit: "the host answers in a moment",
              }
            : {
                message: "no open documents",
                exit: "open a document in Revit",
              }
        }
        row={(doc) => ({
          label: doc.title,
          aside: doc.revit,
          title: "Pin this opening to let the Page act on it.",
        })}
      />
    </div>
  );
}

import { Link } from "#/route/address-link";
import { historyOf, captureVisit } from "#/route/url";
/**
 * The transcript's record lines for Pea's route work. No verbs: `open ›` hosts the owning route
 * beside the thread, where the Work's cells and a receipt's read and stop verbs live.
 */
import type { ReactNode } from "react";
import { useRouter } from "@tanstack/react-router";
import type { ActionReceipt } from "@pe/agent-contracts";
import type { PageRecord } from "@pe/agent-contracts/pea-session";
import { subjectCode } from "@pe/agent-contracts/subject-ref";

const oneName = (name: string) => ({
  kind: "ids" as const,
  ids: [subjectCode({ keyKind: "name", key: [name] })],
});

import { Button } from "@pe/kit/lang/button";
import { TooltipHint } from "@pe/kit/lang/tooltip";
import { previousOf, useReading } from "#/work/host-reading";
import {
  receiptRoute,
  actionPlace,
  actionWord,
  chatPluginTitle,
  type ActionCall,
  type ProposedRecord,
} from "./chat-plugins";
import { useShellNavigation } from "#/frame/navigation";
import { NativeReadingReferences } from "#/revit/reading-references";
import { Thumbnail } from "./thumbnail";

const line = "flex min-w-0 items-baseline gap-2 t-small text-ink-2";

/** `Pea changed {n} cells in {Route} · {Subject}`: counts are the call's own, never live Work. */
export function ProposedLine({ record }: { record: ProposedRecord }) {
  const navigation = useShellNavigation();
  const router = useRouter({ warn: false });
  const place = record.place;
  return (
    <div className={line} data-proposed={record.route}>
      <span className="truncate">
        Pea changed {record.changes} cell{record.changes === 1 ? "" : "s"} in{" "}
        {chatPluginTitle(record.route)}
        {record.subject ? ` · ${record.subject}` : ""}
      </span>
      <Button
        kind="quiet"
        label="open ›"
        refusal={place.ok ? null : place.refusal}
        onClick={() =>
          place.ok &&
          void navigation?.open(
            captureVisit(historyOf(router)),
            place.route,
            place.page,
            place.carry,
          )
        }
      >
        open ›
      </Button>
      {!place.ok ? <span data-tone="caution">{place.refusal}</span> : null}
    </div>
  );
}

/**
 * `Pea ran {action} in {Route} · {state}`: the state is the receipt's CURRENT one, read live, and
 * only `succeeded` reads as done. An action no plugin route owns keeps its receipt link.
 */
export function ActionLine({
  call,
  told,
}: {
  call: ActionCall;
  /** The call itself failed and its run's row already said so: the state takes the line's ink. */
  told: boolean;
}) {
  const navigation = useShellNavigation();
  const router = useRouter({ warn: false });
  const reading = useReading<ActionReceipt[]>({ kind: "receipts", id: call.id });
  const row = previousOf(reading)?.find((candidate) => candidate.id === call.id);
  // A control (`action.cancel`) names the original receipt; its key is the action's own.
  const key = row?.key ?? call.key;
  const route = receiptRoute(key, row);
  const place = route ? actionPlace(route, row) : null;
  const state = row?.state ?? (reading.state === "failed" ? "Status unavailable" : "reading");
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className={line} data-action={call.id}>
        <span className="truncate">
          Pea ran {route ? actionWord(key) : key}
          {route ? ` in ${chatPluginTitle(route)}` : ""} ·{" "}
          <span
            className="face-mono"
            data-tone={
              state === "succeeded"
                ? "done"
                : told || state === "running" || state === "reading"
                  ? undefined
                  : "caution"
            }
          >
            {state === "reading" ? "Checking status…" : state}
          </span>
        </span>
        {place?.ok ? (
          <Button
            kind="quiet"
            label="open ›"
            onClick={() =>
              void navigation?.open(
                captureVisit(historyOf(router)),
                place.route,
                place.page,
                place.carry,
              )
            }
          >
            open ›
          </Button>
        ) : (
          // Why there is no `open ›` is the link's hint, not a second toned line under it.
          <TooltipHint content={place && !place.ok ? place.refusal : undefined}>
            <Link to="/ops" search={{ actionId: call.id } as never}>
              Action details ›
            </Link>
          </TooltipHint>
        )}
      </div>
      {row?.state === "succeeded" ? <NativeReadingReferences receipt={row} /> : null}
    </div>
  );
}

/**
 * Text Pea or a Page supplied, without the characters that hide or reorder what it shows: format
 * and direction controls, other control characters (line breaks stay) and default-ignorables.
 */
const visibleText = (text: string) =>
  text.replace(/(?![\n\t])[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "");

/** Where a refused publication stopped. Each happens before this attempt writes anything. */
const REFUSED = {
  check: {
    where: "its name or HTML was refused",
    next: "Ask Pea to fix what the details name and publish again.",
  },
  capture: {
    where: "its preview did not render",
    next: "Ask Pea to fix the errors the details name and publish again.",
  },
} as const;

/** Why the save refused a publication, as far as the journal recorded its reason. */
const CONFLICT = {
  changed: {
    why: "the Page changed before it saved. Nothing was overwritten.",
    next: "Ask Pea to read the Page again and republish it.",
  },
  claimed: {
    why: "more than one place claims this Page's name. Nothing was overwritten.",
    next: "Rename or remove the other copy the details name, then ask Pea to publish again.",
  },
  other: { why: "the save was refused; the details say why.", next: undefined },
} as const;

/** The host's own words, the raw error and any stack, kept out of the card body until asked. */
function Detail({ text }: { text: string }) {
  return (
    <details className="text-ink-2">
      <summary className="cursor-pointer">Details</summary>
      <pre className="whitespace-pre-wrap break-words t-small">{visibleText(text)}</pre>
    </details>
  );
}

/**
 * A Page publication, from the host's action journal alone: `Pea published {title} · open ›` over
 * its capture. `open ›` is the Page opener every Page link uses, and the Page shows its own current
 * version. Each sentence says only what the journal's row for this publication proves; a changed
 * state is announced politely.
 */
export function PageLine({ page }: { page: PageRecord }) {
  const navigation = useShellNavigation();
  const router = useRouter({ warn: false });
  if ("unreadable" in page)
    return (
      <div role="status" className={line} data-page-state="unreadable">
        The host can't read its record of this Page publication right now, so no outcome is shown.
      </div>
    );
  if ("ambiguous" in page)
    return (
      <div role="status" className={line} data-page-state="ambiguous">
        More than one Page publication claims this call, so no outcome is shown.
      </div>
    );
  const { slug, outcome } = page;
  const title = visibleText(page.title);
  const open = (
    <Button
      kind="quiet"
      label={`Open Page ${title}`}
      onClick={() =>
        void navigation?.open(
          captureVisit(historyOf(router)),
          "page",
          { page: oneName(slug), query: {}, fragment: "" },
          {},
        )
      }
    >
      open ›
    </Button>
  );
  const shell = (state: string, children: ReactNode) => (
    <div
      role="status"
      className="flex min-w-0 flex-col gap-0.5 t-small text-ink-2"
      data-page={slug}
      data-page-state={state}
    >
      {children}
    </div>
  );
  const caution = (text: string) => <span data-tone="caution">{text}</span>;
  switch (outcome.state) {
    case "publishing":
      return shell("publishing", <span>Publishing Page {title}…</span>);
    case "unconfirmed":
      return shell(
        "unconfirmed",
        <div className={line}>
          {caution(`Couldn't confirm whether Page ${title} was published.`)}
          {open}
        </div>,
      );
    case "published": {
      return shell(
        "published",
        <>
          <div className={line}>
            <span>Pea published Page {title}</span>
            {open}
          </div>
          <Thumbnail image={{ kind: "capture", sha256: outcome.capture.sha256 }} name={title} />
        </>,
      );
    }
    case "refused": {
      const phase = outcome.phase ? REFUSED[outcome.phase] : undefined;
      return shell(
        "refused",
        <>
          {caution(
            `Page ${title} was not published: ${phase?.where ?? "it stopped before saving"}. Nothing was changed.`,
          )}
          <span>{phase?.next ?? "Ask Pea to publish it again."}</span>
          <Detail text={outcome.detail} />
        </>,
      );
    }
    case "conflict": {
      const conflict = CONFLICT[outcome.reason];
      return shell(
        "conflict",
        <>
          {caution(`Page ${title} was not published: ${conflict.why}`)}
          {conflict.next ? <span>{conflict.next}</span> : null}
          <Detail text={outcome.detail} />
        </>,
      );
    }
    case "failed":
      return shell(
        "failed",
        <>
          {caution(`Page ${title} could not be saved.`)}
          <Detail text={outcome.detail} />
        </>,
      );
    case "stopped":
      return shell(
        "stopped",
        <span>Publishing Page {title} was stopped before it saved. Nothing was changed.</span>,
      );
    case "uncertain":
      return shell(
        "uncertain",
        <>
          <div className={line}>
            {caution(`Page ${title} may or may not have been updated; open it to check.`)}
            {open}
          </div>
          <Detail text={outcome.detail} />
        </>,
      );
  }
}

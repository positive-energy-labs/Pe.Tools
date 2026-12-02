/**
 * The transcript's record lines for Pea's route work. No verbs: `open ›` hosts the owning route
 * beside the thread, where the Work's cells and a receipt's read and stop verbs live.
 */
import { Link } from "@tanstack/react-router";
import { captureUrl, type ActionReceipt } from "@pe/agent-contracts";
import { runtimeStreamUrl } from "@pe/web-kernel/host/runtime";
import { oneName } from "@pe/web-kernel/route/typed-route";

import { Button } from "@pe/kit/lang/button";
import { TooltipHint } from "@pe/kit/lang/tooltip";
import { previousOf, useReading } from "#/host/resource-state";
import {
  receiptRoute,
  actionPlace,
  actionWord,
  chatPluginTitle,
  type ActionCall,
  type ProposedRecord,
} from "./chat-plugins";
import { useShellNavigation } from "#/shell/kernel-root";
import { NativeReadingReferences } from "#/revit/reading-references";
import { Thumbnail } from "./thumbnail";
import type { PageRecord } from "./transcript";

const line = "flex min-w-0 items-baseline gap-2 t-small text-ink-2";

/** `Pea changed {n} cells in {Route} · {Subject}`: counts are the call's own, never live Work. */
export function ProposedLine({ record }: { record: ProposedRecord }) {
  const navigation = useShellNavigation();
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
        onClick={() => place.ok && void navigation?.open(place.route, place.page, place.carry)}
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
            onClick={() => void navigation?.open(place.route, place.page, place.carry)}
          >
            open ›
          </Button>
        ) : (
          // Why there is no `open ›` is the link's hint, not a second toned line under it.
          <TooltipHint content={place && !place.ok ? place.refusal : undefined}>
            <Link to="/$route" params={{ route: "ops" }} search={{ actionId: call.id }}>
              Action details ›
            </Link>
          </TooltipHint>
        )}
      </div>
      {row?.state === "succeeded" ? <NativeReadingReferences receipt={row} /> : null}
    </div>
  );
}

/** Where a publication stopped, and what Pea does next. The prior Page is unchanged in each. */
const PAGE_PHASES = {
  check: {
    where: "its name or HTML was refused",
    next: "Ask Pea to fix what is named here and publish again.",
  },
  capture: {
    where: "its preview did not render",
    next: "Ask Pea to fix the errors named here and publish again.",
  },
  save: {
    where: "it could not be saved",
    next: "Ask Pea to read the Page again and republish it.",
  },
} as const;

/**
 * A Page publication, from its own tool result: `Pea published {title} · open ›` over its capture.
 * `open ›` is the Page opener every Page link uses, on this host run, whatever the reply says. A
 * republished Page keeps one card, its latest; a failure says where it stopped and what to do.
 */
export function PageLine({ record }: { record: PageRecord }) {
  const navigation = useShellNavigation();
  const { slug, title, publication, superseded } = record;
  const open = (
    <Button
      kind="quiet"
      label={`Open Page ${title}`}
      onClick={() =>
        void navigation?.open("page", { page: oneName(slug), query: {}, fragment: "" }, {})
      }
    >
      open ›
    </Button>
  );
  if (publication.state === "publishing")
    return (
      <div className={line} data-page={slug} data-page-state="publishing">
        <span className="truncate">Publishing Page {title}…</span>
      </div>
    );
  if (publication.state === "failed") {
    const phase = publication.phase ? PAGE_PHASES[publication.phase] : null;
    return (
      <div
        className="flex min-w-0 flex-col gap-0.5 t-small"
        data-page={slug}
        data-page-state={superseded ? "superseded" : "failed"}
      >
        <span data-tone={superseded ? undefined : "caution"}>
          Page {title} was not published{phase ? `: ${phase.where}` : ""}.
          {superseded ? " A later publish succeeded." : ""}
        </span>
        {superseded ? null : (
          <>
            <span className="whitespace-pre-wrap text-ink-2">{publication.reason}</span>
            <span className="text-ink-2">
              {phase?.next ?? "Ask Pea to publish it again."} The Page as it was is unchanged.
            </span>
          </>
        )}
      </div>
    );
  }
  if (superseded)
    return (
      <div className={line} data-page={slug} data-page-state="superseded">
        <span className="truncate">Pea published Page {title} · published again below</span>
      </div>
    );
  const src = captureUrl(publication.capture.sha256);
  return (
    <div className="flex min-w-0 flex-col gap-1" data-page={slug} data-page-state="published">
      <div className={line}>
        <span className="truncate">Pea published Page {title}</span>
        {open}
      </div>
      <Thumbnail src={typeof window === "undefined" ? src : runtimeStreamUrl(src)} name={title} />
    </div>
  );
}

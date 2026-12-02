import { Link } from "#/route/address-link";
import { historyOf, captureVisit } from "#/route/address-transport";
/**
 * The transcript's record lines for Pea's route work. No verbs: `open ›` hosts the owning route
 * beside the thread, where the Work's cells and a receipt's read and stop verbs live.
 */
import { useRouter } from "@tanstack/react-router";
import type { ActionReceipt } from "@pe/agent-contracts";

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

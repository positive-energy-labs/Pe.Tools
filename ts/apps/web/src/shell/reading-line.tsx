import { OutcomeLine } from "@pe/kit/lang/outcome";
import type { ReadingState } from "@pe/agent-contracts";
import { BridgeWireCodes } from "@pe/host-contracts/pe-revit-contract";
import { reasonOf, type Absent } from "@pe/web-kernel/route/typed-route";

/** The shell's one line for a value-less reading (routes CONTRACTS.md, "Reading state"): reading, refused,
 *  or not yet run. Every pane, the subject and a body's second reading draw this same line. */
export function absentLine(state: Absent, label = "Reading") {
  const reason = reasonOf(state);
  // The bridge includes its native outcome in the message. Keep it available for diagnosis.
  const queueBusy =
    state.state === "refused" &&
    (reason === BridgeWireCodes.QueueUnresponsive ||
      reason.startsWith(`Revit task ended with 'refused' (${BridgeWireCodes.QueueUnresponsive})`));
  const repeatsLabel =
    reason.toLowerCase().startsWith(label.toLowerCase()) &&
    !/^[\p{L}\p{N}]/u.test(reason.slice(label.length));
  return (
    <div data-reading={state.state}>
      <OutcomeLine
        kind={
          state.state === "reading" ? "busy" : state.state === "refused" ? "refused" : "advisory"
        }
        label={
          queueBusy ? "Revit is busy and couldn’t finish this read." : repeatsLabel ? reason : label
        }
        says={queueBusy || repeatsLabel ? undefined : reason}
        detail={queueBusy ? reason : undefined}
      />
    </div>
  );
}

/** A basis that failed (a Work feed failure) is damage on the pane it starves (I2): the one failure line. */
export const failureLine = (label: string, detail: string) => (
  <OutcomeLine kind="error" label={label} detail={detail} />
);

/** The shell's overlay words for a present value that is not current; null for a ready or value-less state. */
export const retainedLine = (state: ReadingState<unknown>) =>
  state.state === "refreshing"
    ? (state.reason ?? "Showing previous Value; refreshing")
    : state.state === "stale"
      ? "Showing previous Value; refresh needed"
      : null;

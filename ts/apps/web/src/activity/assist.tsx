/**
 * Provider-assisted drafting beside the local draft. Shown only when this computer's runtime names
 * a verified private processor. Each use is one explicit approval of the exact provider, model and
 * HTTPS origin shown; the approval clears after every attempt. The Host builds the prompt from its
 * own read and the context this revision selected, checks the answer, and stores a new revision the
 * person edits and accepts as usual. Nothing is accepted, proposed or retried from here.
 */
import { useEffect, useState } from "react";
import {
  timeAssistCancelResultSchema,
  timeAssistCheckResultSchema,
  timeDayStateSchema,
  type TimeAssistDestination,
  type TimeDayState,
  type TimeDraft,
} from "@pe/host-contracts/agent";
import { Button } from "@pe/ui/write";
import { sendTime, type TimeProblem } from "#/work/time-door";
import { Refusal } from "./draft";

const providerWords: Record<TimeAssistDestination["provider"], string> = {
  "aperture-claude": "Claude through a separate Aperture gateway",
};
const clock = (ms: number) =>
  new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" }).format(ms);

export function ProviderDraft(p: {
  day: string;
  zone: string;
  draft: TimeDraft;
  /** Why the stored revision cannot be replaced right now, or null. */
  blocked: string | null;
  /** Owned by the draft, which locks its editor while a fill runs. */
  running: boolean;
  setRunning: (running: boolean) => void;
  /** A stored revision from the processor's fill. */
  adopt: (state: TimeDayState) => void;
  /** A refusal's code, so the draft can offer a reload when its revision or window moved on. */
  refused: (code: string | null) => void;
}) {
  const [destination, setDestination] = useState<TimeAssistDestination | null>(null);
  const [approved, setApproved] = useState(false);
  const { running, setRunning } = p;
  const [problem, setProblem] = useState<TimeProblem | null>(null);
  const [checks, setChecks] = useState(0);

  // Read what would be approved; refusal or absence both mean no remote option.
  useEffect(() => {
    const abort = new AbortController();
    void sendTime("time.assist.check", {}, timeAssistCheckResultSchema, abort.signal).then(
      (answer) => setDestination(answer.ok ? answer.value.destination : null),
      () => setDestination(null),
    );
    return () => abort.abort();
  }, [checks]);

  const { assist } = p.draft;
  const provenance = assist && (
    <p className="text-ink-2" data-time-assist-provenance={assist.approvalId}>
      Fields of {assist.filled.length} measured entries drafted by {providerWords[assist.provider]}{" "}
      · model <span className="font-mono">{assist.model}</span> at{" "}
      <span className="font-mono">{assist.endpointOrigin}</span> from {assist.contextIds.length}{" "}
      included notes. Hours and recorded time are the Host's measurement.
    </p>
  );
  // Withdrawn mid-attempt: the panel goes, but the person still sees why nothing was drafted.
  if (!destination)
    return provenance || problem ? (
      <div className="grid gap-1" data-time-assist-gone="">
        {provenance}
        {problem && <Refusal problem={problem} />}
      </div>
    ) : null;

  const draftOnce = async () => {
    setRunning(true);
    setProblem(null);
    // One approval, one call: whatever happens next, the person approves again.
    setApproved(false);
    try {
      const answer = await sendTime(
        "time.assist",
        { day: p.day, zone: p.zone, replace: p.draft.digest, approved: destination },
        timeDayStateSchema,
      );
      if (answer.ok) p.adopt(answer.value);
      else {
        setProblem(answer.problem);
        p.refused(answer.problem.code);
      }
    } catch {
      setProblem({ status: 0, code: null, message: "The Host did not answer." });
    } finally {
      setRunning(false);
      setChecks((n) => n + 1);
    }
  };
  const cancel = () =>
    void sendTime("time.assist.cancel", { day: p.day }, timeAssistCancelResultSchema).catch(
      () => {},
    );

  return (
    <div className="grid gap-1" data-time-assist={destination.approvalId}>
      {provenance}
      <p>
        Private processor: {providerWords[destination.provider]} · model{" "}
        <span className="font-mono">{destination.model}</span> at{" "}
        <span className="font-mono">{destination.endpointOrigin}</span> · verification valid until{" "}
        <span className="font-mono">{clock(destination.expiresAtMs)}</span>
      </p>
      <p className="text-ink-2">
        Sends, once, each measured entry's application and measured time, the day's totals per
        application (no window titles) and the {p.draft.contextIds.length} notes this revision
        includes. This computer's administrator attests the gateway keeps nothing; Pe cannot check
        that. The answer fills activity, line or category, detail and notes of those entries as a
        new revision you review. Hours, recorded time and entries already sent stay as they are;
        nothing is accepted or sent to The Current.
      </p>
      <label className="flex items-start gap-2">
        <input
          type="checkbox"
          data-time-assist-approve=""
          checked={approved}
          disabled={running}
          onChange={(e) => setApproved(e.currentTarget.checked)}
        />
        <span>
          Send this once to <span className="font-mono">{destination.endpointOrigin}</span>
        </span>
      </label>
      <span className="flex flex-wrap gap-2">
        <Button
          kind="framed"
          label="Draft with the private processor"
          busy={running}
          refusal={p.blocked ?? (approved ? null : "Approve this one send first")}
          onPress={() => void draftOnce()}
        />
        {running && <Button kind="quiet" label="Cancel" onPress={cancel} />}
      </span>
      {problem && <Refusal problem={problem} />}
    </div>
  );
}

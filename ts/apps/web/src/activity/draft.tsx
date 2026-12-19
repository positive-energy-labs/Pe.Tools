/**
 * The time draft beside the activity band. The Host builds the draft from its own read of the
 * recorder, never from this view's copy, and binds every save and the acceptance to the stored
 * revision and zone this view shows. Nothing here reaches Pea, a provider or The Current: accepting
 * releases entries locally, and proposing to The Current is a second, per-entry act. Every send
 * stays listed with its exact fields, recipient and key, whatever the draft says later.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { z } from "zod";
import {
  activityMarkId,
  isTimeHours,
  newTimeEntryKey,
  timeAcceptResultSchema,
  timeActivitySchema,
  timeCategorySchema,
  timeDayStateSchema,
  timeLogEntrySchema,
  timeProposeInspectResultSchema,
  timeProposeResultSchema,
  timeProposeStatusResultSchema,
  timeUnbilledSchema,
  type shellActivity,
  type TimeAcceptance,
  type TimeContextItem,
  type TimeDayState,
  type TimeDelivery,
  type TimeDestination,
  type TimeDraft,
  type TimeDraftEntry,
  type TimeLogEntry,
} from "@pe/host-contracts/agent";
import { Button, Empty, Input, OutcomeLine } from "@pe/ui/write";
import { sendTime, type TimeAnswer, type TimeProblem } from "#/work/time-door";
import { ProviderDraft } from "./assist";

type Row = z.output<typeof shellActivity.data>["rows"][number];
/** Structurally the band's window and reading (T3's `model.ts`): only what the draft uses. */
interface DraftWindow {
  readonly fromMs: number;
  readonly toMs: number;
  readonly zone: string;
  readonly day: string;
  readonly days: number;
}
type DraftReading =
  | { readonly state: "reading" }
  | {
      readonly state: "ready";
      readonly answer: {
        readonly window: Pick<DraftWindow, "fromMs" | "toMs" | "zone">;
        readonly version: string;
        readonly rows: readonly Row[];
      };
    }
  | { readonly state: "refused" };
type Ready = Extract<DraftReading, { state: "ready" }>["answer"];

export interface ActivityDraftProps {
  readonly window: DraftWindow;
  /** The band's exact answer; never read activity a second time. */
  readonly reading: DraftReading;
  /** The mark selected in the band, or null. */
  readonly selected: string | null;
  /** Point at evidence; the band scrolls to it. */
  readonly select: (mark: string | null) => void;
}

const activityWords: Record<z.output<typeof timeActivitySchema>, string> = {
  pm: "Project management",
  "m-design": "Mechanical design",
  "m-loads": "Mechanical loads",
  "e-design": "Electrical design",
  "p-design": "Plumbing design",
  coordination: "Coordination",
  qaqc: "QA/QC",
  ca: "Construction administration",
  general: "General",
};
const categoryWords: Record<z.output<typeof timeCategorySchema>, string> = {
  "leave-admin": "Leave admin",
  training: "Training",
  "internal-meetings": "Internal meetings",
  "team-social": "Team social",
  admin: "Admin",
  "business-dev": "Business development",
};
const unbilledWords: Record<z.output<typeof timeUnbilledSchema>, string> = {
  contract: "Contract",
  "e-and-o": "E&O",
  "pro-bono": "Pro bono",
  other: "Other",
};

/** What the person is editing: hours as typed, so a half-typed number is never rounded away. */
type Edit = Omit<TimeDraftEntry, "hours" | "measured"> & {
  hours: string;
  measured: TimeDraftEntry["measured"];
};
const toEdit = (entry: TimeDraftEntry): Edit => ({ ...entry, hours: String(entry.hours) });
const hoursOf = (text: string) => {
  const value = Number(text);
  return text.trim() !== "" && isTimeHours(value) ? value : null;
};
const hundredthMs = 36_000;
const msOfHours = (hours: number) => Math.round(hours * 100) * hundredthMs;

/** A measured length, exactly: hours, minutes, seconds and any milliseconds. */
function exact(ms: number) {
  const seconds = Math.floor(ms / 1000);
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  const rest = ms % 1000;
  const parts = [
    h > 0 ? `${h} h` : "",
    h > 0 || m > 0 ? `${m} min` : "",
    `${s}${rest ? "." + String(rest).padStart(3, "0") : ""} s`,
  ];
  return parts.filter(Boolean).join(" ");
}
const clock = (ms: number, zone: string) =>
  new Date(ms).toLocaleTimeString("en-GB", {
    timeZone: zone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
const short = (digest: string) => digest.slice(0, 8);
/** Why The Current could not file this entry, by the contract's own rules, or null. */
function fileProblem(day: string, entry: Edit) {
  if (entry.activity === null) return "Every entry needs an activity.";
  const parsed = timeLogEntrySchema.safeParse({
    day,
    hours: hoursOf(entry.hours) ?? Number.NaN,
    activity: entry.activity,
    ...(entry.line === null ? {} : { line: entry.line }),
    ...(entry.category === null ? {} : { category: entry.category }),
    ...(entry.detail === "" ? {} : { detail: entry.detail }),
    ...(entry.unbilledReason === null ? {} : { unbilledReason: entry.unbilledReason }),
  });
  return parsed.success ? null : (parsed.error.issues[0]?.message ?? "Check this entry.");
}
/** What an entry's hours claim beyond its own measurement, or 0. */
const excessOf = (entry: Edit) => {
  const hours = hoursOf(entry.hours);
  return entry.measured && hours !== null ? Math.max(0, msOfHours(hours) - entry.measured.ms) : 0;
};
/** Refusals after which this view no longer shows the stored draft. */
const outdatedCodes = new Set([
  "time.draft-changed",
  "time.acceptance-replaced",
  "time.window-changed",
]);
const uncertain = (row: TimeDelivery) => row.state === "proposing" || row.state === "ambiguous";
/** Entries with a send under way, uncertain or received: never changed or sent again here. */
const heldKeys = (deliveries: readonly TimeDelivery[]) =>
  new Set(deliveries.filter((row) => row.state !== "refused").map((row) => row.entry));

export function ActivityDraft({ window, reading: given, selected, select }: ActivityDraftProps) {
  // A draft is one local day. A longer band window picks no day here: the route owns selection.
  if (window.days !== 1)
    return (
      <p className="text-ink-2" data-time-draft="">
        Show a single day in the band to draft its time.
      </p>
    );
  // Evidence from another window (a day or zone change still in flight) is no evidence here.
  const reading =
    given.state === "ready" &&
    given.answer.window.fromMs === window.fromMs &&
    given.answer.window.toMs === window.toMs &&
    given.answer.window.zone === window.zone
      ? given.answer
      : null;
  return (
    <div className="grid gap-3" data-time-draft={window.day}>
      <DayDraft
        key={`${window.day}-${window.zone}`}
        day={window.day}
        zone={window.zone}
        reading={reading}
        selected={selected}
        select={select}
      />
    </div>
  );
}

/** Measured foreground per application inside [fromMs, toMs), from the band's own rows. */
function foregroundByApp(rows: readonly Row[], fromMs: number, toMs: number) {
  const apps = new Map<string, number>();
  for (const row of rows) {
    if (row.source !== "attention" || row.event.kind !== "foreground") continue;
    const ms = Math.min(row.through, toMs) - Math.max(row.at, fromMs);
    if (ms > 0) apps.set(row.event.app, (apps.get(row.event.app) ?? 0) + ms);
  }
  return apps;
}

/** Applications whose band measurement inside the draft's own window differs from what the draft
 * was built from. Null when the band does not cover that window, so nothing is compared. */
function driftOf(draft: TimeDraft, band: Ready | null) {
  const { evidence } = draft;
  if (!band || band.window.fromMs > evidence.fromMs || band.window.toMs < evidence.toMs)
    return null;
  const now = foregroundByApp(band.rows, evidence.fromMs, evidence.toMs);
  const built = new Map(evidence.apps.map(({ app, ms }) => [app, ms]));
  const names = new Set([...now.keys(), ...built.keys()]);
  return [...names]
    .map((app) => ({ app, drafted: built.get(app) ?? 0, band: now.get(app) ?? 0 }))
    .filter(
      ({ app, drafted, band: b }) => drafted !== b && (built.has(app) || !evidence.otherAppsMs),
    );
}

function DayDraft(props: {
  day: string;
  zone: string;
  /** The band's reading of this exact window, or null while it is not showing one. */
  reading: Ready | null;
  selected: string | null;
  select: (mark: string | null) => void;
}) {
  const { day, zone } = props;
  const [state, setState] = useState<TimeDayState | null>(null);
  const [problem, setProblem] = useState<TimeProblem | null>(null);
  const [edits, setEdits] = useState<Edit[] | null>(null);
  const [included, setIncluded] = useState<string[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  /** The entry whose proposal is under way here: its row takes no edits until the answer. */
  const [sending, setSending] = useState<string | null>(null);
  // Once the Host says the stored draft moved on, nothing here may be saved or accepted until the
  // person loads the current one. Typed edits stay on screen until then.
  const [outdated, setOutdated] = useState(false);
  /** A private-processor fill is under way: the editor takes no edits until it answers or the
   * person cancels, so its answer can never land on top of unsaved work. */
  const [assisting, setAssisting] = useState(false);

  const adopt = (next: TimeDayState) => {
    setOutdated(false);
    setState(next);
    setEdits(next.draft ? next.draft.entries.map(toEdit) : null);
    setIncluded(next.draft ? next.draft.contextIds : null);
  };
  /** A send or a lookup changes only the delivery list. Unsaved edits stay; if the draft or the
   * acceptance moved on meanwhile, the view says so instead of replacing the editor. */
  const merge = (next: TimeDayState) => {
    setState((prev) => (prev ? { ...prev, deliveries: next.deliveries } : next));
    if (
      next.draft?.digest !== state?.draft?.digest ||
      next.acceptance?.acceptanceId !== state?.acceptance?.acceptanceId
    )
      setOutdated(true);
  };
  useEffect(() => {
    const abort = new AbortController();
    void sendTime("time.day", { day, zone }, timeDayStateSchema, abort.signal).then(
      (answer) => (answer.ok ? adopt(answer.value) : setProblem(answer.problem)),
      () =>
        abort.signal.aborted ||
        setProblem({ status: 0, code: null, message: "The Host did not answer." }),
    );
    return () => abort.abort();
  }, [day, zone]);

  const act = async <T,>(
    label: string,
    run: () => Promise<TimeAnswer<T>>,
    then: (value: T) => void,
  ) => {
    setBusy(label);
    setProblem(null);
    try {
      const answer = await run();
      if (answer.ok) then(answer.value);
      else {
        setProblem(answer.problem);
        if (outdatedCodes.has(answer.problem.code ?? "")) setOutdated(true);
      }
    } catch {
      setProblem({ status: 0, code: null, message: "The Host did not answer." });
    } finally {
      setBusy(null);
    }
  };
  const reload = () =>
    act("reload", () => sendTime("time.day", { day, zone }, timeDayStateSchema), adopt);

  const draft = state?.draft ?? null;
  const saved = useMemo(() => draft?.entries.map(toEdit) ?? [], [draft]);
  const dirty =
    !!draft &&
    (JSON.stringify(edits) !== JSON.stringify(saved) ||
      JSON.stringify(included) !== JSON.stringify(draft.contextIds));
  // Read when a fill answers, after renders this closure never saw.
  const dirtyNow = useRef(dirty);
  dirtyNow.current = dirty;
  /** A fill's answer replaces the editor only when nothing unsaved is on screen; otherwise the
   * edits stay and the person loads the new revision when ready. */
  const assisted = (next: TimeDayState) => {
    if (dirtyNow.current) {
      setOutdated(true);
      setProblem({
        status: 409,
        code: "time.draft-changed",
        message:
          "The private processor stored a new revision. Your edits are kept here; load the current draft to review it.",
      });
    } else adopt(next);
  };
  const assistRefused = (code: string | null) => {
    if (outdatedCodes.has(code ?? "")) setOutdated(true);
  };

  const build = (replace?: string) =>
    act(
      "draft",
      () =>
        sendTime("time.draft", { day, zone, ...(replace ? { replace } : {}) }, timeDayStateSchema),
      adopt,
    );
  const save = () => {
    if (!draft || !edits) return;
    const entries = edits.map(({ measured: _measured, hours, ...entry }) => ({
      ...entry,
      hours: hoursOf(hours),
    }));
    if (entries.some((entry) => entry.hours === null))
      return setProblem({
        status: 0,
        code: "time.hours",
        message: "Hours must be whole hundredths of an hour, from 0.01 to 24.",
      });
    void act(
      "save",
      () =>
        sendTime(
          "time.draft.save",
          { day, zone, baseDigest: draft.digest, entries, contextIds: included ?? [] },
          timeDayStateSchema,
        ),
      adopt,
    );
  };
  const accept = () =>
    draft &&
    act(
      "accept",
      () => sendTime("time.accept", { day, zone, digest: draft.digest }, timeAcceptResultSchema),
      ({ state: next }) => adopt(next),
    );

  if (!state)
    return problem ? (
      <Refusal problem={problem} />
    ) : (
      <p className="text-ink-2" aria-busy="true">
        Opening the draft…
      </p>
    );

  // A draft built for another zone covers other instants: shown, never edited or sent here.
  const elsewhere = draft !== null && draft.zone !== zone;
  const wait = assisting ? "Wait for the private processor, or cancel it" : null;
  const band =
    draft && !elsewhere && props.reading && props.reading.window.zone === zone
      ? props.reading
      : null;
  const held = heldKeys(state.deliveries);
  const incomplete = edits?.some((entry) => fileProblem(day, entry) !== null) ?? false;
  // Stored entries this view has changed or removed without saving: never proposed as stored.
  const changedKeys = new Set(
    saved
      .filter((stored) => {
        const now = edits?.find((entry) => entry.key === stored.key);
        return !now || JSON.stringify(now) !== JSON.stringify(stored);
      })
      .map((stored) => stored.key),
  );
  const totalHours = (edits ?? []).reduce((sum, entry) => sum + (hoursOf(entry.hours) ?? 0), 0);
  const acceptance = state.acceptance;
  const current = acceptance && draft && acceptance.draftDigest === draft.digest;
  const update = (key: string, change: Partial<Edit>) =>
    setEdits(
      (list) => list?.map((entry) => (entry.key === key ? { ...entry, ...change } : entry)) ?? null,
    );
  const move = (index: number, by: -1 | 1) =>
    setEdits((list) => {
      if (!list || !list[index + by]) return list;
      const next = [...list];
      [next[index], next[index + by]] = [next[index + by]!, next[index]!];
      return next;
    });

  return (
    <div className="grid gap-3" data-draft-revision={draft?.revision ?? 0}>
      {!draft ? (
        <div className="grid gap-2">
          <Empty
            story="scope"
            exit="Draft from what the recorder measured: foreground time per application. You supply activity, line and detail."
          >
            No draft for {day}.
          </Empty>
          <span>
            <Button
              kind="commit"
              label="Draft from recorded activity"
              busy={busy === "draft"}
              onPress={() => void build()}
            />
          </span>
        </div>
      ) : (
        <>
          <Evidence
            draft={draft}
            edits={edits ?? []}
            zone={zone}
            band={band}
            busy={busy === "draft"}
            refusal={wait ?? (dirty || outdated ? "Save or discard your edits first" : null)}
            rebuild={() => void build(draft.digest)}
          />
          <ProviderDraft
            day={day}
            zone={zone}
            draft={draft}
            blocked={
              elsewhere
                ? `Return to ${draft.zone} or rebuild for ${zone} first`
                : outdated
                  ? "Load the current draft first"
                  : dirty
                    ? "Save or discard your edits first"
                    : busy
                      ? "Wait for the current action"
                      : null
            }
            running={assisting}
            setRunning={setAssisting}
            adopt={assisted}
            refused={assistRefused}
          />
          {elsewhere && (
            <p data-tone="caution" data-time-elsewhere={draft.zone}>
              This draft was built for <strong>{draft.zone}</strong>, whose {day} runs from{" "}
              {clock(draft.evidence.fromMs, zone)} to {clock(draft.evidence.toMs, zone)} here. Go
              back to {draft.zone} to edit, accept or propose it, or rebuild it for {zone}. A
              rebuild keeps every entry already sent.
            </p>
          )}
          <table className="w-full border-collapse" data-time-entries={edits?.length ?? 0}>
            <thead className="text-ink-2">
              <tr>
                <th className="text-left font-normal">Hours</th>
                <th className="text-left font-normal">Work</th>
              </tr>
            </thead>
            <tbody>
              {(edits ?? []).map((entry, index, list) => (
                <EntryRow
                  key={entry.key}
                  entry={entry}
                  day={day}
                  window={draft.evidence}
                  saved={saved.find((s) => s.key === entry.key)}
                  context={state.context}
                  selected={props.selected}
                  band={band}
                  index={index}
                  count={list.length}
                  locked={
                    elsewhere
                      ? "Built for another time zone"
                      : wait
                        ? wait
                        : sending === entry.key
                          ? "Being proposed to The Current now."
                          : held.has(entry.key)
                            ? "Sent to The Current. Change it there."
                            : null
                  }
                  select={props.select}
                  update={(change) => update(entry.key, change)}
                  move={(by) => move(index, by)}
                  remove={() =>
                    setEdits((list) => list?.filter((e) => e.key !== entry.key) ?? null)
                  }
                />
              ))}
            </tbody>
          </table>
          <div className="flex flex-wrap gap-2">
            <Button
              kind="quiet"
              label="Add an entry"
              refusal={elsewhere ? "Built for another time zone" : wait}
              onPress={() =>
                setEdits((list) => [
                  ...(list ?? []),
                  {
                    key: newTimeEntryKey(),
                    hours: "",
                    activity: null,
                    line: null,
                    category: null,
                    detail: "",
                    unbilledReason: null,
                    notes: [],
                    measured: null,
                  },
                ])
              }
            />
            <Button
              kind="framed"
              label="Save edits"
              busy={busy === "save"}
              refusal={
                wait
                  ? wait
                  : outdated
                    ? "Load the current draft first"
                    : elsewhere
                      ? "Built for another time zone"
                      : dirty
                        ? null
                        : "Nothing to save"
              }
              onPress={save}
            />
            <Button
              kind="quiet"
              label="Discard edits"
              refusal={wait ?? (dirty ? null : "Nothing to discard")}
              onPress={() => adopt(state)}
            />
          </div>
          <Context
            items={state.context}
            included={included ?? []}
            locked={elsewhere || assisting}
            toggle={(id, on) => {
              setIncluded((list) =>
                on ? [...(list ?? []), id] : (list ?? []).filter((x) => x !== id),
              );
              // An excluded note can no longer be cited: its citations leave with it.
              if (!on)
                setEdits(
                  (list) =>
                    list?.map((entry) =>
                      entry.notes.includes(id)
                        ? { ...entry, notes: entry.notes.filter((x) => x !== id) }
                        : entry,
                    ) ?? null,
                );
            }}
          />
          <div className="grid gap-1" data-time-accept={current ? "current" : "open"}>
            <p className="text-ink-2">
              Accepting releases exactly these entries from this computer. Nothing is sent:
              proposing to The Current is a separate step, and The Current posts nothing until you
              say yes there.
            </p>
            <span>
              <Button
                kind="commit"
                label={`Accept ${edits?.length ?? 0} entries · ${totalHours.toFixed(2)} h`}
                busy={busy === "accept"}
                refusal={
                  wait
                    ? wait
                    : outdated
                      ? "Load the current draft first"
                      : elsewhere
                        ? "Built for another time zone"
                        : dirty
                          ? "Save your edits first"
                          : !edits?.length
                            ? "Add at least one entry"
                            : incomplete
                              ? "Every entry needs an activity and a line or a category, as The Current files it"
                              : current
                                ? "This revision is already accepted"
                                : null
                }
                onPress={() => void accept()}
              />
            </span>
          </div>
        </>
      )}
      {problem && <Refusal problem={problem} />}
      {outdated && (
        <div className="grid gap-1" data-time-outdated="">
          <p data-tone="caution">
            This view no longer matches the stored draft. Load the current draft; edits made here
            are discarded.
          </p>
          <span>
            <Button
              kind="framed"
              label="Load the current draft"
              busy={busy === "reload"}
              onPress={() => void reload()}
            />
          </span>
        </div>
      )}
      {acceptance && !outdated && (
        <Accepted
          key={acceptance.acceptanceId}
          acceptance={acceptance}
          current={!!current && !elsewhere}
          held={held}
          changed={changedKeys}
          sending={setSending}
          zone={zone}
          merge={merge}
        />
      )}
      {/* Its own key: a sibling with the acceptance section's key would make React reuse one
          for the other. A new acceptance clears this view's lookup results. */}
      <Sent
        key={`sent-${acceptance?.acceptanceId ?? "none"}`}
        deliveries={state.deliveries}
        zone={zone}
        merge={merge}
      />
    </div>
  );
}

export function Refusal({ problem }: { problem: TimeProblem }) {
  return (
    <div data-time-refusal={problem.code ?? problem.status}>
      <OutcomeLine kind="refused" text={problem.message} />
    </div>
  );
}

type AppEvidence = TimeDraft["evidence"]["apps"][number];
function reasonOf({ ms, held, drafted, review }: AppEvidence) {
  if (review)
    return "left for your review: how much of it entries already sent cover could not be determined";
  if (drafted === 0)
    return ms - held < hundredthMs
      ? "under 0.01 h, too short for an entry"
      : "beyond the 64th entry";
  return drafted >= msOfHours(24) ? "past 24 h, the most one entry holds" : "rounded down";
}

function Evidence(p: {
  draft: TimeDraft;
  /** The entries as this view shows them, saved or not. */
  edits: readonly Edit[];
  zone: string;
  band: Ready | null;
  busy: boolean;
  /** Why rebuilding is not possible now, or null. */
  refusal: string | null;
  rebuild: () => void;
}) {
  const { evidence } = p.draft;
  const measuredMs = evidence.apps.reduce((sum, app) => sum + app.ms, 0) + evidence.otherAppsMs;
  const heldMs = evidence.apps.reduce((sum, app) => sum + app.held, 0);
  const draftedMs = evidence.apps.reduce((sum, app) => sum + app.drafted, 0);
  const unallocatedMs = measuredMs - heldMs - draftedMs;
  const left = evidence.apps.filter((app) => app.ms > app.held + app.drafted);
  // What the entries claim now, as typed: the Host's floor is only where each new entry began.
  const over = p.edits.filter((entry) => excessOf(entry) > 0);
  const overMs = over.reduce((sum, entry) => sum + excessOf(entry), 0);
  const unmeasuredMs = p.edits
    .filter((entry) => !entry.measured)
    .reduce((sum, entry) => sum + msOfHours(hoursOf(entry.hours) ?? 0), 0);
  const drift = driftOf(p.draft, p.band);
  return (
    <div className="grid gap-1" data-time-evidence={evidence.version}>
      <p>
        Revision <span className="font-mono">{p.draft.revision}</span> · built for{" "}
        <span className="font-mono">{p.draft.zone}</span> from the read observed to{" "}
        <span className="font-mono">{clock(evidence.asOfMs, p.zone)}</span>
        {evidence.truncated && " (the day is not over)"}
        {evidence.trayCutoffMs < evidence.toMs && (
          <>
            {" "}
            · Tray time settled through{" "}
            <span className="font-mono">{clock(evidence.trayCutoffMs, p.zone)}</span>; later time is
            unknown
          </>
        )}{" "}
        · version <span className="font-mono">{short(evidence.version)}</span>
      </p>
      <p className="text-ink-2" data-time-allocation={unallocatedMs} data-time-held={heldMs}>
        Measured foreground in this window <span className="font-mono">{exact(measuredMs)}</span>.
        {heldMs > 0 && (
          <>
            {" "}
            Entries already sent cover <span className="font-mono">{exact(heldMs)}</span> of it.
          </>
        )}{" "}
        The Host drafted <span className="font-mono">{exact(draftedMs)}</span>
        {heldMs > 0 ? " of the rest" : ""}: each new entry starts rounded down to whole hundredths
        of an hour (36 s).
        {unallocatedMs > 0 && (
          <>
            {" "}
            Unallocated <span className="font-mono">{exact(unallocatedMs)}</span>:
          </>
        )}
      </p>
      {left.length > 0 && (
        <ul className="text-ink-2" data-time-unallocated={left.length}>
          {left.slice(0, 12).map((app) => (
            <li key={app.app} data-time-review={app.review ? "" : undefined}>
              {app.app} <span className="font-mono">{exact(app.ms - app.held - app.drafted)}</span>{" "}
              of <span className="font-mono">{exact(app.ms)}</span>, {reasonOf(app)}
            </li>
          ))}
          {left.length > 12 && <li>and {left.length - 12} more applications</li>}
          {evidence.otherAppsMs > 0 && (
            <li>
              Applications beyond the 512 listed{" "}
              <span className="font-mono">{exact(evidence.otherAppsMs)}</span>
            </li>
          )}
        </ul>
      )}
      <p className={overMs > 0 ? undefined : "text-ink-2"} data-time-excess={overMs}>
        {overMs > 0 ? (
          <>
            Your hours claim <span className="font-mono">{exact(overMs)}</span> more than was
            measured, on {over.length} {over.length === 1 ? "entry" : "entries"}.
          </>
        ) : (
          "No entry claims more than its own measurement."
        )}
        {unmeasuredMs > 0 && (
          <>
            {" "}
            Entries without a measurement claim{" "}
            <span className="font-mono">{exact(unmeasuredMs)}</span>.
          </>
        )}
      </p>
      <p className="text-ink-2">
        Not in any entry: unknown <span className="font-mono">{exact(evidence.unknownMs)}</span> ·
        conflicting <span className="font-mono">{exact(evidence.conflictMs)}</span> · idle or locked{" "}
        <span className="font-mono">{exact(evidence.excludedMs)}</span>
        {evidence.activity === "evicted" && " · older activity was evicted"}
        {evidence.hostFacts === "gap" && " · Host facts have a gap"}
      </p>
      {drift && drift.length > 0 && (
        <div data-tone="caution" data-time-stale={drift.length}>
          The band now measures different foreground time in this draft's window:
          <ul>
            {drift.slice(0, 6).map(({ app, drafted, band }) => (
              <li key={app}>
                {app}: band <span className="font-mono">{exact(band)}</span>, this draft{" "}
                <span className="font-mono">{exact(drafted)}</span>
              </li>
            ))}
          </ul>
          Rebuild to draft from the current measurement.
        </div>
      )}
      <span>
        <Button
          kind="quiet"
          label="Rebuild from activity"
          hint="Read the recorder again and replace this draft. Unsent edits are discarded; entries already sent and the context selection are kept."
          busy={p.busy}
          refusal={p.refusal}
          onPress={p.rebuild}
        />
      </span>
    </div>
  );
}

function EntryRow(p: {
  entry: Edit;
  day: string;
  /** The draft's own window. */
  window: { readonly fromMs: number; readonly toMs: number };
  saved: Edit | undefined;
  context: readonly TimeContextItem[];
  selected: string | null;
  /** The band's reading of this draft's window, or null. */
  band: Ready | null;
  index: number;
  count: number;
  /** Why this entry cannot change here, or null. */
  locked: string | null;
  select: (mark: string | null) => void;
  update: (change: Partial<Edit>) => void;
  move: (by: -1 | 1) => void;
  remove: () => void;
}) {
  const { entry, saved, locked } = p;
  // Bold is unsaved local state: any field that differs from the stored revision.
  const staged = (field: keyof Edit) =>
    !saved || JSON.stringify(saved[field]) !== JSON.stringify(entry[field])
      ? { "data-staged": "human" }
      : {};
  const cited = p.context.filter((item) => entry.notes.includes(item.id));
  // This entry's own intervals, as the Host allocated them, that the band shows now for its
  // application: never another entry's, never a stale timestamp.
  const measured = entry.measured;
  const marks = useMemo(() => {
    if (!p.band || !measured) return [];
    const shown = new Set(
      p.band.rows
        .filter(
          (row) =>
            row.source === "attention" &&
            row.event.kind === "foreground" &&
            row.event.app === measured.app,
        )
        .map(activityMarkId),
    );
    return measured.marks.filter((id) => shown.has(id));
  }, [p.band, measured]);
  const elsewhere =
    measured !== null &&
    !measured.spans.some(([from, to]) => to > p.window.fromMs && from < p.window.toMs);
  const excess = excessOf(entry);
  const problem =
    entry.activity !== null || entry.line !== null || entry.category !== null
      ? fileProblem(p.day, entry)
      : null;
  const hours = hoursOf(entry.hours);
  const n = p.index + 1;
  const off = locked !== null;
  return (
    <tr
      data-time-entry={entry.key}
      data-time-locked={off ? "" : undefined}
      className="border-t border-line-2 align-top"
    >
      <td className="w-24 py-1 pr-2">
        <Input
          aria-label={`Hours, entry ${n}`}
          inputMode="decimal"
          className="font-mono"
          value={entry.hours}
          readOnly={off}
          aria-invalid={hours === null || undefined}
          {...staged("hours")}
          onChange={(e) => p.update({ hours: e.currentTarget.value })}
        />
      </td>
      <td className="grid gap-1 py-1">
        <div className="flex flex-wrap gap-1">
          <select
            data-control
            aria-label={`Activity, entry ${n}`}
            value={entry.activity ?? ""}
            disabled={off}
            {...staged("activity")}
            onChange={(e) =>
              p.update({
                activity: timeActivitySchema.safeParse(e.currentTarget.value).data ?? null,
              })
            }
          >
            <option value="">Activity…</option>
            {timeActivitySchema.options.map((value) => (
              <option key={value} value={value}>
                {activityWords[value]}
              </option>
            ))}
          </select>
          <span className="w-36">
            <Input
              aria-label={`Line, entry ${n}`}
              placeholder="Line id"
              value={entry.line ?? ""}
              readOnly={off}
              {...staged("line")}
              onChange={(e) =>
                p.update({ line: e.currentTarget.value.trim() ? e.currentTarget.value : null })
              }
            />
          </span>
          <select
            data-control
            aria-label={`Category, entry ${n}`}
            value={entry.category ?? ""}
            disabled={off}
            {...staged("category")}
            onChange={(e) =>
              p.update({
                category: timeCategorySchema.safeParse(e.currentTarget.value).data ?? null,
              })
            }
          >
            <option value="">No category</option>
            {timeCategorySchema.options.map((value) => (
              <option key={value} value={value}>
                {categoryWords[value]}
              </option>
            ))}
          </select>
          <select
            data-control
            aria-label={`Unbilled reason, entry ${n}`}
            value={entry.unbilledReason ?? ""}
            disabled={off || (entry.category !== null && entry.unbilledReason === null)}
            {...staged("unbilledReason")}
            onChange={(e) =>
              p.update({
                unbilledReason: timeUnbilledSchema.safeParse(e.currentTarget.value).data ?? null,
              })
            }
          >
            {/* Said in the control itself, not in a hover hint: a category is never billed. */}
            <option value="">
              {entry.category !== null ? "Category: never billed" : "No unbilled reason"}
            </option>
            {timeUnbilledSchema.options.map((value) => (
              <option key={value} value={value}>
                Unbilled: {unbilledWords[value]}
              </option>
            ))}
          </select>
          <Button
            kind="quiet"
            label={`Move entry ${n} up`}
            refusal={p.index === 0 ? "Already first" : null}
            onPress={() => p.move(-1)}
          >
            ↑
          </Button>
          <Button
            kind="quiet"
            label={`Move entry ${n} down`}
            refusal={p.index === p.count - 1 ? "Already last" : null}
            onPress={() => p.move(1)}
          >
            ↓
          </Button>
          <Button kind="quiet" label={`Remove entry ${n}`} refusal={locked} onPress={p.remove}>
            Remove
          </Button>
        </div>
        <Input
          aria-label={`Detail, entry ${n}`}
          placeholder="What a client could read"
          maxLength={500}
          value={entry.detail}
          readOnly={off}
          {...staged("detail")}
          onChange={(e) => p.update({ detail: e.currentTarget.value })}
        />
        {locked && (
          <p className="text-ink-2" data-time-lock-reason="">
            {locked}
          </p>
        )}
        {problem && (
          <p data-tone="caution" data-time-entry-problem="">
            {problem}
          </p>
        )}
        <p className="text-ink-2">
          {measured ? (
            <>
              Measured {measured.app} in the foreground for{" "}
              <span className="font-mono" data-time-measured={measured.ms}>
                {exact(measured.ms)}
              </span>
              {elsewhere && (
                <span data-time-measured-elsewhere=""> in another window, not this one</span>
              )}
              {hours !== null && (
                <>
                  ; {hours.toFixed(2)} h is{" "}
                  <span className="font-mono">{exact(msOfHours(hours))}</span>
                </>
              )}
              {excess > 0 && (
                <strong data-time-entry-excess={excess}>
                  , {exact(excess)} more than measured
                </strong>
              )}
              {measured.marks.length > 0 && !elsewhere && (
                <>
                  {" "}
                  ·{" "}
                  <EvidenceLink
                    marks={marks}
                    total={measured.intervals}
                    selected={p.selected}
                    select={p.select}
                  />
                </>
              )}
            </>
          ) : (
            "No measured time: added by you or restored from its send."
          )}
          {cited.length > 0 && ` · cites: ${cited.map((item) => item.label).join(", ")}`}
        </p>
      </td>
    </tr>
  );
}

function EvidenceLink(p: {
  marks: readonly string[];
  /** Every interval this entry claims; links stop at the first 200. */
  total: number;
  selected: string | null;
  select: (mark: string | null) => void;
}) {
  const at = p.selected ? p.marks.indexOf(p.selected) : -1;
  const next = p.marks[(at + 1) % Math.max(1, p.marks.length)];
  return (
    <Button
      kind="quiet"
      label={`Show in band (${at + 1 > 0 ? `${at + 1} of ` : ""}${p.marks.length}${p.total > p.marks.length ? `, first of ${p.total}` : ""})`}
      hint="Select this entry's attention intervals in the band, one at a time"
      refusal={next ? null : "The band is not showing this entry's intervals"}
      onPress={() => next && p.select(next)}
    />
  );
}

function Context(p: {
  items: readonly TimeContextItem[];
  included: readonly string[];
  locked: boolean;
  toggle: (id: string, on: boolean) => void;
}) {
  if (!p.items.length)
    return (
      <p className="text-ink-2" data-time-context={0}>
        No context staged for this day. Ask Pea in chat to stage mail, calendar or meeting notes;
        they land here for you to review.
      </p>
    );
  return (
    <fieldset className="grid gap-1" data-time-context={p.items.length}>
      <legend>
        Staged notes · for your reference. Tick what entries may cite; nothing reads them to draft
        entries.
      </legend>
      {p.items.map((item) => {
        const on = p.included.includes(item.id);
        return (
          <label key={item.id} className="flex items-start gap-2" data-time-context-item={item.id}>
            <input
              type="checkbox"
              checked={on}
              disabled={p.locked}
              onChange={(e) => p.toggle(item.id, e.currentTarget.checked)}
            />
            <span className="grid min-w-0">
              <span>
                <span className="text-ink-2">{item.source}</span> {item.label}
              </span>
              {item.excerpt && (
                <span className="wrap-anywhere text-ink-2 whitespace-pre-wrap">{item.excerpt}</span>
              )}
            </span>
          </label>
        );
      })}
    </fieldset>
  );
}

/** Every argument The Current receives, by its own name, exactly as sent. */
function Fields({ args }: { args: TimeLogEntry }) {
  const field = (name: string, value: ReactNode) => (
    <span>
      <span className="text-ink-2">{name}</span> <span className="font-mono">{value}</span>
    </span>
  );
  return (
    <span className="flex flex-wrap gap-x-3" data-time-fields="">
      {field("day", args.day)}
      {field("hours", args.hours.toFixed(2))}
      {field("activity", `${args.activity} (${activityWords[args.activity]})`)}
      {args.line !== undefined && field("line", args.line)}
      {args.category !== undefined &&
        field("category", `${args.category} (${categoryWords[args.category]})`)}
      {field("detail", args.detail === undefined ? "none" : JSON.stringify(args.detail))}
      {field(
        "unbilled reason",
        args.unbilledReason === undefined
          ? "none"
          : `${args.unbilledReason} (${unbilledWords[args.unbilledReason]})`,
      )}
    </span>
  );
}

function useRun() {
  const [problem, setProblem] = useState<TimeProblem | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const run = async <T,>(label: string, go: () => Promise<TimeAnswer<T>>, then: (v: T) => void) => {
    setBusy(label);
    setProblem(null);
    try {
      const answer = await go();
      if (answer.ok) then(answer.value);
      else setProblem(answer.problem);
    } catch {
      setProblem({ status: 0, code: null, message: "The Host did not answer." });
    } finally {
      setBusy(null);
    }
  };
  return { problem, busy, run };
}

function Accepted(p: {
  acceptance: TimeAcceptance;
  current: boolean;
  held: ReadonlySet<string>;
  /** Stored entries with unsaved changes or removals in the editor. */
  changed: ReadonlySet<string>;
  /** Locks one entry's row while its proposal is under way. */
  sending: (key: string | null) => void;
  zone: string;
  merge: (state: TimeDayState) => void;
}) {
  const { acceptance } = p;
  const [destination, setDestination] = useState<TimeDestination | null>(null);
  const { problem, busy, run } = useRun();
  const { added, removed, changed } = acceptance.corrections;
  const open = acceptance.entries.filter(({ key }) => !p.held.has(key)).length;
  return (
    <section
      className="grid gap-2 border-t border-line-2 pt-2"
      data-time-acceptance={acceptance.acceptanceId}
    >
      <p>
        Accepted at <span className="font-mono">{clock(acceptance.acceptedAt, p.zone)}</span> ·
        revision <span className="font-mono">{acceptance.revision}</span> · corrections{" "}
        <span className="font-mono">
          +{added} −{removed} ~{changed}
        </span>{" "}
        · digest <span className="font-mono">{short(acceptance.payloadDigest)}</span>
      </p>
      {!p.current && (
        <p data-tone="caution">
          The draft changed after this acceptance. Accept again to replace it.
        </p>
      )}
      <ol className="grid gap-1">
        {acceptance.entries.map(({ key, args }, index) => {
          const sent = p.held.has(key);
          return (
            <li key={key} className="grid gap-1" data-time-accepted={key}>
              <Fields args={args} />
              {sent ? (
                <span className="text-ink-2" data-time-sent="">
                  Already sent to The Current; see Sent below. Never sent again from here.
                </span>
              ) : (
                destination &&
                p.current && (
                  <span>
                    <Button
                      kind="framed"
                      label={`Propose entry ${index + 1} to ${destination.label}`}
                      busy={busy === `propose-${key}`}
                      refusal={
                        p.changed.has(key)
                          ? "This entry has unsaved changes. Save and accept again, or discard them, before proposing."
                          : null
                      }
                      onPress={() => {
                        p.sending(key);
                        void run(
                          `propose-${key}`,
                          () =>
                            sendTime(
                              "time.propose",
                              {
                                acceptanceId: acceptance.acceptanceId,
                                day: acceptance.day,
                                zone: p.zone,
                                payloadDigest: acceptance.payloadDigest,
                                entry: key,
                                ...destination,
                              },
                              timeProposeResultSchema,
                            ),
                          ({ state }) => p.merge(state),
                        ).finally(() => p.sending(null));
                      }}
                    />
                  </span>
                )
              )}
            </li>
          );
        })}
      </ol>
      {p.current && !destination && open > 0 && (
        <span>
          <Button
            kind="quiet"
            label="Check where proposals would go"
            hint="Reads The Current's person and week for these entries. Sends nothing."
            busy={busy === "inspect"}
            onPress={() =>
              void run(
                "inspect",
                () =>
                  sendTime(
                    "time.propose.inspect",
                    { acceptanceId: acceptance.acceptanceId, zone: p.zone },
                    timeProposeInspectResultSchema,
                  ),
                ({ destination: found }) => setDestination(found),
              )
            }
          />
        </span>
      )}
      {destination && (
        <p data-time-destination={destination.person}>
          Proposals go to <strong>{destination.label}</strong> (
          <span className="font-mono">{destination.person}</span>), week{" "}
          <span className="font-mono">{destination.week}</span>. Confirm this is your own timesheet
          before proposing.
        </p>
      )}
      {problem && <Refusal problem={problem} />}
    </section>
  );
}

/** Every send for this day, whatever the draft or acceptance now says: exact fields, recipient,
 * key and receipt. A lookup uses the send's own key and never sends it again. */
function Sent(p: {
  deliveries: readonly TimeDelivery[];
  zone: string;
  merge: (state: TimeDayState) => void;
}) {
  const { problem, busy, run } = useRun();
  /** Sends whose lookup found nothing or could not check, in this view only. */
  const [unknown, setUnknown] = useState<readonly string[]>([]);
  if (!p.deliveries.length) return null;
  return (
    <section
      className="grid gap-2 border-t border-line-2 pt-2"
      data-time-deliveries={p.deliveries.length}
    >
      <h3>Sent to The Current</h3>
      <ol className="grid gap-2">
        {p.deliveries.map((row) => (
          <li key={row.key} className="grid gap-1" data-time-delivery={row.key}>
            <Fields args={row.args} />
            <span className="text-ink-2">
              To <strong>{row.label}</strong> (<span className="font-mono">{row.person}</span>),
              week <span className="font-mono">{row.week}</span> · attempt{" "}
              <span className="font-mono">{row.attempt}</span> · key{" "}
              <span className="font-mono">{row.key}</span> · sent{" "}
              <span className="font-mono">{clock(row.reservedAt, p.zone)}</span>
            </span>
            <Delivery row={row} unknown={unknown.includes(row.key)} />
            {uncertain(row) && (
              <span>
                <Button
                  kind="quiet"
                  label={`Check status of ${row.args.hours.toFixed(2)} h sent at ${clock(row.reservedAt, p.zone)}`}
                  hint="Looks the proposal up in The Current by its own key. Never sends it again."
                  busy={busy === row.key}
                  onPress={() =>
                    void run(
                      row.key,
                      () =>
                        sendTime(
                          "time.propose.status",
                          { key: row.key, zone: p.zone },
                          timeProposeStatusResultSchema,
                        ),
                      ({ receipt, state }) => {
                        setUnknown((list) =>
                          receipt.state === "ambiguous"
                            ? [...list.filter((k) => k !== row.key), row.key]
                            : list.filter((k) => k !== row.key),
                        );
                        p.merge(state);
                      },
                    )
                  }
                />
              </span>
            )}
          </li>
        ))}
      </ol>
      {problem && <Refusal problem={problem} />}
    </section>
  );
}

/** Receipt or unknown, never a verdict: whether the hours are posted is decided in The Current. */
function Delivery({ row, unknown }: { row: TimeDelivery; unknown: boolean }): ReactNode {
  const words: Record<TimeDelivery["state"], string> = {
    proposing:
      "Sending now, or the Host stopped while sending. Unknown whether The Current received it.",
    proposed:
      "Received by The Current. Its decision is there; nothing here says whether the hours are posted.",
    ambiguous: "Unknown whether The Current received it.",
    refused: "The Current refused this proposal. It holds nothing for this send.",
  };
  return (
    <span
      data-time-outbox={row.state}
      data-time-receipt={row.state === "proposed" ? "received" : unknown ? "unknown" : "unchecked"}
      data-tone={uncertain(row) ? "caution" : undefined}
    >
      {words[row.state]}
      {row.proposalId && <span className="font-mono"> {row.proposalId}</span>}
      {uncertain(row) &&
        (unknown
          ? " Not found by its key, or The Current could not be checked. That does not prove it never arrived. It will not be sent again from here: look for it in The Current, or enter it there yourself."
          : " It will not be sent again. Check status looks it up by its key.")}
    </span>
  );
}

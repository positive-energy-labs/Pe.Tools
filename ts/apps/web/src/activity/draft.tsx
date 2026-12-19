/**
 * The time draft beside the activity band. The Host builds the draft from its own read of the
 * recorder, never from this view's copy, and binds every save and the acceptance to the stored
 * revision this view shows. Nothing here reaches Pea, a provider or The Current: accepting releases
 * entries locally, and proposing to The Current is a second, per-entry act.
 */
import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { z } from "zod";
import {
  timeAcceptResultSchema,
  timeActivitySchema,
  timeCategorySchema,
  timeDayStateSchema,
  timeProposeInspectResultSchema,
  timeProposeResultSchema,
  timeProposeStatusResultSchema,
  timeUnbilledSchema,
  type shellActivity,
  type TimeAcceptance,
  type TimeContextItem,
  type TimeDayState,
  type TimeDestination,
  type TimeDraftEntry,
  type TimeOutboxRow,
} from "@pe/host-contracts/agent";
import { Button, Empty, Input, OutcomeLine, Switcher } from "@pe/ui/write";
import { peClient } from "#/host/pe-client";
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

export interface ActivityDraftProps {
  readonly window: DraftWindow;
  /** The band's exact answer; never read activity a second time. */
  readonly reading: DraftReading;
  /** The mark selected in the band, or null. */
  readonly selected: string | null;
  /** Point at evidence; the band scrolls to it. */
  readonly select: (mark: string | null) => void;
}

export type Problem = { status: number; code: string | null; message: string };
export type Answer<T> = { ok: true; value: T } | { ok: false; problem: Problem };
type TimeRoute =
  | "time.day"
  | "time.draft"
  | "time.draft.save"
  | "time.accept"
  | "time.propose.inspect"
  | "time.propose"
  | "time.propose.status"
  | "time.assist.check"
  | "time.assist"
  | "time.assist.cancel";

/** One door for every time route. A refusal keeps its code and fixed words; nothing else. */
export async function send<T>(
  id: TimeRoute,
  body: unknown,
  schema: z.ZodType<T>,
  signal?: AbortSignal,
): Promise<Answer<T>> {
  const response = await peClient.response(id, { body } as never, signal ? { signal } : undefined);
  const raw: unknown = await response.json().catch(() => null);
  if (response.ok) return { ok: true, value: schema.parse(raw) };
  const error = (raw as { error?: unknown } | null)?.error;
  return {
    ok: false,
    problem: {
      status: response.status,
      code: response.headers.get("x-pe-refusal"),
      message: typeof error === "string" ? error : `The Host refused (${response.status}).`,
    },
  };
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
  return text.trim() !== "" &&
    Number.isFinite(value) &&
    value > 0 &&
    value <= 24 &&
    Math.abs(value * 100 - Math.round(value * 100)) < 1e-6
    ? value
    : null;
};
const newKey = () =>
  "e" +
  Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => (b % 36).toString(36)).join("");

/** A measured length, never rounded up. */
function lengthOf(ms: number) {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return `${Math.floor(ms / 1000)} s`;
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}
const clock = (ms: number, zone: string) =>
  new Date(ms).toLocaleTimeString("en-GB", {
    timeZone: zone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
const short = (digest: string) => digest.slice(0, 8);
/** What The Current files: an activity, and a line (one token) or a category, never both. */
const filed = (entry: Edit) =>
  entry.activity !== null &&
  (entry.line === null) !== (entry.category === null) &&
  (entry.line === null || /^\S{1,128}$/.test(entry.line));
/** Refusals after which this view no longer shows the stored draft. */
const outdatedCodes = new Set(["time.draft-changed", "time.acceptance-replaced"]);

function daysOf(window: DraftWindow) {
  const start = Date.parse(window.day + "T00:00:00Z");
  return Array.from({ length: window.days }, (_, i) =>
    new Date(start + i * 86_400_000).toISOString().slice(0, 10),
  );
}

export function ActivityDraft({ window, reading: given, selected, select }: ActivityDraftProps) {
  // Evidence from another window (a day or zone change still in flight) is no evidence here.
  const reading: DraftReading =
    given.state === "ready" &&
    (given.answer.window.fromMs !== window.fromMs ||
      given.answer.window.toMs !== window.toMs ||
      given.answer.window.zone !== window.zone)
      ? { state: "reading" }
      : given;
  const days = daysOf(window);
  const [picked, setPicked] = useState(window.day);
  const day = days.includes(picked) ? picked : window.day;
  return (
    <div className="grid gap-3" data-time-draft={day}>
      {days.length > 1 && (
        <Switcher
          label="Day to draft"
          value={day}
          options={days.map((d) => ({ value: d, label: d.slice(5) }))}
          onChange={setPicked}
        />
      )}
      <DayDraft
        key={`${day}-${window.zone}`}
        day={day}
        zone={window.zone}
        reading={reading}
        selected={selected}
        select={select}
      />
    </div>
  );
}

function DayDraft(props: {
  day: string;
  zone: string;
  reading: DraftReading;
  selected: string | null;
  select: (mark: string | null) => void;
}) {
  const { day, zone } = props;
  const [state, setState] = useState<TimeDayState | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [edits, setEdits] = useState<Edit[] | null>(null);
  const [included, setIncluded] = useState<string[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  // Once the Host says the stored draft moved on, nothing here may be saved or accepted until the
  // person loads the current one.
  const [outdated, setOutdated] = useState(false);

  const adopt = (next: TimeDayState) => {
    setOutdated(false);
    setState(next);
    setEdits(next.draft ? next.draft.entries.map(toEdit) : null);
    setIncluded(next.draft ? next.draft.contextIds : null);
  };
  useEffect(() => {
    const abort = new AbortController();
    void send("time.day", { day, zone }, timeDayStateSchema, abort.signal).then(
      (answer) => (answer.ok ? adopt(answer.value) : setProblem(answer.problem)),
      () =>
        abort.signal.aborted ||
        setProblem({ status: 0, code: null, message: "The Host did not answer." }),
    );
    return () => abort.abort();
  }, [day, zone]);

  const act = async <T,>(
    label: string,
    run: () => Promise<Answer<T>>,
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
    act("reload", () => send("time.day", { day, zone }, timeDayStateSchema), adopt);

  const draft = state?.draft ?? null;
  const saved = useMemo(() => draft?.entries.map(toEdit) ?? [], [draft]);
  const dirty =
    !!draft &&
    (JSON.stringify(edits) !== JSON.stringify(saved) ||
      JSON.stringify(included) !== JSON.stringify(draft.contextIds));

  const build = (replace?: string) =>
    act(
      "draft",
      () => send("time.draft", { day, zone, ...(replace ? { replace } : {}) }, timeDayStateSchema),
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
        message: "Hours must be between 0.01 and 24, in hundredths.",
      });
    void act(
      "save",
      () =>
        send(
          "time.draft.save",
          { day, baseDigest: draft.digest, entries, contextIds: included ?? [] },
          timeDayStateSchema,
        ),
      adopt,
    );
  };
  const accept = () =>
    draft &&
    act(
      "accept",
      () => send("time.accept", { day, digest: draft.digest }, timeAcceptResultSchema),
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

  const evidenceVersion = props.reading.state === "ready" ? props.reading.answer.version : null;
  const incomplete = edits?.some((entry) => !filed(entry)) ?? false;
  const totalHours = (edits ?? []).reduce((sum, entry) => sum + (hoursOf(entry.hours) ?? 0), 0);
  const acceptance = state.acceptance;
  const current = acceptance && draft && acceptance.draftDigest === draft.digest;
  const update = (key: string, change: Partial<Edit>) =>
    setEdits(
      (list) => list?.map((entry) => (entry.key === key ? { ...entry, ...change } : entry)) ?? null,
    );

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
            zone={zone}
            bandVersion={evidenceVersion}
            busy={busy === "draft"}
            dirty={dirty || outdated}
            rebuild={() => void build(draft.digest)}
          />
          <ProviderDraft
            day={day}
            zone={zone}
            draft={draft}
            blocked={
              outdated
                ? "Load the current draft first"
                : dirty
                  ? "Save or discard your edits first"
                  : busy
                    ? "Wait for the current action"
                    : null
            }
            adopt={adopt}
          />
          <table className="w-full border-collapse" data-time-entries={edits?.length ?? 0}>
            <thead className="text-ink-2">
              <tr>
                <th className="text-left font-normal">Hours</th>
                <th className="text-left font-normal">Work</th>
              </tr>
            </thead>
            <tbody>
              {(edits ?? []).map((entry, index) => (
                <EntryRow
                  key={entry.key}
                  entry={entry}
                  saved={saved.find((s) => s.key === entry.key)}
                  context={state.context}
                  selected={props.selected}
                  select={props.reading.state === "ready" ? props.select : null}
                  index={index}
                  update={(change) => update(entry.key, change)}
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
              onPress={() =>
                setEdits((list) => [
                  ...(list ?? []),
                  {
                    key: newKey(),
                    hours: "",
                    activity: null,
                    line: null,
                    category: null,
                    detail: "",
                    unbilledReason: null,
                    basis: [],
                    measured: null,
                  },
                ])
              }
            />
            <Button
              kind="framed"
              label="Save edits"
              busy={busy === "save"}
              refusal={outdated ? "Load the current draft first" : dirty ? null : "Nothing to save"}
              onPress={save}
            />
            <Button
              kind="quiet"
              label="Discard edits"
              refusal={dirty ? null : "Nothing to discard"}
              onPress={() => adopt(state)}
            />
          </div>
          <Context
            items={state.context}
            included={included ?? []}
            toggle={(id, on) =>
              setIncluded((list) =>
                on ? [...(list ?? []), id] : (list ?? []).filter((x) => x !== id),
              )
            }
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
                  outdated
                    ? "Load the current draft first"
                    : dirty
                      ? "Save your edits first"
                      : !edits?.length
                        ? "Add at least one entry"
                        : incomplete
                          ? "Every entry needs an activity and a line or a category"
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
          acceptance={acceptance}
          current={!!current}
          outbox={state.outbox}
          zone={zone}
          adopt={adopt}
        />
      )}
    </div>
  );
}

export function Refusal({ problem }: { problem: Problem }) {
  return (
    <div data-time-refusal={problem.code ?? problem.status}>
      <OutcomeLine kind="refused" text={problem.message} />
    </div>
  );
}

function Evidence(p: {
  draft: NonNullable<TimeDayState["draft"]>;
  zone: string;
  bandVersion: string | null;
  busy: boolean;
  dirty: boolean;
  rebuild: () => void;
}) {
  const { evidence } = p.draft;
  const differs = p.bandVersion !== null && p.bandVersion !== evidence.version;
  return (
    <div className="grid gap-1" data-time-evidence={evidence.version}>
      <p>
        Revision <span className="font-mono">{p.draft.revision}</span> · built from the read
        observed to <span className="font-mono">{clock(evidence.asOfMs, p.zone)}</span>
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
      <p className="text-ink-2">
        Not in any entry: unknown <span className="font-mono">{lengthOf(evidence.unknownMs)}</span>{" "}
        · conflicting <span className="font-mono">{lengthOf(evidence.conflictMs)}</span> · idle or
        locked <span className="font-mono">{lengthOf(evidence.excludedMs)}</span>
        {evidence.activity === "evicted" && " · older activity was evicted"}
        {evidence.hostFacts === "gap" && " · Host facts have a gap"}
      </p>
      {differs && (
        <p data-tone="caution" data-time-stale="">
          The band shows a different reading than this draft was built from.
        </p>
      )}
      <span>
        <Button
          kind="quiet"
          label="Rebuild from activity"
          hint="Read the recorder again and replace this draft. Edits are discarded."
          busy={p.busy}
          refusal={p.dirty ? "Save or discard your edits first" : null}
          onPress={p.rebuild}
        />
      </span>
    </div>
  );
}

function EntryRow(p: {
  entry: Edit;
  saved: Edit | undefined;
  context: readonly TimeContextItem[];
  selected: string | null;
  /** Null while the band is not showing this day's reading. */
  select: ((mark: string | null) => void) | null;
  index: number;
  update: (change: Partial<Edit>) => void;
  remove: () => void;
}) {
  const { entry, saved } = p;
  // Bold is unsaved local state: any field that differs from the stored revision.
  const staged = (field: keyof Edit) =>
    !saved || JSON.stringify(saved[field]) !== JSON.stringify(entry[field])
      ? { "data-staged": "human" }
      : {};
  const evidence = entry.basis.filter((id) => !p.context.some((item) => item.id === id));
  const cited = p.context.filter((item) => entry.basis.includes(item.id));
  const hours = hoursOf(entry.hours);
  return (
    <tr data-time-entry={entry.key} className="border-t border-line-2 align-top">
      <td className="w-[6rem] py-1 pr-2">
        <Input
          aria-label={`Hours, entry ${p.index + 1}`}
          inputMode="decimal"
          className="font-mono"
          value={entry.hours}
          aria-invalid={hours === null || undefined}
          {...staged("hours")}
          onChange={(e) => p.update({ hours: e.currentTarget.value })}
        />
      </td>
      <td className="grid gap-1 py-1">
        <div className="flex flex-wrap gap-1">
          <select
            data-control
            aria-label={`Activity, entry ${p.index + 1}`}
            value={entry.activity ?? ""}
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
          <span className="w-[9rem]">
            <Input
              aria-label={`Line, entry ${p.index + 1}`}
              placeholder="Line id"
              value={entry.line ?? ""}
              {...staged("line")}
              onChange={(e) =>
                p.update({ line: e.currentTarget.value.trim() ? e.currentTarget.value : null })
              }
            />
          </span>
          <select
            data-control
            aria-label={`Category, entry ${p.index + 1}`}
            value={entry.category ?? ""}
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
            aria-label={`Unbilled reason, entry ${p.index + 1}`}
            value={entry.unbilledReason ?? ""}
            {...staged("unbilledReason")}
            onChange={(e) =>
              p.update({
                unbilledReason: timeUnbilledSchema.safeParse(e.currentTarget.value).data ?? null,
              })
            }
          >
            <option value="">Billed</option>
            {timeUnbilledSchema.options.map((value) => (
              <option key={value} value={value}>
                Unbilled: {unbilledWords[value]}
              </option>
            ))}
          </select>
          <Button kind="quiet" label={`Remove entry ${p.index + 1}`} onPress={p.remove}>
            Remove
          </Button>
        </div>
        <Input
          aria-label={`Detail, entry ${p.index + 1}`}
          placeholder="What a client could read"
          maxLength={500}
          value={entry.detail}
          {...staged("detail")}
          onChange={(e) => p.update({ detail: e.currentTarget.value })}
        />
        {entry.line !== null && entry.category !== null && (
          <p data-tone="caution">The Current takes a line or a category, not both.</p>
        )}
        {entry.line !== null && !/^\S{1,128}$/.test(entry.line) && (
          <p data-tone="caution">A line id is one word, without spaces.</p>
        )}
        <p className="text-ink-2">
          {entry.measured ? (
            <>
              Measured {entry.measured.app} in the foreground for{" "}
              <span className="font-mono">{lengthOf(entry.measured.ms)}</span>
              {evidence.length > 0 && (
                <>
                  {" "}
                  · <EvidenceLink marks={evidence} selected={p.selected} select={p.select} />
                </>
              )}
            </>
          ) : (
            "Added by you; no measured time."
          )}
          {cited.length > 0 && ` · context: ${cited.map((item) => item.label).join(", ")}`}
        </p>
      </td>
    </tr>
  );
}

function EvidenceLink(p: {
  marks: readonly string[];
  selected: string | null;
  select: ((mark: string | null) => void) | null;
}) {
  const at = p.selected ? p.marks.indexOf(p.selected) : -1;
  const next = p.marks[(at + 1) % p.marks.length]!;
  return (
    <Button
      kind="quiet"
      label={`Show in band (${at + 1 > 0 ? `${at + 1} of ` : ""}${p.marks.length})`}
      hint="Select this entry's attention intervals in the band, one at a time"
      refusal={p.select ? null : "The band is still reading this day"}
      onPress={() => p.select?.(next)}
    />
  );
}

function Context(p: {
  items: readonly TimeContextItem[];
  included: readonly string[];
  toggle: (id: string, on: boolean) => void;
}) {
  if (!p.items.length)
    return (
      <p className="text-ink-2" data-time-context={0}>
        No context staged for this day. Ask Pea in chat to stage mail, calendar or meeting context;
        it lands here for you to review.
      </p>
    );
  return (
    <fieldset className="grid gap-1" data-time-context={p.items.length}>
      <legend>Staged context · tick what may inform this draft</legend>
      {p.items.map((item) => {
        const on = p.included.includes(item.id);
        return (
          <label key={item.id} className="flex items-start gap-2" data-time-context-item={item.id}>
            <input
              type="checkbox"
              checked={on}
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

function Accepted(p: {
  acceptance: TimeAcceptance;
  current: boolean;
  outbox: readonly TimeOutboxRow[];
  zone: string;
  adopt: (state: TimeDayState) => void;
}) {
  const { acceptance } = p;
  const [destination, setDestination] = useState<TimeDestination | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  /** Entries whose lookup by key found nothing or could not check, in this view only. */
  const [unknown, setUnknown] = useState<readonly number[]>([]);
  const run = async <T,>(label: string, go: () => Promise<Answer<T>>, then: (v: T) => void) => {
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
  const { added, removed, changed } = acceptance.corrections;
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
        {acceptance.payload.map((entry, index) => {
          const row = p.outbox.find((r) => r.index === index);
          return (
            <li
              key={index}
              className="flex flex-wrap items-baseline gap-2"
              data-time-accepted={index}
            >
              <span className="font-mono">{entry.hours.toFixed(2)} h</span>
              <span>{activityWords[entry.activity]}</span>
              <span className="text-ink-2">
                {entry.line ?? (entry.category ? categoryWords[entry.category] : "")}
              </span>
              <span className="min-w-0 wrap-anywhere">{entry.detail}</span>
              <Delivery row={row} unknown={unknown.includes(index)} />
              {(row?.state === "proposing" || row?.state === "ambiguous") && (
                <Button
                  kind="quiet"
                  label={`Check status of entry ${index + 1}`}
                  hint="Looks the proposal up in The Current by its own key. Never sends it again."
                  busy={busy === `status-${index}`}
                  onPress={() =>
                    void run(
                      `status-${index}`,
                      () =>
                        send(
                          "time.propose.status",
                          { acceptanceId: acceptance.acceptanceId, index },
                          timeProposeStatusResultSchema,
                        ),
                      ({ receipt, state }) => {
                        setUnknown((list) =>
                          receipt.state === "ambiguous"
                            ? [...list.filter((i) => i !== index), index]
                            : list.filter((i) => i !== index),
                        );
                        p.adopt(state);
                      },
                    )
                  }
                />
              )}
              {destination && !row && p.current && (
                <Button
                  kind="framed"
                  label={`Propose entry ${index + 1} to ${destination.label}`}
                  busy={busy === `propose-${index}`}
                  onPress={() =>
                    void run(
                      `propose-${index}`,
                      () =>
                        send(
                          "time.propose",
                          {
                            acceptanceId: acceptance.acceptanceId,
                            day: acceptance.day,
                            payloadDigest: acceptance.payloadDigest,
                            index,
                            ...destination,
                          },
                          timeProposeResultSchema,
                        ),
                      ({ state }) => p.adopt(state),
                    )
                  }
                />
              )}
            </li>
          );
        })}
      </ol>
      {p.current && !destination && (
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
                  send(
                    "time.propose.inspect",
                    { acceptanceId: acceptance.acceptanceId },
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

/** Receipt or unknown, never a verdict: whether the hours are posted is decided in The Current. */
function Delivery({
  row,
  unknown,
}: {
  row: TimeOutboxRow | undefined;
  unknown: boolean;
}): ReactNode {
  if (!row) return null;
  const words: Record<TimeOutboxRow["state"], string> = {
    proposing:
      "Sending now, or the Host stopped while sending. Unknown whether The Current received it.",
    proposed:
      "Received by The Current. Its decision is there; nothing here says whether the hours are posted.",
    ambiguous: "Unknown whether The Current received it.",
    refused: "The Current refused this proposal. It holds nothing for this entry.",
  };
  const uncertain = row.state === "proposing" || row.state === "ambiguous";
  return (
    <span
      data-time-outbox={row.state}
      data-time-receipt={row.state === "proposed" ? "received" : unknown ? "unknown" : "unchecked"}
      data-tone={uncertain ? "caution" : undefined}
    >
      {words[row.state]}
      {row.proposalId && <span className="font-mono"> {row.proposalId}</span>}
      {uncertain &&
        (unknown
          ? " Not found by its key, or The Current could not be checked. That does not prove it never arrived. It will not be sent again from here: look for it in The Current, or enter it there yourself."
          : " It will not be sent again. Check status looks it up by its key.")}
    </span>
  );
}

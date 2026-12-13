/**
 * Instruments the variants share: the same year plate, health word, dialog block, holdings and
 * verbs under every structure, so the round judges structure and not paint. Each verb is its own
 * button: an act with no safe default (keep or discard, release none or all) is two buttons that
 * say what they do, never one button with a hidden answer.
 */
import { useState, type ReactNode } from "react";
import { Code } from "@pe/ui/editor";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from "@pe/ui/tactile";
import { Button, Input, OutcomeDetails, Switcher, Textarea } from "@pe/ui/write";
import {
  acquisitionOf,
  docsOf,
  docState,
  sessionLabel,
  sourceOf,
  yy,
  type Acquisition,
  type Facet,
  type OpenDoc,
  type Refusal,
  type RevitDialog,
  type Session,
} from "./model.ts";
import { useDesk } from "./store.tsx";

const framed = { "data-control": "framed" } as const;
const quiet = { "data-control": "quiet" } as const;

/** The Revit year as a stamped plate: the one mark for "which Revit" on every variant. */
export const Plate = ({ year, ghost }: { year: number; ghost?: boolean }) => (
  <span className="of-plate font-mono" data-of-ghost={ghost || undefined}>
    {yy(year)}
  </span>
);

/** Every screen in this round draws recorded data; the mark says so once per variant. */
export const FixtureMark = () => (
  <span
    className="of-fixture caps text-ink-2"
    data-hint="Recorded workstation moment, not a live reading. Commands change this fixture only."
  >
    fixture
  </span>
);

const HEALTH: Record<Session["health"], string> = {
  idle: "idle",
  running: "working",
  starting: "starting…",
  dialog: "waiting on a dialog",
  "boot-blocked": "boot blocked",
  stalled: "stalled",
};

export function Health({ s }: { s: Session }) {
  const bad = s.health === "dialog" || s.health === "boot-blocked";
  return (
    <span
      data-tone={bad ? "alarm" : s.health === "running" && s.owner === "pea" ? "pea" : undefined}
      className={bad ? "font-strong" : ""}
    >
      {HEALTH[s.health]}
      {s.op && <span className="text-ink-2"> · {s.op}</span>}
    </span>
  );
}

/** Custody, posture, add-ins and payload as plain words; observed is dashed (not yet adopted). */
export function SessionWords({ s }: { s: Session }) {
  return (
    <span className="text-ink-2">
      <span
        className={s.custody === "observed" ? "of-dashed" : ""}
        data-tone={s.custody === "foreign" ? "caution" : undefined}
        data-hint={
          s.custody === "observed"
            ? "Started from its icon. Reads work now; the first change adopts it."
            : s.custody === "foreign"
              ? s.refusal?.says
              : "pe-revit holds this session’s receipt."
        }
      >
        {s.custody}
      </span>
      {" · "}
      {s.owner === "pea" ? <span data-tone="pea">Pea’s</span> : "yours"}
      {" · "}
      {s.posture}
      {" · "}
      {s.addins === "private" ? "private add-ins" : "all add-ins"}
      {s.payload === "checkout" && " · checkout"}
      {s.reload === "hot" && " · hot reload"}
    </span>
  );
}

export const RefusalNote = ({ r }: { r: Refusal }) => (
  <div className="of-refusal" data-tone="caution">
    <p>
      {r.says} {r.fix && <span className="text-ink-2">{r.fix}</span>}
    </p>
    <OutcomeDetails detail={`${r.code}${r.detail ? `\n${r.detail}` : ""}`} />
  </div>
);

/** A drawn facsimile of the Revit window, read by `session see` without taking Windows focus. */
function Peek({ s, d }: { s: Session; d: RevitDialog }) {
  return (
    <Popover>
      <PopoverTrigger {...framed}>Peek</PopoverTrigger>
      <PopoverContent aria-label={`Peek at ${d.title}`} side="bottom" align="end">
        <PopoverTitle>Window peek</PopoverTitle>
        <figure className="of-peek">
          <div className="of-peek-bar">
            <span>{d.title}</span>
            <span>✕</span>
          </div>
          <p className="whitespace-pre-line p-2">{d.body}</p>
          <div className="grid gap-1 p-2">
            {d.buttons.map((b) => (
              <span key={b} className="of-peek-button">
                → {b}
              </span>
            ))}
          </div>
        </figure>
        <p className="text-ink-2">
          Drawn from{" "}
          <span className="font-mono">
            session see {s.name ? `--id ${s.name}` : `--pid ${s.pid}`}
          </span>{" "}
          · observed {d.observedSec} s ago · Revit was not brought forward
        </p>
      </PopoverContent>
    </Popover>
  );
}

/** A dialog a Revit is stuck behind: damage on the thing itself, its buttons one press away. */
export function DialogBlock({ s, compact }: { s: Session; compact?: boolean }) {
  const desk = useDesk();
  return (
    <>
      {s.dialogs.map((d) => (
        <div key={d.id} className="of-dialog" data-damage>
          <div className="flex items-baseline gap-2">
            <span className="font-strong">{d.title}</span>
            <span className="text-ink-2">
              {d.blocksBoot ? "holding boot" : "blocking"} · {d.observedSec} s
            </span>
            <span className="ml-auto flex gap-1">
              <Peek s={s} d={d} />
            </span>
          </div>
          {!compact && <p className="text-ink-2">{d.body.split("\n")[0]}</p>}
          <div className="flex flex-wrap gap-1">
            {d.buttons.map((b) => (
              <Button
                key={b}
                label={`Press “${b}”`}
                refusal={
                  d.receiver
                    ? null
                    : "This prompt appeared before the SDK loaded. Only a person at Revit can answer it."
                }
                onPress={() => desk.press(s.key, d.id, b)}
              />
            ))}
            <Button
              kind="quiet"
              label="Dismiss"
              refusal={d.receiver ? null : "Nothing can dismiss a pre-load trust prompt from here."}
              onPress={() => desk.press(s.key, d.id, null)}
            />
          </div>
        </div>
      ))}
    </>
  );
}

const fact = (label: string, value: ReactNode, tone?: "caution" | "alarm") => (
  <>
    <dt className="text-ink-2">{label}</dt>
    <dd className="font-mono" data-tone={tone}>
      {value}
    </dd>
  </>
);
const known = (v: number | boolean | null, word?: (v: number) => string) =>
  v === null ? (
    <span className="of-dashed font-sans text-ink-2">unknown</span>
  ) : typeof v === "boolean" ? (
    v ? (
      "yes"
    ) : (
      "no"
    )
  ) : word ? (
    word(v)
  ) : (
    v
  );

/** Holdings are a costly read, so they are unread until asked for, and unread is not zero. */
export function HoldingsBlock({ doc }: { doc: OpenDoc }) {
  const desk = useDesk();
  const h = doc.holdings;
  if (!h)
    return (
      <div className="flex items-center gap-2">
        <span className="of-dashed text-ink-2">holdings unread</span>
        <Button
          kind="quiet"
          label="Read holdings"
          hint="Unsaved work, saved-not-synced state, borrowed elements, worksets, central changes and requesters."
          onPress={() => desk.inspect(doc.openId)}
        />
      </div>
    );
  return (
    <dl className="of-facts">
      {fact("unsaved changes", known(h.unsavedChanges), h.unsavedChanges ? undefined : undefined)}
      {doc.workshared && fact("saved, not synced", known(h.savedNotSynced))}
      {doc.workshared && fact("borrowed elements", known(h.borrowed))}
      {doc.workshared && fact("worksets held", h.worksets.length ? h.worksets.join(", ") : "none")}
      {doc.workshared && fact("central changes since sync", known(h.centralChanges))}
      {h.requesters.map((r) => (
        <div key={r.who} className="contents">
          {fact("requested by", `${r.who} wants ${r.wants}`, "caution")}
        </div>
      ))}
      <dt className="text-ink-2">read</dt>
      <dd className="text-ink-2">
        {h.readAgo}{" "}
        <button type="button" {...quiet} onClick={() => desk.inspect(doc.openId)}>
          read again
        </button>
      </dd>
    </dl>
  );
}

function SaveAs({ doc }: { doc: OpenDoc }) {
  const desk = useDesk();
  const [open, setOpen] = useState(false);
  const [out, setOut] = useState(`C:\\Models\\${doc.title.replace(/ \(.*\)$/, "")} copy.rvt`);
  const [worksets, setWorksets] = useState<"preserve" | "strip">("preserve");
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger {...framed}>Save As…</PopoverTrigger>
      <PopoverContent aria-label="Save As" side="bottom" align="start">
        <PopoverTitle>Save As</PopoverTitle>
        <div className="of-form">
          <Input
            aria-label="New file path"
            value={out}
            onChange={(e) => setOut(e.target.value)}
            className="font-mono"
          />
          {doc.workshared && (
            <Switcher
              label="Worksets"
              value={worksets}
              onChange={setWorksets}
              options={[
                { value: "preserve", label: "Preserve worksets", hint: "A detached central." },
                {
                  value: "strip",
                  label: "Strip worksets",
                  hint: "An independent, non-workshared copy.",
                },
              ]}
            />
          )}
          <p className="text-ink-2">
            Create-only: never over an existing file. The open document moves to the new file.
          </p>
          <Button
            kind="commit"
            label="Save As"
            onPress={() => (
              desk.save(doc.openId, {
                kind: "save-as",
                out,
                worksets: doc.workshared ? worksets : undefined,
              }),
              setOpen(false)
            )}
          />
        </div>
      </PopoverContent>
    </Popover>
  );
}

function Sync({ doc }: { doc: OpenDoc }) {
  const desk = useDesk();
  const [open, setOpen] = useState(false);
  const [comment, setComment] = useState("");
  const [release, setRelease] = useState<"none" | "all">("none");
  const h = doc.holdings;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger {...framed}>Sync with Central…</PopoverTrigger>
      <PopoverContent aria-label="Synchronize with central" side="bottom" align="start">
        <PopoverTitle>Synchronize with central</PopoverTitle>
        <div className="of-form">
          <p>
            Publishes {known(h?.unsavedChanges ?? null)} unsaved changes to everyone and pulls{" "}
            {known(h?.centralChanges ?? null)} from central.
          </p>
          <Textarea
            aria-label="Comment"
            placeholder="Comment for the central history"
            rows={2}
            value={comment}
            onChange={(e) => setComment(e.target.value)}
          />
          <Switcher
            label="Release"
            value={release}
            onChange={setRelease}
            options={[
              {
                value: "none",
                label: "Keep what I hold",
                hint: "Borrowed elements and worksets stay yours.",
              },
              {
                value: "all",
                label: "Release everything",
                hint: "Returns every borrow and workset to central.",
              },
            ]}
          />
          <p className="text-ink-2">
            <span data-tone="pea">Pea</span> never presses this: a synchronize is held for you.
          </p>
          <Button
            kind="commit"
            label={release === "all" ? "Synchronize and release" : "Synchronize"}
            onPress={() => (
              desk.save(doc.openId, { kind: "central", comment, release }),
              setOpen(false)
            )}
          />
        </div>
      </PopoverContent>
    </Popover>
  );
}

/** Every act on one open document. Unavailable verbs stay visible and say why. */
export function DocVerbs({ doc, session }: { doc: OpenDoc; session: Session }) {
  const desk = useDesk();
  const foreign = session.custody === "foreign" ? session.refusal!.says : null;
  const central = doc.workshared && doc.persistence !== "detached";
  const noCentral = !doc.workshared
    ? "Not a workshared model."
    : doc.persistence === "detached"
      ? "A detached copy has no central."
      : null;
  const n = doc.holdings?.unsavedChanges;
  if (foreign) return <RefusalNote r={session.refusal!} />;
  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap gap-1">
        <Button
          label="Go to"
          hint="Bring this document to the front of its Revit."
          pressed={doc.active}
          onPress={() => desk.focus(doc.openId)}
        />
        <Button
          label="Save"
          refusal={doc.modified ? null : "Nothing unsaved."}
          onPress={() => desk.save(doc.openId, { kind: "self" })}
        />
        <SaveAs doc={doc} />
        {central ? <Sync doc={doc} /> : <Button label="Sync with Central…" refusal={noCentral} />}
        <Button label="Reload latest" refusal={noCentral} onPress={() => desk.reload(doc.openId)} />
      </div>
      <div className="flex flex-wrap items-center gap-1">
        {doc.modified ? (
          <>
            <Button
              label="Save, then close"
              hint="--unsaved keep"
              onPress={() => desk.close(doc.openId, "keep", central ? "none" : undefined)}
            />
            <Button
              label={`Discard ${n ?? "unsaved"} changes and close`}
              hint="--unsaved discard. Held for you: Pea cannot press it on a project."
              onPress={() => desk.close(doc.openId, "discard", central ? "none" : undefined)}
            />
          </>
        ) : (
          <Button
            label="Close"
            onPress={() => desk.close(doc.openId, "keep", central ? "none" : undefined)}
          />
        )}
        {central && !!doc.holdings?.borrowed && (
          <Button
            kind="quiet"
            label={`Close and release ${doc.holdings.borrowed} borrowed`}
            refusal={doc.modified ? "Save or discard first." : null}
            onPress={() => desk.close(doc.openId, "keep", "all")}
          />
        )}
      </div>
    </div>
  );
}

/** Pea's copy: where its baseline and work files live, what changed, and the two ways out. */
export function AcquisitionBlock({ a }: { a: Acquisition }) {
  const desk = useDesk();
  const source = sourceOf(desk.world, a.source);
  const dirty = !!a.openId && !!desk.world.docs.find((d) => d.openId === a.openId)?.modified;
  return (
    <div className="of-acq">
      <p>
        <span data-tone="pea" className="font-strong">
          Pea’s copy
        </span>{" "}
        of {source?.title} · <span className="text-ink-2">{a.task}</span>
      </p>
      <dl className="of-facts">
        {fact("baseline", a.baseline)}
        {fact("work copy", a.work)}
        {fact("changes", `${a.changes}${dirty ? " (not handed over)" : ""}`)}
        {a.handover && fact("handover result", a.handover.result)}
        {a.handover &&
          fact(
            "diff plan",
            `+${a.handover.added}  ~${a.handover.modified}  −${a.handover.deleted}`,
          )}
        {a.handover?.uncompared.map((u) => (
          <div key={u} className="contents">
            {fact("not compared", u, "caution")}
          </div>
        ))}
      </dl>
      <div className="flex flex-wrap gap-1">
        <Button
          label={a.handover ? "Hand over again" : "Hand over"}
          hint="Saves the copy to its result path and writes a diff plan against the baseline. Review only: nothing merges or syncs."
          onPress={() => desk.handover(a.id)}
        />
        <Button
          label="Release copy"
          hint="--unsaved keep: refuses while changes are not handed over."
          onPress={() => desk.cleanup(a.id, "keep")}
        />
        {dirty && (
          <Button
            kind="quiet"
            label={`Discard ${a.changes} changes and release`}
            onPress={() => desk.cleanup(a.id, "discard")}
          />
        )}
      </div>
    </div>
  );
}

/** Every act on one Revit process. */
export function SessionVerbs({ s }: { s: Session }) {
  const desk = useDesk();
  const docs = docsOf(desk.world, s.key);
  const dirty = docs.filter((d) => d.modified && !d.acquisition);
  const foreign = s.custody === "foreign" ? s.refusal!.says : null;
  const dev =
    s.payload === "checkout"
      ? null
      : "Installed sessions have no hot reload; only a checkout dev session does.";
  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap gap-1">
        <Button label="Hot reload" refusal={foreign ?? dev} onPress={() => desk.hr(s.key, false)} />
        <Button
          label="Cold restart"
          hint="Fresh build, documents reopened from their last save."
          refusal={foreign ?? dev}
          onPress={() => desk.hr(s.key, true)}
        />
      </div>
      {dirty.length ? (
        <div className="flex flex-wrap gap-1">
          <Button
            label={`Reset, keeping ${dirty.length} unsaved`}
            hint="Dismisses dialogs and cancels work. Unsaved documents stay open and are named."
            refusal={foreign}
            onPress={() => desk.reset(s.key, "keep")}
          />
          <Button
            label={`Reset, discarding ${dirty.length} unsaved`}
            refusal={foreign}
            onPress={() => desk.reset(s.key, "discard")}
          />
          <Button
            label={`Save ${dirty.length}, then stop`}
            refusal={foreign}
            onPress={() => desk.stop(s.key, "keep")}
          />
          <Button
            label={`Stop, discarding ${dirty.map((d) => d.title).join(" and ")}`}
            refusal={foreign}
            onPress={() => desk.stop(s.key, "discard")}
          />
        </div>
      ) : (
        <div className="flex flex-wrap gap-1">
          <Button
            label="Reset"
            hint="Recover a stuck Revit: dismiss dialogs, cancel work, close documents."
            refusal={foreign}
            onPress={() => desk.reset(s.key, "keep")}
          />
          <Button label="Stop" refusal={foreign} onPress={() => desk.stop(s.key, "keep")} />
        </div>
      )}
    </div>
  );
}

/** One facet as a word that opens its choices. Refused choices stay listed with their reason. */
export function FacetMenu({
  f,
  onChoose,
  children,
}: {
  f: Facet;
  onChoose: (value: string) => void;
  children?: ReactNode;
}) {
  return (
    <Menu onAction={(value: string) => onChoose(value)}>
      <MenuTrigger className="of-slot" data-of-state={f.state} data-hint={f.why}>
        {children ?? f.word}
      </MenuTrigger>
      <MenuContent align="start">
        {f.choices.map((c) => (
          <MenuItem
            key={c.value}
            value={c.value}
            disabled={!!c.refusal}
            className="of-choice"
            data-of-on={c.value === f.value || undefined}
          >
            <span className="font-strong">{c.label}</span>
            <span
              className={c.refusal ? "" : "text-ink-2"}
              data-tone={c.refusal ? "caution" : undefined}
            >
              {c.refusal ?? c.does}
            </span>
          </MenuItem>
        ))}
      </MenuContent>
    </Menu>
  );
}

/** The equivalent SDK line, always in view: the surface never hides what it is about to run. */
export const Cli = ({ text }: { text: string }) => (
  <div className="of-cli">
    <Code code={text} lang="plaintext" head="copy" wrap copyLabel="Copy command" />
  </div>
);

/** The fixed home of the last outcome: the newest receipt, with its command line. */
export function LastReceipt() {
  const r = useDesk().world.tape[0];
  if (!r) return null;
  return (
    <div className="of-last" role="status">
      <span className="font-mono text-ink-2">{r.at}</span>
      {r.by === "pea" && <span data-tone="pea">pea</span>}
      <span
        data-tone={r.kind === "ok" ? "done" : "caution"}
        className="min-w-0 flex-1 truncate"
        data-hint={r.text}
      >
        {r.text}
      </span>
      <OutcomeDetails detail={r.detail ? `${r.detail}\n\n${r.cli}` : r.cli} />
    </div>
  );
}

/** The receipt tape: every command this surface ran, newest first, as its `pe-revit` line. */
export function Tape({ limit = 50 }: { limit?: number }) {
  const { tape } = useDesk().world;
  return (
    <ol className="of-tape">
      {tape.slice(0, limit).map((r) => (
        <li key={r.n}>
          <span className="font-mono text-ink-2">{r.at}</span>
          <span data-tone={r.by === "pea" ? "pea" : undefined} className="text-ink-2">
            {r.by}
          </span>
          <span className="min-w-0">
            <span data-tone={r.kind === "ok" ? undefined : "caution"}>{r.text}</span>
            <span className="block truncate font-mono text-ink-2" data-hint={r.cli}>
              {r.cli}
            </span>
          </span>
        </li>
      ))}
    </ol>
  );
}

/** A document's state word, bold when it holds unsaved local work. */
export function DocStateWord({ doc }: { doc: OpenDoc }) {
  const s = docState(doc);
  return (
    <span data-tone={s.tone} className={s.bold ? "font-strong" : "text-ink-2"}>
      {s.word}
    </span>
  );
}

/** The detail body for one open document, shared by the variants that show one in a fixed home. */
export function DocDetail({ doc }: { doc: OpenDoc }) {
  const { world } = useDesk();
  const session = world.sessions.find((s) => s.key === doc.session)!;
  const source = sourceOf(world, doc.source);
  const acq = acquisitionOf(world, doc.acquisition);
  return (
    <div className="of-stack">
      <div>
        <p className="text-title font-strong">{doc.title}</p>
        <p className="text-ink-2">
          <Plate year={session.year} /> open in {sessionLabel(session)} · {doc.window} ·{" "}
          {doc.persistence}
          {doc.workshared && " · workshared"}
          {doc.upgradedFrom && (
            <span data-tone="caution">
              {" "}
              · upgraded from {doc.upgradedFrom} in memory, not saved
            </span>
          )}
        </p>
        <p className="truncate font-mono text-ink-2" data-hint={source?.selector}>
          {source?.selector}
        </p>
      </div>
      {acq ? <AcquisitionBlock a={acq} /> : <HoldingsBlock doc={doc} />}
      <DocVerbs doc={doc} session={session} />
    </div>
  );
}

/** The detail body for one Revit process. */
export function SessionDetail({ s, onDoc }: { s: Session; onDoc?: (openId: string) => void }) {
  const { world } = useDesk();
  const docs = docsOf(world, s.key);
  return (
    <div className="of-stack">
      <div>
        <p className="text-title font-strong">
          <Plate year={s.year} /> {sessionLabel(s)}
        </p>
        <p>
          <Health s={s} />
        </p>
        <p>
          <SessionWords s={s} />
        </p>
        <p className="font-mono text-ink-2">
          pid {s.pid} · up {s.startedAgo}
          {s.worktree && ` · ${s.worktree}`}
        </p>
      </div>
      {s.refusal && <RefusalNote r={s.refusal} />}
      <DialogBlock s={s} />
      <div>
        <p className="caps text-ink-2">documents</p>
        {s.custody === "foreign" ? (
          <p className="of-dashed text-ink-2">
            unread: this caller cannot list a foreign Revit’s documents
          </p>
        ) : docs.length ? (
          <ul>
            {docs.map((d) => (
              <li key={d.openId} className="flex items-baseline gap-2">
                <button
                  type="button"
                  {...quiet}
                  onClick={() => onDoc?.(d.openId)}
                  className="min-w-0 truncate text-left"
                >
                  {d.title}
                </button>
                <DocStateWord doc={d} />
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-ink-2">none open</p>
        )}
      </div>
      <SessionVerbs s={s} />
    </div>
  );
}

/** Start an empty Revit: the four `session start` choices, each with its consequence beside it. */
export function StartRevit({
  year: preset,
  label = "Start Revit…",
}: {
  year?: number;
  label?: string;
}) {
  const desk = useDesk();
  const [open, setOpen] = useState(false);
  const [year, setYear] = useState(String(preset ?? 2026));
  const [posture, setPosture] = useState<"foreground" | "background">("foreground");
  const [all, setAll] = useState<"private" | "all">("private");
  const privateOk = year === "2026";
  const addins = privateOk ? all : "all";
  const [name, setName] = useState("");
  const id =
    name.trim() ||
    `you-${year.slice(2)}${posture === "background" ? "-bg" : ""}-${desk.world.tape.length}`;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger {...framed}>{label}</PopoverTrigger>
      <PopoverContent aria-label="Start Revit" side="bottom" align="start">
        <PopoverTitle>Start an empty Revit</PopoverTitle>
        <div className="of-form">
          {!preset && (
            <Switcher
              label="Year"
              value={year}
              onChange={setYear}
              options={["2024", "2025", "2026"].map((y) => ({ value: y, label: y }))}
            />
          )}
          <Switcher
            label="Posture"
            value={posture}
            onChange={setPosture}
            options={[
              { value: "foreground", label: "Foreground", hint: "Your window, brought forward." },
              {
                value: "background",
                label: "Background",
                hint: "No window; documents open headless.",
              },
            ]}
          />
          <Switcher
            label="Add-ins"
            value={addins}
            onChange={setAll}
            options={[
              {
                value: "private",
                label: "Private",
                hint: privateOk ? "Only Pe’s add-ins load." : `Not proven on Revit ${year}.`,
              },
              {
                value: "all",
                label: "All add-ins",
                hint: "An unsigned add-in may prompt at boot.",
              },
            ]}
          />
          {!privateOk && (
            <p className="text-ink-2">
              Revit {year} loads the usual add-in folders; private startup is proven on 2026 only.
            </p>
          )}
          <Input
            aria-label="Session name"
            placeholder={id}
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="font-mono"
          />
          <Cli
            text={`pe-revit session start --installed --year ${year.slice(2)} --id ${id}${posture === "background" ? " --background" : ""}${addins === "all" && privateOk ? " --all-addins" : ""}`}
          />
          <Button
            kind="commit"
            label={`Start Revit ${year}`}
            onPress={() => (desk.start(Number(year) as 2024, posture, addins, id), setOpen(false))}
          />
        </div>
      </PopoverContent>
    </Popover>
  );
}

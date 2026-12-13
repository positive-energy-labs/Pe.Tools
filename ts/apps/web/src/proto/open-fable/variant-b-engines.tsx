/**
 * B · Engine room (session-first). Every Revit process is a bay you can read like an instrument:
 * year, who owns it, what it is doing, what it is stuck behind, and the documents berthed in it.
 * Opening happens into a bay, through a fixed preflight checklist that always lists every SDK flag
 * in the same order: the ones that need you are damaged, the ones that cannot apply say why.
 * Installed years with no Revit running are empty slips.
 */
import { useMemo, useState } from "react";
import { List, Scroll, useCollection, type Node } from "@pe/ui/list";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from "@pe/ui/tactile";
import { Button, Empty, Switcher } from "@pe/ui/write";
import {
  INSTALLED,
  acquisitionOf,
  answer,
  docsOf,
  planOpen,
  sessionLabel,
  type Facet,
  type OpenDoc,
  type OpenPlan,
  type Session,
  type Source,
} from "./model.ts";
import {
  AcquisitionBlock,
  Cli,
  DialogBlock,
  DocStateWord,
  DocVerbs,
  FacetMenu,
  FixtureMark,
  Health,
  HoldingsBlock,
  LastReceipt,
  Plate,
  RefusalNote,
  SessionVerbs,
  SessionWords,
  StartRevit,
} from "./parts.tsx";
import { useAsks, useDesk } from "./store.tsx";

const framed = { "data-control": "framed" } as const;

/** The preflight checklist: every flag, same order every time. */
function Checklist({
  plan,
  choose,
  skip,
}: {
  plan: OpenPlan;
  choose: (f: Facet, value: string) => void;
  skip?: Facet["key"];
}) {
  return (
    <ol className="of-checklist">
      {plan.facets
        .filter((f) => f.key !== skip)
        .map((f, i) => (
          <li key={f.key} data-of-state={f.state}>
            <span className="font-mono text-ink-2">{String(i + 1).padStart(2, "0")}</span>
            <span className={f.state === "ask" || f.state === "set" ? "font-strong" : ""}>
              {f.label}
            </span>
            <span className="min-w-0">
              {f.state === "na" ? (
                <span>does not apply</span>
              ) : f.choices.length <= 3 ? (
                <Switcher
                  label={f.label}
                  value={f.value}
                  onChange={(v) => choose(f, v)}
                  options={f.choices.map((c) => ({
                    value: c.value,
                    label: c.label,
                    hint: c.refusal ?? c.does,
                  }))}
                />
              ) : (
                <FacetMenu f={f} onChoose={(v) => choose(f, v)} />
              )}
            </span>
            <span className="min-w-0 text-ink-2">
              {f.state === "ask" ? <span data-tone="alarm">needs your answer · </span> : null}
              {f.why}
            </span>
          </li>
        ))}
    </ol>
  );
}

type Pick =
  | { kind: "head"; label: string }
  | { kind: "source"; source: Source; note: string | null };

/** Open a document into this exact Revit: pick on the left, preflight on the right. */
function OpenInto({ s }: { s: Session }) {
  const desk = useDesk();
  const asks = useAsks();
  const [open, setOpen] = useState(false);
  const [candidate, setCandidate] = useState<string | null>(null);
  const nodes = useMemo<Node<Pick>[]>(() => {
    const free = desk.world.sources.filter(
      (x) => !desk.world.docs.some((d) => d.source === x.key && !d.acquisition),
    );
    const group = (
      key: string,
      label: string,
      list: Source[],
      note: string | null,
    ): Node<Pick> => ({
      key,
      item: { kind: "head", label },
      children: list.map((source) => ({ key: source.key, item: { kind: "source", source, note } })),
    });
    const real = free.filter((x) => x.origin !== "template");
    return [
      group(
        "same",
        `Saved in Revit ${s.year}`,
        real.filter((x) => x.savedYear === s.year),
        null,
      ),
      group(
        "older",
        "Older: opens as an upgrade",
        real.filter((x) => x.savedYear !== null && x.savedYear < s.year),
        "upgrade",
      ),
      group(
        "tpl",
        "New from template",
        free.filter((x) => x.origin === "template" && (x.savedYear ?? 0) <= s.year),
        null,
      ),
      group(
        "no",
        "Cannot open here",
        real.filter((x) => x.savedYear === null || x.savedYear > s.year),
        "refused",
      ),
    ].filter((g) => g.children!.length);
  }, [desk.world, s.year]);
  const of = useCollection<Pick>({
    nodes,
    text: (p) => (p.kind === "head" ? p.label : `${p.source.title} ${p.source.where}`),
    selection: "one",
    selected: new Set(candidate ? [candidate] : []),
    onPick: setCandidate,
  });
  const plan = candidate
    ? planOpen(desk.world, { ...asks.of(candidate), into: { kind: "session", session: s.key } })
    : null;
  const blocked =
    s.custody === "foreign"
      ? s.refusal!.says
      : s.dialogs.length
        ? `Waiting on “${s.dialogs[0]!.title}”.`
        : null;
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger
        {...framed}
        aria-disabled={blocked ? true : undefined}
        data-hint={blocked ?? undefined}
        onClick={(e) => blocked && e.preventDefault()}
      >
        Open a document here…
      </DialogTrigger>
      <DialogContent className="of-open-dialog">
        <DialogTitle>
          Open into <Plate year={s.year} /> {sessionLabel(s)}
        </DialogTitle>
        <DialogDescription>
          Pick a document, then clear the preflight. Every SDK flag is on the checklist; nothing is
          hidden behind a default.
        </DialogDescription>
        <div className="of-open-grid">
          <Scroll className="of-open-list">
            <List
              of={of}
              label="Documents to open"
              search="always"
              row={(p) =>
                p.kind === "head"
                  ? { title: p.label }
                  : {
                      lead: p.source.savedYear ? (
                        <Plate year={p.source.savedYear} ghost />
                      ) : (
                        <span className="of-plate of-dashed font-mono">R??</span>
                      ),
                      title: p.source.title,
                      sub: p.source.where,
                      meta:
                        p.note === "upgrade" ? (
                          <span data-tone="caution">upgrade</span>
                        ) : p.note === "refused" ? (
                          <span data-tone="caution">refused</span>
                        ) : (
                          p.source.origin
                        ),
                    }
              }
            />
          </Scroll>
          <div className="grid content-start gap-2">
            {plan ? (
              <>
                <p className="text-title font-strong">{plan.source.title}</p>
                <Checklist
                  skip="into"
                  plan={plan}
                  choose={(f, v) =>
                    asks.put(answer({ ...plan.ask, into: { kind: "auto" } }, f.key, v))
                  }
                />
                {plan.refusals.map((r) => (
                  <RefusalNote key={r.code} r={r} />
                ))}
                <Cli text={plan.cli} />
                <div className="flex justify-end gap-2">
                  <DialogClose {...framed}>Cancel</DialogClose>
                  <Button
                    kind="commit"
                    label="Open here"
                    refusal={plan.refusals[0]?.says ?? null}
                    onPress={() => (
                      desk.open(plan),
                      asks.drop(plan.source.key),
                      setCandidate(null),
                      setOpen(false)
                    )}
                  />
                </div>
              </>
            ) : (
              <Empty story="scope" exit="Pick a document on the left.">
                No document candidate.
              </Empty>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function Berth({
  doc,
  s,
  open,
  toggle,
}: {
  doc: OpenDoc;
  s: Session;
  open: boolean;
  toggle: () => void;
}) {
  const { world } = useDesk();
  const acq = acquisitionOf(world, doc.acquisition);
  return (
    <li className="of-berth" data-of-open={open || undefined}>
      <button type="button" className="of-berth-row" aria-expanded={open} onClick={toggle}>
        <span className="font-mono text-ink-2">{doc.active ? "▸" : "·"}</span>
        <span className="min-w-0 flex-1 truncate text-left">{doc.title}</span>
        <DocStateWord doc={doc} />
      </button>
      {open && (
        <div className="grid gap-2 px-2 pb-2">
          <p className="text-ink-2">
            {doc.active ? "in front" : "behind"} · {doc.window} · {doc.persistence}
            {doc.workshared && " · workshared"}
            {doc.upgradedFrom && (
              <span data-tone="caution"> · upgraded from {doc.upgradedFrom}, not saved</span>
            )}
          </p>
          {acq ? <AcquisitionBlock a={acq} /> : <HoldingsBlock doc={doc} />}
          <DocVerbs doc={doc} session={s} />
        </div>
      )}
    </li>
  );
}

function Bay({ s }: { s: Session }) {
  const { world } = useDesk();
  const docs = docsOf(world, s.key);
  const [open, setOpen] = useState<string | null>(null);
  const [verbs, setVerbs] = useState(false);
  const hurt = s.dialogs.length > 0;
  return (
    <section className="of-bay" data-ground="page" aria-label={sessionLabel(s)}>
      <header className="of-bay-head" data-damage={hurt ? "" : undefined}>
        <span className="of-bay-year text-head font-mono">{String(s.year).slice(2)}</span>
        <div className="min-w-0">
          <p className="truncate text-title font-strong">{sessionLabel(s)}</p>
          <p className="truncate">
            <Health s={s} />
          </p>
        </div>
      </header>
      <div className="of-bay-facts">
        <p>
          <SessionWords s={s} />
        </p>
        <p className="truncate font-mono text-ink-2" data-hint={s.worktree}>
          pid {s.pid} · up {s.startedAgo}
          {s.worktree && ` · ${s.worktree}`}
        </p>
      </div>
      {s.refusal && <RefusalNote r={s.refusal} />}
      {hurt && (
        <div className="px-2">
          <DialogBlock s={s} />
        </div>
      )}
      <p className="caps px-2 text-ink-2">
        berths · {s.custody === "foreign" ? "unread" : docs.length}
      </p>
      <Scroll className="min-h-0 flex-1">
        {s.custody === "foreign" ? (
          <p className="of-dashed px-2 text-ink-2">
            A foreign Revit’s documents cannot be listed from here.
          </p>
        ) : docs.length ? (
          <ul>
            {docs.map((d) => (
              <Berth
                key={d.openId}
                doc={d}
                s={s}
                open={open === d.openId}
                toggle={() => setOpen(open === d.openId ? null : d.openId)}
              />
            ))}
          </ul>
        ) : (
          <p className="px-2 text-ink-2">
            {s.health === "starting" ? "starting; nothing open yet" : "empty: nothing open"}
          </p>
        )}
      </Scroll>
      <footer className="of-bay-foot">
        <div className="flex flex-wrap gap-1">
          <OpenInto s={s} />
          <Button
            kind="quiet"
            label={verbs ? "hide session controls" : "session controls"}
            pressed={verbs}
            onPress={() => setVerbs(!verbs)}
          />
        </div>
        {verbs && <SessionVerbs s={s} />}
      </footer>
    </section>
  );
}

function Slips() {
  const { world } = useDesk();
  return (
    <section className="of-bay of-slips" aria-label="Empty slips">
      <header className="of-bay-facts">
        <p className="text-title font-strong">Empty slips</p>
        <p className="text-ink-2">
          Installed Revit years. Start one empty, or let an open start it.
        </p>
      </header>
      <ul className="grid gap-2 px-2">
        {INSTALLED.toReversed().map((year) => {
          const running = world.sessions.filter((s) => s.year === year);
          const waiting = world.sources.filter(
            (x) =>
              x.savedYear === year &&
              x.lastOpened &&
              !world.docs.some((d) => d.source === x.key && !d.acquisition),
          );
          return (
            <li key={year} className="of-slip">
              <span className="of-bay-year text-head font-mono text-ink-2">
                {String(year).slice(2)}
              </span>
              <div className="grid min-w-0 gap-1">
                <p className="text-ink-2">
                  {running.length ? `${running.length} running` : "none running"} · {waiting.length}{" "}
                  recent {waiting.length === 1 ? "file" : "files"} saved in {year}
                </p>
                <p className="text-ink-2">
                  {year === 2026
                    ? "private add-ins by default"
                    : "usual add-in folders (private unproven)"}
                </p>
                <div>
                  <StartRevit year={year} label={`Start Revit ${year}…`} />
                </div>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function EngineRoom() {
  const { world } = useDesk();
  const stuck = world.sessions.filter((s) => s.dialogs.length).length;
  const order = [...world.sessions].sort(
    (a, b) =>
      +(b.dialogs.length > 0) - +(a.dialogs.length > 0) ||
      +(a.custody === "foreign") - +(b.custody === "foreign"),
  );
  return (
    <>
      <header className="of-head">
        <span className="text-title font-strong">Revit engines</span>
        <FixtureMark />
        <span className="text-ink-2">
          {world.sessions.length} running · {world.docs.length} documents open
        </span>
        {stuck > 0 && (
          <span data-tone="alarm" className="font-strong">
            {stuck} waiting on you
          </span>
        )}
      </header>
      <div className="of-bays" data-scroll>
        {order.map((s) => (
          <Bay key={s.key} s={s} />
        ))}
        <Slips />
      </div>
      <LastReceipt />
    </>
  );
}

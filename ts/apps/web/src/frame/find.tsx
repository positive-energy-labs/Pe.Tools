import { browserAddress, useAddressVisit } from "#/route/address-transport";
import { canonicalRouteInput } from "@pe/agent-contracts";
import { useEffect, useState } from "react";
import { Button } from "@pe/kit/lang/button";
import { KeyHint } from "@pe/kit/lang/key-hint";
import { OutcomeLine } from "@pe/kit/lang/outcome";
import { TooltipHint } from "@pe/kit/lang/tooltip";
import { OpenControlScope } from "#/machine/context";
import { admittedDestination, locationLabel } from "#/navigation/model";
import { isUnseen } from "#/navigation/notice-feed";
import { useDestination } from "#/navigation/state";
import { useDeskDoor, useFace } from "#/shell/desk";
import { useShellLine, type ShellLine } from "#/shell/line-scope";
import { usePlaceVerbs } from "#/shell/kernel-scope";
import { groupedRuns, runTitle } from "#/shell/register";
import { recentRefusal, useDeskReadings, useRevitLaunch } from "./desk/model";
import { RowState, useOpenRegisterRow } from "./register-rows";
import { OneFind, type FindRow } from "./one-find";

export function RegisterFind() {
  const { state } = useShellLine();
  return (
    state.find && (
      <OpenControlScope>
        <Find request={state.find} />
      </OpenControlScope>
    )
  );
}

function Find({ request }: { request: NonNullable<ShellLine["state"]["find"]> }) {
  const line = useShellLine();
  const verbs = usePlaceVerbs(line.route);
  const [query, setQuery] = useState(request.text);
  const [select, setSelect] = useState(0);
  useEffect(() => {
    setQuery(request.text);
    setSelect((n) => n + 1);
  }, [request]);
  const go = useDestination();
  const visit = useAddressVisit();
  const face = useFace();
  const desk = useDeskDoor();
  const openRun = useOpenRegisterRow(line.closeFind);
  const { sessions, idle, recents } = useDeskReadings();
  const { run, outcome, say } = useRevitLaunch(sessions);
  const { href: here, origin, pathname, search, hash } = browserAddress();
  const text = query.trim();
  const link = !/\s/.test(text) && /^(\/|[a-z][a-z0-9+.-]*:\/\/)/i.test(text);
  const destination = link ? admittedDestination(text, origin) : null;
  const currentLink = pathname + search + hash;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(here);
      say({ kind: "receipt", label: "Copied this link" });
    } catch {
      say({ kind: "refused", label: "Use Ctrl+C to copy the selected link." });
    }
  };
  const opening = (change: () => void) => {
    line.closeFind();
    change();
  };
  const documents = line.allDocuments.filter(
    ({ key }) => line.allDocuments.filter((doc) => doc.key === key).length === 1,
  );
  const document = documents.find((doc) => doc.key === line.document?.key);
  const options: FindRow[] = [
    ...verbs.map(
      (verb): FindRow => ({
        key: `verb:${verb.id}`,
        group: "Actions",
        title: verb.label,
        words: "verb",
        near: 2,
        refusal: verb.refusal,
        open: () => opening(verb.open),
      }),
    ),
    ...(line.subject?.options.map(
      (option): FindRow => ({
        key: `subject:${option.id}`,
        group: "Subject",
        title: option.label,
        aside: line.subject?.chosen.includes(canonicalRouteInput(option.id)) ? "here" : undefined,
        words: line.subject?.noun,
        near: 2,
        open: () => opening(() => line.subject?.choose(option.id)),
      }),
    ) ?? []),
    ...line.places.map(
      ({ tab, name, context, unwritten }): FindRow => ({
        key: `place:${tab.id}`,
        group: "Places",
        title: name,
        sub: context,
        words: "place",
        aside: line.active === tab.id ? "here" : unwritten ? `${unwritten} not written` : undefined,
        near: line.active === tab.id ? 2 : line.document?.key === tab.document ? 1 : 0,
        open: () => line.select(tab),
      }),
    ),
    ...line.allTools.map(({ route, name, needs }): FindRow => {
      const doc = line.document;
      const fits =
        !doc || (needs !== "project" && needs !== "family") || doc.family === (needs === "family");
      return {
        key: `tool:${route}`,
        group: "Tools",
        title: name,
        words: "tool",
        near: fits && doc ? 1 : 0,
        sub: doc ? `Open on ${doc.title}` : null,
        refusal: fits ? null : `${name} needs a ${needs} document.`,
        open: () => line.openTool(route, doc?.key, undefined, "find"),
      };
    }),
    ...documents.map(
      (doc): FindRow => ({
        key: `document:${doc.key}`,
        group: "Documents",
        title: doc.title,
        aside: doc.here ? "here" : undefined,
        words: "document",
        near: doc.here ? 1 : 0,
        open: () => opening(() => line.chooseDocument(doc.key)),
      }),
    ),
    ...line.works.map(
      (work): FindRow => ({
        key: `work:${work.id}`,
        group: "Places",
        title: work.label,
        sub: work.context,
        words: "work",
        aside: work.staged ? `${work.staged} not written` : undefined,
        refusal: work.url ? null : (work.reason ?? "Work has no resume address"),
        open: () => {
          const url = work.url;
          if (url) opening(() => go(url, visit()));
        },
      }),
    ),
    ...groupedRuns(line.register ?? { rows: [] }).flatMap(({ group, rows }) =>
      rows.map(
        (row): FindRow => ({
          key: `run:${row.key}`,
          group: group === "waits" ? "Waiting on you" : "Pea",
          title: runTitle(row),
          sub: row.visibleDetail ?? row.says ?? row.where,
          mark: <RowState row={row} unread={!!line.register && isUnseen(line.register, row)} />,
          words: row.threadId ? "thread run" : "run",
          refusal: row.refusal,
          open: () => openRun(row),
        }),
      ),
    ),
    ...line.directory
      .filter((thread) => !line.register?.rows.some((row) => row.key === `thread:${thread.id}`))
      .map((thread): FindRow => {
        const url = thread.url;
        return {
          key: `thread:${thread.id}`,
          group: "Pea",
          title: thread.label,
          sub: thread.context,
          words: "thread",
          refusal: url ? null : (thread.reason ?? "This thread has no address"),
          open: () => {
            if (url) opening(() => go(url, visit()));
          },
        };
      }),
    ...line.revits.map(
      (revit): FindRow => ({
        key: `revit:${revit.id}`,
        group: "Desk and session",
        title: `Restart or stop ${revit.title}`,
        sub: "Manage this session on the desk",
        open: () => opening(() => desk?.reveal(revit.id)),
      }),
    ),
    {
      key: "desk",
      group: "Desk and session",
      title: "Desk",
      aside: "Ctrl+.",
      open: () => opening(() => desk?.toggle()),
    },
    {
      key: "tutorial",
      group: "Desk and session",
      title: "Tutorial",
      open: () => opening(() => void face.toggle("tutorial")),
    },
    ...idle.map(
      (year): FindRow => ({
        key: `start:${year}`,
        group: "Desk and session",
        title: `Start Revit ${year}`,
        open: () => run("start", year),
      }),
    ),
    ...recents.map(
      (recent): FindRow => ({
        key: `recent:${recent.path}`,
        group: "Documents",
        title: recent.title,
        sub: recent.path,
        words: "recent document",
        refusal: recentRefusal(recent),
        open: () => run("open", recent.lastYear, recent.selector),
      }),
    ),
  ];
  const held = destination === currentLink;
  const linkRow: FindRow = {
    key: "link",
    group: "Link",
    title: destination
      ? `${held ? "This Place" : "Open"} · ${locationLabel(new URL(destination, origin).pathname)}`
      : "This link does not open here",
    sub: destination ?? text,
    refusal: destination ? null : "Use a link to a page in this app.",
    open: () => (held ? void copy() : destination && opening(() => go(destination, visit()))),
  };
  return (
    // A light scrim, not `bg-scrim`: the find is a glance over the work, not a modal taking it away.
    <div
      className="absolute inset-0 z-modal flex items-start justify-center bg-[color-mix(in_srgb,var(--pe-scrim)_28%,transparent)] px-4"
      onPointerDown={(event) => event.target === event.currentTarget && line.closeFind()}
    >
      <section
        role="dialog"
        aria-modal
        aria-label="Find across the app"
        className="flex max-h-[calc(100%-3rem)] w-[min(40rem,100%)] flex-col overflow-hidden rounded-b-md bg-(--pe-page) p-1 shadow-modal"
      >
        {(outcome || !link) && (
          <div className="flex min-h-(--item-h) items-center gap-2 px-2 t-small text-ink-2">
            <TooltipHint content={here}>
              <code className="face-mono min-w-0 flex-1 truncate">{here}</code>
            </TooltipHint>
            {outcome ? (
              <OutcomeLine kind={outcome.kind} label={outcome.label} />
            ) : (
              <Button kind="quiet" label="Copy this Place's link" onClick={() => void copy()}>
                Copy link <KeyHint>Ctrl+L</KeyHint>
              </Button>
            )}
          </div>
        )}
        <OneFind
          label="Find across the app"
          placeholder="Find a Place, tool, document, thread, Revit view, or paste a link"
          target={document ?? null}
          rows={link ? [linkRow] : options}
          ranked={!link}
          show={select}
          query={query}
          onQuery={(value) => {
            setQuery(value);
            say(null);
          }}
          onEscape={line.closeFind}
          onDone={line.closeFind}
        />
      </section>
    </div>
  );
}

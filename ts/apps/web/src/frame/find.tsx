import { browserAddress, useAddressVisit } from "#/route/url";
import { canonicalRouteInput } from "@pe/host-contracts/agent";
import { useEffect, useState } from "react";
import { emptyListSearch, type ListSearch } from "@pe/host-contracts/agent/list-search";
import { Dialog, useHint } from "@pe/ui/overlay";
import { Button, OutcomeLine } from "@pe/ui/write";
import { OpenControlScope } from "#/machine/context";
import { admittedDestination, locationLabel } from "#/navigation/model";
import { isUnseen } from "#/navigation/notice-feed";
import { useDestination } from "#/navigation/state";
import { useDeskDoor, useFace } from "./desk";
import { useShellLine, type ShellLine } from "./line-scope";
import { groupedRuns, runTitle } from "./register";
import { recentRefusal, recentRevitTargets, useDeskReadings, useRevitLaunch } from "./desk/model";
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
  const [query, setQuery] = useState<ListSearch>(() => ({
    ...emptyListSearch(),
    keywords: request.text,
  }));
  const [select, setSelect] = useState(0);
  useEffect(() => {
    setQuery({ ...emptyListSearch(), keywords: request.text });
    setSelect((n) => n + 1);
  }, [request]);
  // The frame's find state owns open; the dialog opens on mount and its close (Escape, a press
  // outside) reports back. Chrome's first focus is the dialog's first control, so the box takes it.
  useEffect(() => {
    const dialog = document.getElementById(FIND) as HTMLDialogElement | null;
    if (!dialog?.open) dialog?.showModal();
    dialog?.querySelector<HTMLInputElement>("input[type=search]")?.focus();
  }, []);
  const go = useDestination();
  const visit = useAddressVisit();
  const face = useFace();
  const desk = useDeskDoor();
  const openRun = useOpenRegisterRow(line.closeFind);
  const { sessions, idle, recents, years } = useDeskReadings();
  const { start, open, outcome, say } = useRevitLaunch();
  const { href: here, origin, pathname, search, hash } = browserAddress();
  const text = query.keywords.trim();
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
  const current = documents.find((doc) => doc.key === line.document?.key);
  const options: FindRow[] = [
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
        open: () => start(year),
      }),
    ),
    ...recents.flatMap((recent): FindRow[] => {
      const row = {
        group: "Documents",
        words: "recent document",
        sub: recent.path,
      };
      const refusal = recentRefusal(recent);
      const targets = recentRevitTargets(recent, sessions, years);
      if (refusal || targets.length === 0)
        return [
          {
            ...row,
            key: `recent:${recent.path}`,
            title: recent.title,
            refusal: refusal ?? "No available Revit for this document",
            open: () => {},
          },
        ];
      return targets.map(({ into, label }) => ({
        ...row,
        key: `recent:${recent.path}:${JSON.stringify(into)}`,
        title: `${recent.title} · ${label}`,
        open: () => open(recent.selector, into),
      }));
    }),
  ];
  const held = destination === currentLink;
  const linkRow: FindRow = {
    key: "link",
    group: "Link",
    title: destination
      ? `${held ? "This Place" : "Open"} · ${locationLabel(new URL(destination, origin).pathname)}`
      : "This link does not open here",
    sub: destination ?? text,
    words: text,
    refusal: destination ? null : "Use a link to a page in this app.",
    open: () => (held ? void copy() : destination && opening(() => go(destination, visit()))),
  };
  const addressHint = useHint(here);
  const outcomeKind = outcome && (outcome.kind === "receipt" ? "ok" : outcome.kind);
  return (
    <Dialog id={FIND} heading="Find across the app" dismiss="any" onClose={line.closeFind}>
      {(outcome || !link) && (
        <div className="flex min-h-row min-w-0 items-center gap-2 text-ink-2">
          <span {...addressHint} className="min-w-0 flex-1 truncate font-mono">
            {here}
          </span>
          {outcome && outcomeKind ? (
            <OutcomeLine kind={outcomeKind} text={outcome.label} />
          ) : (
            <Button kind="quiet" label="Copy this Place's link" onPress={() => void copy()}>
              Copy link <kbd>Ctrl+L</kbd>
            </Button>
          )}
        </div>
      )}
      <div className="flex max-h-[60dvh] min-h-0 flex-col">
        <OneFind
          label="Find across the app"
          target={current ?? null}
          rows={link ? [linkRow] : options}
          show={select}
          query={query}
          onQuery={(value) => {
            setQuery(value);
            say(null);
          }}
          onEscape={line.closeFind}
          onDone={line.closeFind}
        />
      </div>
    </Dialog>
  );
}

const FIND = "pe-find";

import { canonicalRouteInput, placeCarry } from "@pe/agent-contracts";
import { useEffect, useState } from "react";
import { Button } from "@pe/kit/lang/button";
import { FindSheet } from "@pe/kit/lang/find-sheet";
import { KeyHint } from "@pe/kit/lang/key-hint";
import { OutcomeLine } from "@pe/kit/lang/outcome";
import { TooltipHint } from "@pe/kit/lang/tooltip";
import { OpenControlScope } from "#/machine/context";
import { admittedDestination, locationLabel } from "#/navigation/model";
import { isUnseen } from "#/navigation/notice-feed";
import { useDestination } from "#/navigation/state";
import { settingsDestination } from "#/machine/model";
import { useDeskDoor, useFace } from "#/shell/desk";
import { useShellLine, type ShellLine } from "#/shell/line-scope";
import { usePlaceVerbs } from "#/shell/kernel-scope";
import { groupedRuns, runTitle } from "#/shell/register";
import { recentRefusal, useDeskReadings, useRevitLaunch } from "./desk/model";
import { useOpenRegisterRow } from "./register-rows";

const groups = [
  "Link",
  "Waiting on you",
  "Subject",
  "Actions",
  "Places",
  "Tools",
  "Documents",
  "Pea",
  "Desk and session",
];
type FindRow = {
  key: string;
  group: string;
  title: string;
  sub?: string | null;
  aside?: string;
  words?: string;
  near?: number;
  refusal?: string | null;
  verb?: string;
  open(): void;
};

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
  const face = useFace();
  const desk = useDeskDoor();
  const openRun = useOpenRegisterRow(line.closeFind);
  const { sessions, idle, recents } = useDeskReadings();
  const { run, outcome, say } = useRevitLaunch(sessions);
  const here = window.location.href;
  const origin = window.location.origin;
  const text = query.trim();
  const link = !/\s/.test(text) && /^(\/|[a-z][a-z0-9+.-]*:\/\/)/i.test(text);
  const destination = link ? admittedDestination(text, origin) : null;
  const currentLink = window.location.pathname + window.location.search + window.location.hash;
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
        verb: "chooses",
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
        near:
          line.active === tab.id
            ? 2
            : line.document?.key === placeCarry(tab.route, tab.link).target
              ? 1
              : 0,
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
        open: () => line.openTool(route, doc?.key),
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
          if (url) opening(() => go(url));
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
          aside: line.register && isUnseen(line.register, row) ? "Unread" : row.verb,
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
            if (url) opening(() => go(url));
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
      key: "settings",
      group: "Desk and session",
      title: "Settings",
      open: () => opening(() => go(settingsDestination())),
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
        verb: "starts",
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
        verb: "reopens",
        open: () => run("open", recent.lastYear, recent.selector),
      }),
    ),
  ];
  const held = destination === currentLink;
  const rows: FindRow[] = link
    ? [
        {
          key: "link",
          group: "Link",
          title: destination
            ? `${held ? "This Place" : "Open"} · ${locationLabel(new URL(destination, origin).pathname)}`
            : "This link does not open here",
          sub: destination ?? text,
          refusal: destination ? null : "Use a link to a page in this app.",
          verb: held ? "copies" : "opens",
          open: () => (held ? void copy() : destination && opening(() => go(destination))),
        },
      ]
    : rank(options, text);
  return (
    <FindSheet
      label="Find across the app"
      query={query}
      select={select}
      placeholder="Find a Place, tool, document, thread, or paste a link"
      onQuery={(value) => {
        setQuery(value);
        say(null);
      }}
      hint={<KeyHint>Esc</KeyHint>}
      head={
        (outcome || !link) && (
          <div data-find-link="" className="t-small">
            <TooltipHint content={here}>
              <code className="face-mono">{here}</code>
            </TooltipHint>
            {outcome ? (
              <OutcomeLine kind={outcome.kind} label={outcome.label} />
            ) : (
              <Button kind="quiet" label="Copy this Place's link" onClick={() => void copy()}>
                Copy link <KeyHint>Ctrl+L</KeyHint>
              </Button>
            )}
          </div>
        )
      }
      items={rows}
      keyOf={(row) => row.key}
      labelOf={(row) => row.title}
      groupOf={(row) => (row.group === "Link" ? "" : row.group)}
      groupCap={text ? 8 : 5}
      row={(row) => ({
        label: row.title,
        sub: row.sub,
        lines: row.sub ? 2 : 1,
        active: row.aside === "here",
        refusal: row.refusal,
        verb: row.verb ?? "opens",
        meta: row.aside?.startsWith("Ctrl+") ? <KeyHint>{row.aside}</KeyHint> : row.aside,
      })}
      onPick={(row) => row.open()}
      onClose={line.closeFind}
      empty="Nothing to open"
      noMatch={`Nothing matches “${text}”`}
    />
  );
}

/** Require every query word. A title prefix leads, followed by word starts, then infixes. */
function rank(rows: FindRow[], text: string) {
  const query = text.toLowerCase().split(/\s+/).filter(Boolean);
  return rows
    .flatMap((row) => {
      const title = row.title.toLowerCase();
      const words = [title, row.sub, row.words, row.group].join(" ").toLowerCase();
      const scores = query.map((word) =>
        title.startsWith(word)
          ? 8
          : title.split(/\W+/).some((part) => part.startsWith(word))
            ? 6
            : words.split(/\W+/).some((part) => part.startsWith(word))
              ? 4
              : words.includes(word)
                ? 1
                : 0,
      );
      return scores.includes(0)
        ? []
        : [{ row, score: scores.reduce<number>((sum, score) => sum + score, 0) }];
    })
    .sort(
      (a, b) =>
        (query.length
          ? b.score - a.score
          : groups.indexOf(a.row.group) - groups.indexOf(b.row.group)) ||
        (b.row.near ?? 0) - (a.row.near ?? 0),
    )
    .map(({ row }) => row);
}

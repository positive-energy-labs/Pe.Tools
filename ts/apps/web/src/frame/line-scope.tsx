import { browserAddress, historyOf, captureVisit } from "#/route/url";
import { createContext, useContext, useEffect, useReducer, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { useRouter, useRouterState } from "@tanstack/react-router";
import {
  documentKeyCodec,
  openFenceSchema,
  navigationSnapshotSchema,
  routeOf,
  placePolicy,
  shellWorkSchema,
  oneName,
  type Place,
} from "@pe/agent-contracts";
import { routeManifest } from "@pe/agent-contracts/route-manifest";
import { move } from "@pe/kit/lang/pane";
import { activeOverlay } from "@pe/kit/lang/popover";
import { subjectPicker, subjectState, useSubjects } from "@pe/web-kernel/shell/subject";
import { inventoryOf, previousOf, useInventory } from "#/work/host-reading";
import { useEnvironmentAccess } from "#/host/environment-state";
import { noRevitConnection } from "#/machine/model";
import { useMachineSlice } from "#/machine/use-machine";
import { currentRegister, isUnseen, useShellCut } from "#/navigation/notice-feed";
import { rawQuery } from "#/route/url";
import { currentFixture } from "@pe/web-kernel/shell/fixture-name";
import { linkOf, useShellNavigation, type Landing } from "#/frame/navigation";
import { stagesOf, tabTitle } from "#/shell/places";
import { chordOf, line, lineMove, LINE_START, type LineChord, type LineEvent } from "./line";
import { sentenceOf, type SlotName } from "./sentence";

const manifestByKey = new Map<string, (typeof routeManifest)[number]>(
  routeManifest.map((entry) => [entry.key, entry]),
);

type ToolRow = {
  readonly route: NonNullable<ReturnType<typeof routeOf>>;
  readonly name: string;
  readonly needs: "nothing" | "project" | "document" | "family";
};

/** Static tool list from `@pe/agent-contracts/route-manifest` (never Route-Kernel declarations). */
const manifestTools: readonly ToolRow[] = routeManifest.flatMap((entry): ToolRow[] => {
  const route = routeOf(entry.key);
  return route &&
    placePolicy(route) !== "none" &&
    entry.listed !== false &&
    entry.exposure === "Main"
    ? [{ route, name: entry.title, needs: entry.needs }]
    : [];
});

const LineContext = createContext<ReturnType<typeof useLineValue> | null>(null);
export function useShellLine() {
  const line = useContext(LineContext);
  if (!line) throw Error("The sentence requires its line scope");
  return line;
}

export function ShellLineScope({ compact, children }: { compact: boolean; children: ReactNode }) {
  const value = useLineValue(compact);
  return <LineContext value={value}>{children}</LineContext>;
}

function useLineValue(compact: boolean) {
  const [state, send] = useReducer(line, LINE_START);
  const nav = useShellNavigation();
  const cut = useShellCut();
  const threads = cut?.Threads.outcome;
  const threadState =
    threads?.kind === "success" && typeof threads.value === "object" ? threads.value : null;
  const thread = threadState && "selected" in threadState ? threadState.selected : null;
  const directory =
    threadState && "directory" in threadState
      ? (navigationSnapshotSchema.shape.threads.safeParse(threadState.directory).data ?? [])
      : [];
  const router = useRouter();
  const location = useRouterState({ select: (s) => s.location });
  const { remote } = useEnvironmentAccess();
  const inventory = useInventory(remote);
  const noConnection = useMachineSlice(noRevitConnection);
  useSubjects();
  useEffect(() => send({ kind: "address" }), [location.href]);

  const route = nav?.route ?? null;
  const manifest = route ? (manifestByKey.get(route) ?? null) : null;
  const needs = manifest?.needs;
  const stages = route ? stagesOf(route) : [];
  const stage = rawQuery(router).get("stage") ?? stages[0]?.id;
  const subject = route ? subjectPicker(route) : null;
  const label = route ? subjectState(route, Object.fromEntries(rawQuery(router))).label : "";
  const sessions = inventoryOf(previousOf(inventory)?.sessions ?? []);
  const documents = sessions.flatMap((session) =>
    (session.openDocuments ?? []).flatMap((doc) => {
      const key = documentKeyCodec.safeParse(doc.key).data;
      return key
        ? [
            {
              key,
              fence: openFenceSchema.safeParse(doc.fence).data ?? null,
              title: doc.title,
              family: doc.isFamilyDocument,
              front: doc.isActive,
              session: session.sessionId,
            },
          ]
        : [];
    }),
  );
  const key = nav?.document.key;
  const picked = documents.find((doc) => doc.key === key);
  const choose = documents.filter(
    (doc) =>
      (needs !== "project" || !doc.family) &&
      documents.filter((other) => other.key === doc.key).length === 1,
  );
  const revits = sessions.map((session) => ({
    id: session.sessionId,
    year: session.year,
    title: session.year ? "Revit " + session.year : "Revit",
    label:
      session.sdkSessionId ?? (session.processId === null ? undefined : "pid " + session.processId),
    count: choose.filter((doc) => doc.session === session.sessionId).length,
  }));
  const ordered = [...choose].sort((a, b) => Number(b.key === key) - Number(a.key === key));
  const [pickerRevit, setPickerRevit] = useReducer(
    (_prior: string | null, next: string | null) => next,
    null,
  );

  const register = currentRegister(cut);
  const work = cut?.Work.outcome;
  const works =
    work?.kind === "success" ? (shellWorkSchema.safeParse(work.value).data?.works ?? []) : [];
  const workRow = works.find((row) => row.id === nav?.currentWork);
  const pea = register?.rows.find(
    (row) => thread != null && row.threadId === thread && row.key.startsWith("thread:"),
  );
  const damage = register?.rows.find(
    (row) => row.key.startsWith("machine:") && row.group === "failed",
  );
  const sentence = sentenceOf({
    document: nav?.document.closed
      ? { state: "lost", word: nav.document.title ?? "A closed document" }
      : picked && choose.some((doc) => doc.key === picked.key)
        ? {
            state: nav?.target ? "held" : "derived",
            word: picked.title,
            family: picked.family,
            revit:
              revits.length > 1
                ? (revits.find((revit) => revit.id === picked.session)?.title ?? null)
                : null,
          }
        : ordered.length || (picked && !ordered.length)
          ? { state: "must", word: "Choose a document" }
          : {
              state: "none",
              word:
                remote && nav?.document.busy && inventory.state !== "ready"
                  ? "Reading documents…"
                  : revits.length || !remote
                    ? "No document open"
                    : noConnection,
            },
    tool: manifest
      ? {
          name: manifest.title,
          page: stages.length > 1 ? (stages.find((item) => item.id === stage)?.word ?? null) : null,
          subject: subject
            ? {
                name: "subject",
                state: label ? "held" : "unset",
                word: label || "Which " + subject.noun + "?",
              }
            : null,
        }
      : null,
    open: ordered.length,
    unwritten: workRow?.staged ?? 0,
    damage:
      damage && register
        ? {
            name: "damage",
            word: damage.says ?? damage.what,
            row: damage,
            seen: !isUnseen(register, damage),
          }
        : null,
    pea:
      pea && register
        ? { name: "pea", word: pea.says ?? pea.what, row: pea, seen: !isUnseen(register, pea) }
        : null,
  });

  const allTools = manifestTools;
  const tools = allTools.filter(({ route }) => !nav?.tabs.some((tab) => tab.route === route));
  const places = [...(nav?.tabs ?? [])]
    .sort(
      (a, b) =>
        Number(b.id === nav?.active?.id) - Number(a.id === nav?.active?.id) ||
        b.at.localeCompare(a.at),
    )
    .map((tab) => {
      const stage = tab.fields.stage;
      const page = stagesOf(tab.route).find((item) => item.id === stage)?.word;
      const document = documents.find((item) => item.key === tab.document)?.title;
      return {
        tab,
        name: tabTitle(tab),
        context: [document, page].filter(Boolean).join(" · "),
        unwritten: works.find((item) => item.id === tab.work)?.staged ?? 0,
      };
    });
  const refusal = (slot: SlotName) =>
    slot === "subject" && !subject ? "The subject list is still opening" : null;
  const act = (event: LineEvent) => {
    const step = lineMove(state, event);
    if (step) void move(step.move, () => send(event));
    else send(event);
  };
  const openPicker = (slot: SlotName) => {
    setPickerRevit(null);
    act({ kind: "slot", slot, refusal: refusal(slot) });
  };
  const hasSubject = sentence.parts.some(
    (part) => part.kind === "slot" && part.slot.name === "subject",
  );
  /** One owner for the line's chords, whoever sends them: a key here, or the embedded conversation
   *  forwarding one it caught (frame/t3-embed.tsx). */
  const runChord = (chord: Exclude<LineChord, "desk">) => {
    if (chord === "link") {
      // A sendable link from the shown Place's stored fields; a page that is no Place is its address.
      const shown = nav?.tabs.find((tab) => tab.id === nav.active?.id);
      const link = shown && linkOf(shown);
      const url = link ? new URL(link, browserAddress().origin) : browserAddress();
      // A fixture window's link opens the same fixture, never the host.
      const fixture = currentFixture();
      if (link && fixture !== null) url.searchParams.set("fixture", fixture);
      const href = url.href;
      void navigator.clipboard?.writeText(href).catch(() => {});
      act({ kind: "find-open", text: href });
    } else if (chord === "find") act({ kind: state.find ? "find-close" : "find-open" });
    else if (chord === "subject" && hasSubject) openPicker("subject");
    else act({ kind: "find-open" });
  };
  useEffect(() => {
    const onChord = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const chord = chordOf(event);
      if (!chord || chord === "desk") return;
      event.preventDefault();
      event.stopPropagation();
      runChord(chord);
    };
    const onEscape = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== "Escape") return;
      if (state.picker || !state.find || activeOverlay()) return;
      event.preventDefault();
      event.stopPropagation();
      act({ kind: "escape" });
    };
    window.addEventListener("keydown", onChord, true);
    window.addEventListener("keydown", onEscape, false);
    return () => {
      window.removeEventListener("keydown", onChord, true);
      window.removeEventListener("keydown", onEscape, false);
    };
  });
  /** Open a Place as one move. It plays in the shell commit that draws the verb's landing, and the
   *  line's own reset (the find closes) is flushed before that commit paints. */
  const arrive = (verb: () => Promise<Landing> | undefined) =>
    void move("open", async () => {
      const landing = (await verb()) ?? { kind: "stayed" as const, reason: "refused" as const };
      flushSync(() => send({ kind: "address" }));
      return landing;
    });
  return {
    state,
    route,
    register,
    works,
    directory,
    allTools,
    document: picked,
    allDocuments: documents.map((doc) => ({ ...doc, here: doc.key === key })),
    closeFind: () => act({ kind: "find-close" }),
    chord: runChord,
    sentence,
    places,
    tools,
    bound:
      nav?.document.bound && picked && ordered.some((doc) => doc.key === picked.key)
        ? picked
        : null,
    documents: ordered
      .filter((doc) => !pickerRevit || doc.session === pickerRevit)
      .map((doc) => {
        const revit = revits.find((revit) => revit.id === doc.session);
        return {
          ...doc,
          here: doc.key === key,
          revit: revit?.title,
          sessionLabel: revit?.label,
        };
      }),
    revits,
    subject,
    stages,
    stage,
    active: nav?.active?.id,
    press: openPicker,
    close: (slot: SlotName) => send({ kind: "close", slot }),
    step: (back: boolean) => {
      const walk = sentence.parts.flatMap((part) =>
        part.kind === "slot" && !(compact && part.shed) ? [part.slot.name] : [],
      );
      const at = state.picker ? walk.indexOf(state.picker) : -1;
      const next = at < 0 ? undefined : walk[at + (back ? -1 : 1)];
      if (!next || refusal(next)) return false;
      setPickerRevit(null);
      send({ kind: "walk", slot: next });
      return true;
    },
    chooseDocument: (key: string) => void nav?.retarget(captureVisit(historyOf(router)), null, key),
    documentsIn: (session: string) => {
      setPickerRevit(session);
      send({ kind: "walk", slot: "document" });
    },
    /** The person's stage pick: a field move on the shown Place. */
    chooseStage: (id: string) => void nav?.patch({ stage: id }),
    select: (tab: Place) => {
      const visit = captureVisit(historyOf(router));
      return arrive(() => nav?.select(visit, tab));
    },
    closePlace: (tab: Place) => nav?.close(tab),
    /** Move a Place onto another open document; the fields that document owned reset. */
    duplicate: () => void nav?.duplicate(captureVisit(historyOf(router))),
    canDuplicate: nav?.canDuplicate,
    /** Open a tool, on a document when it names one; a Page names its slug as the subject. */
    openTool: (
      route: NonNullable<ReturnType<typeof routeOf>>,
      target?: string,
      page?: string,
      source: "plus" | "picker" | "find" = "picker",
    ) => {
      const needs = allTools.find((tool) => tool.route === route)?.needs;
      const binding =
        page || needs === "project"
          ? { target: target ?? (source === "plus" || page ? undefined : picked?.key) }
          : {};
      const visit = captureVisit(historyOf(router));
      return arrive(() =>
        page
          ? nav?.open(visit, "page", { page: oneName(page) }, binding, source)
          : nav?.open(visit, route, undefined, binding, source),
      );
    },
  };
}

export type ShellLine = ReturnType<typeof useShellLine>;

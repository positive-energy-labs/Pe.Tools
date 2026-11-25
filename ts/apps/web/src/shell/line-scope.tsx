import { createContext, useContext, useEffect, useReducer, type ReactNode } from "react";
import { useRouter, useRouterState } from "@tanstack/react-router";
import {
  documentKeyCodec,
  placeCarry,
  routeOf,
  shellWorkSchema,
  type ThreadTab,
} from "@pe/agent-contracts";
import { move } from "@pe/kit/lang/move";
import { subjectPicker, subjectState, useSubjects } from "@pe/web-kernel/shell/subject";
import { inventoryOf, previousOf, useInventory } from "#/host/resource-state";
import { useEnvironmentAccess } from "#/host/environment-state";
import { currentRegister, isUnseen } from "#/navigation/notice-feed";
import { publicRoutes } from "#/route/route-discovery";
import { rawQuery } from "#/route/url";
import { useShellNavigation } from "./places-navigation";
import { useKernelFrame } from "./kernel-scope";
import { line, LINE_START } from "./line";
import { sentenceOf, type SlotName } from "./sentence";
import { admittedRouterAddress } from "./typed-address";
import { stagesOf, tabTitle } from "./places";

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
  const cut = useKernelFrame()?.snapshot.cut ?? null;
  const router = useRouter();
  const location = useRouterState({ select: (s) => s.location });
  const { remote } = useEnvironmentAccess();
  const inventory = useInventory(remote);
  useSubjects();
  useEffect(() => send({ kind: "address" }), [location.href]);

  const route = nav?.route ?? null;
  const spec = route ? publicRoutes.typed(route)?.spec : null;
  const decl = route ? publicRoutes.declaration(route) : null;
  const needs = spec?.optionalTarget ?? spec?.needs;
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
      ((needs !== "project" && needs !== "family") || doc.family === (needs === "family")) &&
      documents.filter((other) => other.key === doc.key).length === 1,
  );
  const revits = sessions.map((session) => ({
    id: session.sessionId,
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
    (row) => row.threadId === location.search.thread && row.key.startsWith("thread:"),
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
                    : "No Revit is running",
            },
    tool: decl
      ? {
          name: decl.name,
          page: stages.length > 1 ? (stages.find((item) => item.id === stage)?.word ?? null) : null,
          subject: decl.subject
            ? {
                name: "subject",
                state: label ? "held" : "unset",
                word: label || "Which " + decl.subject.noun + "?",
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

  const tools = publicRoutes.entries().flatMap(({ manifest }) => {
    const route = routeOf(manifest.key);
    return route &&
      route !== "chat" &&
      route !== "home" &&
      manifest.directory?.listed !== false &&
      !nav?.tabs.some((tab) => tab.route === route)
      ? [{ route, name: manifest.name }]
      : [];
  });
  const places = [...(nav?.tabs ?? [])]
    .sort(
      (a, b) =>
        Number(b.id === nav?.active?.id) - Number(a.id === nav?.active?.id) ||
        b.at.localeCompare(a.at),
    )
    .map((tab) => {
      const binding = placeCarry(tab.route, tab.link);
      const stage = new URL(tab.link, "http://place.invalid").searchParams.get("stage");
      const page = stagesOf(tab.route).find((item) => item.id === stage)?.word;
      const document = documents.find((item) => item.key === binding.target)?.title;
      return {
        tab,
        name: tabTitle(tab),
        context: [document, page].filter(Boolean).join(" · "),
        unwritten: works.find((item) => item.id === binding.work)?.staged ?? 0,
      };
    });
  const refusal = (slot: SlotName) =>
    slot === "subject" && !subject ? "The subject list is still opening" : null;
  const openPicker = (slot: SlotName) => {
    setPickerRevit(null);
    send({ kind: "slot", slot, refusal: refusal(slot) });
  };
  const hasSubject = sentence.parts.some(
    (part) => part.kind === "slot" && part.slot.name === "subject",
  );
  useEffect(() => {
    if (!hasSubject) return;
    const onKey = (event: KeyboardEvent) => {
      if (
        event.key.toLowerCase() !== "k" ||
        !(event.ctrlKey || event.metaKey) ||
        event.altKey ||
        event.shiftKey ||
        event.defaultPrevented
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      send({
        kind: "slot",
        slot: "subject",
        refusal: subject ? null : "The subject list is still opening",
      });
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [hasSubject, subject]);
  return {
    state,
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
    chooseDocument: (key: string) => void nav?.retarget(null, key),
    documentsIn: (session: string) => {
      setPickerRevit(session);
      send({ kind: "walk", slot: "document" });
    },
    chooseStage: (id: string) => {
      const address = admittedRouterAddress(router.history);
      const search = address.read();
      search.set("stage", id);
      address.write(search, "push");
    },
    select: (tab: ThreadTab) => move("open", () => void nav?.select(tab), { settle: true }),
    closePlace: (tab: ThreadTab) => void nav?.close(tab),
    duplicate: () => void nav?.duplicate(),
    openTool: (route: NonNullable<ReturnType<typeof routeOf>>) =>
      move("open", () => void nav?.open(route), { settle: true }),
  };
}

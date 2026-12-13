/**
 * The prototype's simulated host: one fixture world every variant reads, and the commands that
 * change it. Each command answers one outcome and writes one receipt carrying the equivalent
 * `pe-revit` line, so every variant shows the same consequence under the same light.
 */
import { createContext, use, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Outcome } from "@pe/ui/write";
import { WORLD } from "./fixtures/world.ts";
import {
  sessionLabel,
  type By,
  type Holdings,
  type OpenDoc,
  type OpenAsk,
  type OpenPlan,
  type Receipt,
  type Session,
  type World,
  type Year,
} from "./model.ts";

export type SaveTo =
  | { kind: "self" }
  | { kind: "save-as"; out: string; worksets?: "preserve" | "strip" }
  | { kind: "central"; comment: string; release: "none" | "all" };

export interface Desk {
  readonly world: World;
  open(plan: OpenPlan, by?: By): Outcome;
  focus(openId: string): Outcome;
  inspect(openId: string): Outcome;
  save(openId: string, to: SaveTo): Outcome;
  reload(openId: string): Outcome;
  close(openId: string, unsaved: "keep" | "discard", release?: "none" | "all"): Outcome;
  start(
    year: Year,
    posture: "foreground" | "background",
    addins: "private" | "all",
    name: string,
  ): Outcome;
  stop(session: string, unsaved: "keep" | "discard"): Outcome;
  reset(session: string, unsaved: "keep" | "discard"): Outcome;
  hr(session: string, restart: boolean): Outcome;
  press(session: string, dialog: string, button: string | null): Outcome;
  handover(acquisition: string): Outcome;
  cleanup(acquisition: string, unsaved: "keep" | "discard"): Outcome;
  restore(): void;
}

const DeskContext = createContext<Desk | null>(null);
export const useDesk = () => use(DeskContext)!;

const arg = (s: Session) => (s.name ? `--id ${s.name}` : `--pid ${s.pid}`);
const clock = () => new Date().toTimeString().slice(0, 8);

function holdingsOf(doc: OpenDoc): Holdings {
  return doc.workshared
    ? {
        readAgo: "just now",
        unsavedChanges: doc.modified ? 9 : 0,
        savedNotSynced: doc.persistence === "detached" ? null : doc.modified,
        borrowed: doc.persistence === "detached" ? 0 : 12,
        worksets: doc.persistence === "detached" ? [] : ["M-Piping L1"],
        centralChanges: doc.persistence === "detached" ? null : 31,
        requesters: [],
      }
    : {
        readAgo: "just now",
        unsavedChanges: doc.modified ? 3 : 0,
        savedNotSynced: null,
        borrowed: null,
        worksets: [],
        centralChanges: null,
        requesters: [],
      };
}

export function DeskProvider({ children }: { children: ReactNode }) {
  const [world, setWorld] = useState<World>(WORLD);
  const live = useRef(world);
  live.current = world;
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  useEffect(() => () => timers.current.forEach(clearTimeout), []);

  const desk = useMemo<Desk>(() => {
    const commit = (next: Partial<World>, r: Omit<Receipt, "n" | "at">): Outcome => {
      const w = live.current;
      const receipt: Receipt = { ...r, n: (w.tape[0]?.n ?? 0) + 1, at: clock() };
      live.current = { ...w, ...next, tape: [receipt, ...w.tape] };
      setWorld(live.current);
      return { kind: r.kind, text: r.text, detail: r.detail, by: r.by === "pea" ? "pea" : "human" };
    };
    const refuse = (by: By, cli: string, code: string, text: string, detail?: string) =>
      commit(
        {},
        { by, cli, kind: "refused", text, detail: `${code}${detail ? `\n${detail}` : ""}` },
      );
    const settle = (session: string) => {
      const t = setTimeout(() => {
        timers.current.delete(t);
        live.current = {
          ...live.current,
          sessions: live.current.sessions.map((s) =>
            s.key === session && s.health === "starting" ? { ...s, health: "idle" } : s,
          ),
        };
        setWorld(live.current);
      }, 1600);
      timers.current.add(t);
    };
    const doc = (openId: string) => live.current.docs.find((d) => d.openId === openId)!;
    const session = (key: string) => live.current.sessions.find((s) => s.key === key)!;
    const patchDoc = (openId: string, over: Partial<OpenDoc>) =>
      live.current.docs.map((d) => (d.openId === openId ? { ...d, ...over } : d));
    const patchSession = (key: string, over: Partial<Session>) =>
      live.current.sessions.map((s) => (s.key === key ? { ...s, ...over } : s));
    const adopt = (s: Session): Partial<Session> =>
      s.custody === "observed"
        ? { custody: "controlled", name: `revit-${String(s.year).slice(2)}-${s.pid}` }
        : {};
    const newSession = (
      year: Year,
      posture: Session["posture"],
      addins: Session["addins"],
      name: string,
      owner: By,
    ): Session => ({
      key: `s-${name}-${live.current.tape.length}`,
      name,
      year,
      pid: 31000 + live.current.tape.length * 37,
      startedAgo: "just now",
      custody: "controlled",
      refusal: null,
      owner,
      posture,
      payload: "installed",
      addins,
      reload: "none",
      health: "starting",
      op: null,
      dialogs: [],
    });

    const api: Desk = {
      get world() {
        return live.current;
      },
      restore: () => ((live.current = WORLD), setWorld(WORLD)),

      open(plan, by = "you") {
        const w = live.current;
        if (plan.refusals[0])
          return refuse(
            by,
            plan.cli,
            plan.refusals[0].code,
            plan.refusals[0].says,
            plan.refusals[0].detail,
          );
        if (plan.already) return api.focus(plan.already.doc.openId);
        if (plan.target.kind === "none")
          return refuse(by, plan.cli, "session.none", "No Revit chosen.");
        const { source, ask } = plan;
        let sessions = w.sessions;
        let target: Session;
        if (plan.target.kind === "start") {
          const f = (k: string) => plan.facets.find((x) => x.key === k)!.value;
          target = newSession(
            plan.target.year,
            f("posture") as Session["posture"],
            f("addins") as Session["addins"],
            `${by === "pea" ? "pea" : "you"}-${String(plan.target.year).slice(2)}${f("posture") === "background" ? "-bg" : ""}`,
            by,
          );
          sessions = [...sessions, target];
          settle(target.key);
        } else {
          target = plan.target.session;
          sessions = sessions.map((s) => (s.key === target.key ? { ...s, ...adopt(s) } : s));
        }
        const detached = plan.facets.find((f) => f.key === "detach")?.value === "detach";
        const upgraded = !!(source.savedYear && target.year > source.savedYear);
        const opened: OpenDoc = {
          openId: `${target.pid}-${source.key}`,
          session: target.key,
          source: source.key,
          title:
            source.origin === "template"
              ? `${source.ext === "rft" ? "Family" : "Project"}1 (from ${source.title})`
              : source.title,
          persistence:
            source.origin === "template"
              ? "new"
              : detached
                ? "detached"
                : source.origin === "cloud"
                  ? "cloud"
                  : "local",
          workshared: source.workshared,
          active: true,
          window:
            target.posture === "background" || ask.window === "headless" ? "headless" : "windowed",
          modified: source.origin === "template" || (ask.unsynced === "keep" && !!source.unsynced),
          holdings: null,
          upgradedFrom: upgraded ? (source.savedYear as Year) : undefined,
        };
        // Pea never opens the person's file: it opens its own detached work copy, as an acquisition.
        const acq =
          by === "pea" && source.origin !== "template"
            ? `acq-${(w.tape.length + 4096).toString(16)}`
            : null;
        const root = "C:\\Users\\dana\\AppData\\Local\\pe-revit\\acquisitions";
        const acquisitions = acq
          ? [
              ...w.acquisitions,
              {
                id: acq,
                source: source.key,
                openId: opened.openId,
                session: target.key,
                task: "Opened from the manifest",
                baseline: `${root}\\${acq}\\baseline\\${source.title}.rvt`,
                work: `${root}\\${acq}\\work\\${source.title}.rvt`,
                changes: 0,
                state: "working" as const,
                handover: null,
              },
            ]
          : w.acquisitions;
        if (acq)
          Object.assign(opened, {
            acquisition: acq,
            persistence: "detached",
            title: `${source.title} (Pea’s copy)`,
          });
        const docs = [
          ...w.docs.map((d) => (d.session === target.key ? { ...d, active: false } : d)),
          opened,
        ];
        const sources =
          ask.unsynced === "discard"
            ? w.sources.map((s) => (s.key === source.key ? { ...s, unsynced: undefined } : s))
            : w.sources;
        const notes = [
          upgraded ? `upgraded from ${source.savedYear} in memory, nothing saved` : "",
          detached ? "detached, worksets preserved" : "",
          ask.unsynced === "discard" && source.unsynced
            ? `${source.unsynced.changes} unsynced changes discarded`
            : "",
          ask.links === "allow"
            ? `${source.links?.filter((l) => l.missing).length ?? 0} links missing, reported`
            : "",
          plan.target.kind === "reuse" && plan.target.session.custody === "observed"
            ? `adopted pid ${target.pid}`
            : "",
        ].filter(Boolean);
        return commit(
          { sessions, docs, sources, acquisitions },
          {
            by,
            cli: plan.cli,
            kind: "ok",
            text: `${acq ? `Pea opened its own copy (${acq}): ` : ""}Opened ${opened.title} in ${plan.target.kind === "start" ? `a new Revit ${target.year}` : sessionLabel(target)}${notes.length ? ` (${notes.join("; ")})` : ""}.`,
          },
        );
      },

      focus(openId) {
        const d = doc(openId);
        const s = session(d.session);
        const docs = live.current.docs.map((x) =>
          x.session === d.session ? { ...x, active: x.openId === openId } : x,
        );
        return commit(
          { docs },
          {
            by: "you",
            cli: `pe-revit doc focus ${arg(s)} --doc ${openId}`,
            kind: "ok",
            text: `${d.title} is in front in ${sessionLabel(s)}.`,
          },
        );
      },

      inspect(openId) {
        const d = doc(openId);
        const s = session(d.session);
        return commit(
          { docs: patchDoc(openId, { holdings: holdingsOf(d) }) },
          {
            by: "you",
            cli: `pe-revit doc list ${arg(s)} --holdings --doc ${openId}`,
            kind: "ok",
            text: `Read holdings of ${d.title}.`,
          },
        );
      },

      save(openId, to) {
        const d = doc(openId);
        const s = session(d.session);
        const base = `pe-revit doc save ${arg(s)} --doc ${openId}`;
        if (to.kind === "central") {
          const cli = `${base} --central${to.comment ? ` --comment "${to.comment}"` : ""} --release ${to.release}`;
          if (!d.workshared || d.persistence === "detached")
            return refuse(
              "you",
              cli,
              "doc.not-central",
              `${d.title} has no central to synchronize with.`,
            );
          const h = d.holdings ?? holdingsOf(d);
          return commit(
            {
              docs: patchDoc(openId, {
                modified: false,
                holdings: {
                  ...h,
                  readAgo: "just now",
                  unsavedChanges: 0,
                  savedNotSynced: false,
                  centralChanges: 0,
                  ...(to.release === "all" ? { borrowed: 0, worksets: [], requesters: [] } : {}),
                },
              }),
              sessions: patchSession(s.key, adopt(s)),
            },
            {
              by: "you",
              cli,
              kind: "ok",
              text: `Synchronized ${d.title} with central${to.release === "all" ? " and released everything it held" : ", keeping its borrowed elements"}.`,
            },
          );
        }
        if (to.kind === "save-as") {
          const cli = `${base} --out "${to.out}"${to.worksets ? ` --worksets ${to.worksets}` : ""}`;
          if (!to.out.trim())
            return refuse("you", cli, "doc.out-required", "Save As needs a new file path.");
          return commit(
            {
              docs: patchDoc(openId, {
                modified: false,
                title: to.out
                  .split("\\")
                  .pop()!
                  .replace(/\.r..$/, ""),
                persistence:
                  to.worksets === "strip" ? "local" : d.workshared ? "detached" : "local",
                workshared: to.worksets === "strip" ? false : d.workshared,
                holdings: null,
              }),
            },
            {
              by: "you",
              cli,
              kind: "ok",
              text: `Saved as ${to.out}. The open document now lives there; the old file keeps its last save.`,
            },
          );
        }
        if (d.persistence === "new")
          return refuse(
            "you",
            base,
            "doc.never-saved",
            `${d.title} has never been saved. Use Save As.`,
          );
        const h = d.holdings;
        return commit(
          {
            docs: patchDoc(openId, {
              modified: false,
              holdings: h
                ? {
                    ...h,
                    unsavedChanges: 0,
                    savedNotSynced: d.workshared ? true : h.savedNotSynced,
                  }
                : null,
            }),
            sessions: patchSession(s.key, adopt(s)),
          },
          {
            by: "you",
            cli: base,
            kind: "ok",
            text:
              d.persistence === "cloud"
                ? `Saved ${d.title} to this machine’s copy. Only a sync reaches the cloud.`
                : `Saved ${d.title}.`,
          },
        );
      },

      reload(openId) {
        const d = doc(openId);
        const s = session(d.session);
        const cli = `pe-revit doc open --reload ${arg(s)} --doc ${openId}`;
        if (!d.workshared || d.persistence === "detached")
          return refuse("you", cli, "doc.not-central", `${d.title} has no central to reload from.`);
        return commit(
          {
            docs: patchDoc(openId, {
              holdings: d.holdings
                ? { ...d.holdings, centralChanges: 0, readAgo: "just now" }
                : null,
            }),
          },
          {
            by: "you",
            cli,
            kind: "ok",
            text: `Reloaded the latest central changes into ${d.title}.`,
          },
        );
      },

      close(openId, unsaved, release) {
        const d = doc(openId);
        const s = session(d.session);
        const cli = `pe-revit doc close ${arg(s)} --doc ${openId} --unsaved ${unsaved}${release ? ` --release ${release}` : ""}`;
        if (unsaved === "keep" && d.modified && d.persistence === "new")
          return refuse(
            "you",
            cli,
            "doc.unsaveable",
            `${d.title} has never been saved, so keep cannot save it. Save As first, or discard.`,
          );
        return commit(
          {
            docs: live.current.docs.filter((x) => x.openId !== openId),
            sessions: patchSession(s.key, adopt(s)),
          },
          {
            by: "you",
            cli,
            kind: "ok",
            text: `Closed ${d.title}${d.modified ? (unsaved === "keep" ? ", saved first" : ", unsaved changes discarded") : ""}.`,
          },
        );
      },

      start(year, posture, addins, name) {
        const cli = `pe-revit session start --installed --year ${String(year).slice(2)} --id ${name}${posture === "background" ? " --background" : ""}${addins === "all" && year === 2026 ? " --all-addins" : ""}`;
        const clash = live.current.sessions.find((s) => s.name === name);
        if (clash)
          return refuse(
            "you",
            cli,
            "session.id-taken",
            `A Revit named ${name} is already running.`,
          );
        const s = newSession(year, posture, addins, name, "you");
        settle(s.key);
        return commit(
          { sessions: [...live.current.sessions, s] },
          { by: "you", cli, kind: "ok", text: `Started Revit ${year} as ${name}.` },
        );
      },

      stop(key, unsaved) {
        const s = session(key);
        const cli = `pe-revit session stop ${arg(s)} --unsaved ${unsaved}`;
        if (s.custody === "foreign")
          return refuse("you", cli, s.refusal!.code, s.refusal!.says, s.refusal!.detail);
        const acquired = live.current.acquisitions.filter(
          (a) => a.session === key && a.state !== "released",
        );
        return commit(
          {
            sessions: live.current.sessions.filter((x) => x.key !== key),
            docs: live.current.docs.filter((d) => d.session !== key),
            acquisitions: live.current.acquisitions.map((a) =>
              a.session === key ? { ...a, openId: null } : a,
            ),
          },
          {
            by: "you",
            cli,
            kind: "ok",
            text: `Stopped ${sessionLabel(s)}${acquired.length ? `; ${acquired.length} of Pea’s copies stay on disk` : ""}.`,
          },
        );
      },

      reset(key, unsaved) {
        const s = session(key);
        const cli = `pe-revit session reset ${arg(s)} --unsaved ${unsaved}`;
        if (s.custody === "foreign")
          return refuse("you", cli, s.refusal!.code, s.refusal!.says, s.refusal!.detail);
        const stuck = s.dialogs.find((d) => !d.receiver);
        if (stuck)
          return refuse(
            "you",
            cli,
            "session.dialog-unreachable",
            `“${stuck.title}” appeared before the SDK loaded, so reset cannot dismiss it. Answer it in Revit.`,
          );
        const open = live.current.docs.filter((d) => d.session === key && d.modified);
        if (unsaved === "keep" && open.length)
          return commit(
            { sessions: patchSession(key, { dialogs: [], health: "idle", op: null, ...adopt(s) }) },
            {
              by: "you",
              cli,
              kind: "refused",
              text: `Dismissed the dialogs, but ${open.length} unsaved document${open.length > 1 ? "s" : ""} stayed open. Save and close them, or reset with discard.`,
              detail: `session.reset-unsaved-open\n${open.map((d) => `${d.title} (${d.openId})`).join("\n")}`,
            },
          );
        return commit(
          {
            sessions: patchSession(key, { dialogs: [], health: "idle", op: null, ...adopt(s) }),
            docs: live.current.docs.filter((d) => d.session !== key),
          },
          {
            by: "you",
            cli,
            kind: "ok",
            text: `Reset ${sessionLabel(s)}: dialogs dismissed, operations cancelled, documents closed.`,
          },
        );
      },

      hr(key, restart) {
        const s = session(key);
        const cli = `pe-revit hr ${arg(s)}${restart ? " --restart" : ""}`;
        if (s.reload !== "hot" && !restart)
          return refuse(
            "you",
            cli,
            "session.no-hot-reload",
            "An installed Revit has no hot reload.",
          );
        if (s.health === "boot-blocked")
          return refuse(
            "you",
            cli,
            "session.boot-blocked",
            `${sessionLabel(s)} has not finished starting.`,
          );
        return commit(
          {},
          {
            by: "you",
            cli,
            kind: "ok",
            text: restart
              ? `Restarted ${sessionLabel(s)} on a fresh build and reopened its documents.`
              : `Hot-applied the checkout’s changes to ${sessionLabel(s)}.`,
          },
        );
      },

      press(key, dialogId, button) {
        const s = session(key);
        const d = s.dialogs.find((x) => x.id === dialogId)!;
        const cli = `pe-revit session dialogs ${arg(s)} ${button ? `--press "${button}"` : `--dismiss ${dialogId}`} --lease <seat> --expect-dialog ${dialogId}`;
        if (!d.receiver)
          return refuse(
            "you",
            cli,
            "session.dialog-unreachable",
            `“${d.title}” appeared before the SDK loaded, so nothing can press it from here. Answer it in Revit.`,
            "No in-process receiver: pre-load trust prompts are answered by a person.",
          );
        const left = s.dialogs.filter((x) => x.id !== dialogId);
        return commit(
          {
            sessions: patchSession(key, {
              dialogs: left,
              health: left.length ? s.health : "idle",
              ...adopt(s),
            }),
          },
          {
            by: "you",
            cli,
            kind: "ok",
            text: `${button ? `Pressed “${button}”` : `Dismissed “${d.title}”`} in ${sessionLabel(s)} without bringing Revit forward.`,
          },
        );
      },

      handover(id) {
        const a = live.current.acquisitions.find((x) => x.id === id)!;
        const result = a.work.replace("\\work\\", "\\result\\");
        return commit(
          {
            acquisitions: live.current.acquisitions.map((x) =>
              x.id === id
                ? {
                    ...x,
                    state: "handed-over",
                    handover: {
                      result,
                      added: 2,
                      modified: a.changes - 2,
                      deleted: 0,
                      uncompared: [],
                    },
                  }
                : x,
            ),
            docs: a.openId ? patchDoc(a.openId, { modified: false }) : live.current.docs,
          },
          {
            by: "you",
            cli: `pe-revit acquisition handover ${id}`,
            kind: "ok",
            text: `Handed over ${id}: result saved beside its baseline with a diff plan. Nothing was merged or synced.`,
          },
        );
      },

      cleanup(id, unsaved) {
        const a = live.current.acquisitions.find((x) => x.id === id)!;
        const cli = `pe-revit acquisition cleanup ${id} --unsaved ${unsaved}`;
        const d = a.openId ? live.current.docs.find((x) => x.openId === a.openId) : undefined;
        if (unsaved === "keep" && d?.modified)
          return refuse(
            "you",
            cli,
            "acquisition.unhanded-changes",
            `${a.changes} changes in this copy were never handed over. Hand over first, or discard them.`,
          );
        const docs = live.current.docs.filter((x) => x.openId !== a.openId);
        const empty = !docs.some((x) => x.session === a.session);
        const s = session(a.session);
        return commit(
          {
            docs,
            acquisitions: live.current.acquisitions.filter((x) => x.id !== id),
            sessions:
              empty && s?.owner === "pea"
                ? live.current.sessions.filter((x) => x.key !== a.session)
                : live.current.sessions,
          },
          {
            by: "you",
            cli,
            kind: "ok",
            text: `Released ${id}: copy closed and temporary files removed${a.handover ? "; the handover result and diff are kept" : ""}${empty && s?.owner === "pea" ? `; ${sessionLabel(s)} stopped, nothing else was open there` : ""}.`,
          },
        );
      },
    };
    return api;
  }, []);

  // `world` is read through the getter so commands always see the latest; this object re-renders readers.
  const value = useMemo(
    () => Object.create(desk, { world: { value: world } }) as Desk,
    [desk, world],
  );
  return <DeskContext value={value}>{children}</DeskContext>;
}

/** The asks a person is composing, one per source, kept while they look elsewhere. */
export function useAsks() {
  const [asks, setAsks] = useState<Readonly<Record<string, OpenAsk>>>({});
  return {
    of: (source: string): OpenAsk => asks[source] ?? { source, into: { kind: "auto" } },
    put: (next: OpenAsk) => setAsks((all) => ({ ...all, [next.source]: next })),
    drop: (source: string) => setAsks(({ [source]: _, ...rest }) => rest),
  };
}

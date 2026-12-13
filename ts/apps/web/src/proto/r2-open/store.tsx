/**
 * Dual-mode Desk controller for /proto-r2-open.
 *
 * - Automatically selects `live` when `useMachine()` is `ready` and real sessions or recents are
 *   present; lets the user toggle `Live Machine | Fixture` anytime with 1 click.
 * - In `live` mode, safe launches (`open`, `start`) run through real `OpenControls`
 *   (`useOpenOwner()`), while destructive or proposed AX ops clearly preview their exact
 *   `pe-revit` CLI command and require explicit confirmation or stay guarded so accidental clicks
 *   never disrupt a live Revit session (e.g., Chadds R25).
 * - In `fixture` mode, every command mutates the recorded fixture world immediately and logs its
 *   exact `pe-revit` receipt onto the bottom Receipt Tape.
 */
import {
  createContext,
  use,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { instancesActions } from "@pe/host-contracts/agent";
import type { Outcome } from "@pe/ui/write";
import {
  OpenControlsFactory,
  OpenOwnerContext,
  outcomeOf,
  type OpenOwner,
} from "#/machine/context";
import { selectionOf } from "#/machine/session";
import { FIXTURE_WORLD } from "./fixtures.ts";
import { useLiveCensus, type LiveCensus } from "./live-adapter.ts";
import {
  sessionArg,
  sessionLabel,
  type By,
  type Holdings,
  type OpenAsk,
  type OpenDoc,
  type OpenPlan,
  type Receipt,
  type Session,
  type World,
} from "./model.ts";

export type SaveTo =
  | { kind: "self" }
  | { kind: "save-as"; out: string; worksets?: "preserve" | "strip" }
  | { kind: "central"; comment: string; release: "none" | "all" };

export interface Desk {
  readonly mode: "live" | "fixture";
  readonly setMode: (next: "live" | "fixture") => void;
  readonly census: LiveCensus;
  readonly world: World;
  readonly liveBusy: string | null;
  open(plan: OpenPlan, by?: By): Outcome;
  focus(openId: string): Outcome;
  inspect(openId: string): Outcome;
  save(openId: string, to: SaveTo): Outcome;
  reload(openId: string): Outcome;
  close(openId: string, unsaved: "keep" | "discard", release?: "none" | "all"): Outcome;
  start(
    year: number,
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

const clock = () => new Date().toTimeString().slice(0, 8);

function defaultHoldingsOf(doc: OpenDoc): Holdings {
  return doc.workshared
    ? {
        readAgo: "just now",
        unsavedChanges: doc.modified ? 4 : 0,
        savedNotSynced: doc.persistence === "detached" ? null : doc.modified,
        borrowed: doc.persistence === "detached" ? 0 : 2,
        worksets: doc.persistence === "detached" ? [] : ["M-Piping L1"],
        centralChanges: doc.persistence === "detached" ? null : 5,
        borrowedSubjects:
          doc.persistence === "detached"
            ? []
            : [
                {
                  id: "el-50112",
                  name: "CHW-Supply Main Riser",
                  category: "Pipes",
                  workset: "M-Piping L1",
                  changedSinceSync: false,
                },
                {
                  id: "el-50119",
                  name: "P-01 Primary Chilled Water Pump",
                  category: "Mechanical Equipment",
                  workset: "M-Piping L1",
                  changedSinceSync: true,
                },
              ],
        requesters: [],
      }
    : {
        readAgo: "just now",
        unsavedChanges: doc.modified ? 2 : 0,
        savedNotSynced: null,
        borrowed: null,
        worksets: [],
        centralChanges: null,
        borrowedSubjects: [],
        requesters: [],
      };
}

/** Provides `OpenControls` when the shell supplies the factory, without throwing in standalone render. */
function OptionalOpenControls({ children }: { children: ReactNode }) {
  const existing = useContext(OpenOwnerContext);
  const Factory = useContext(OpenControlsFactory);
  if (existing || !Factory) return <>{children}</>;
  return <Factory>{children}</Factory>;
}

export function DeskProvider({
  initialMode,
  children,
}: {
  initialMode?: "live" | "fixture";
  children: ReactNode;
}) {
  return (
    <OptionalOpenControls>
      <DeskProviderInner initialMode={initialMode}>{children}</DeskProviderInner>
    </OptionalOpenControls>
  );
}

function DeskProviderInner({
  initialMode,
  children,
}: {
  initialMode?: "live" | "fixture";
  children: ReactNode;
}) {
  const census = useLiveCensus();
  const openOwner: OpenOwner | null = useContext(OpenOwnerContext);

  const [pinnedMode, setPinnedMode] = useState<"live" | "fixture" | null>(initialMode ?? null);
  const mode: "live" | "fixture" = pinnedMode ?? (census.hasLiveData ? "live" : "fixture");

  const [fixtureWorld, setFixtureWorld] = useState<World>(FIXTURE_WORLD);
  const [liveTape, setLiveTape] = useState<readonly Receipt[]>([]);

  const world = useMemo<World>(
    () => (mode === "live" ? { ...census.world, tape: liveTape } : fixtureWorld),
    [mode, census.world, liveTape, fixtureWorld],
  );

  const liveRef = useRef({ world, mode, openOwner });
  liveRef.current = { world, mode, openOwner };

  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  useEffect(() => () => timers.current.forEach(clearTimeout), []);

  const desk = useMemo<Desk>(() => {
    const pushLiveReceipt = (r: Omit<Receipt, "n" | "at">): Outcome => {
      setLiveTape((prev) => [{ ...r, n: (prev[0]?.n ?? 0) + 1, at: clock() }, ...prev]);
      return { kind: r.kind, text: r.text, detail: r.detail, by: r.by === "pea" ? "pea" : "human" };
    };

    const commitFixture = (next: Partial<World>, r: Omit<Receipt, "n" | "at">): Outcome => {
      let result: Outcome = { kind: r.kind, text: r.text, detail: r.detail };
      setFixtureWorld((prev) => {
        const receipt: Receipt = { ...r, n: (prev.tape[0]?.n ?? 0) + 1, at: clock() };
        result = {
          kind: r.kind,
          text: r.text,
          detail: r.detail,
          by: r.by === "pea" ? "pea" : "human",
        };
        return { ...prev, ...next, tape: [receipt, ...prev.tape] };
      });
      return result;
    };

    const commit = (next: Partial<World>, r: Omit<Receipt, "n" | "at">): Outcome =>
      liveRef.current.mode === "live" ? pushLiveReceipt(r) : commitFixture(next, r);

    const refuse = (by: By, cli: string, code: string, text: string, detail?: string) =>
      commit(
        {},
        { by, cli, kind: "refused", text, detail: `${code}${detail ? `\n${detail}` : ""}` },
      );

    const settleFixtureSession = (sessionKey: string) => {
      const t = setTimeout(() => {
        timers.current.delete(t);
        setFixtureWorld((prev) => ({
          ...prev,
          sessions: prev.sessions.map((s) =>
            s.key === sessionKey && s.health === "starting" ? { ...s, health: "idle" } : s,
          ),
        }));
      }, 1400);
      timers.current.add(t);
    };

    const doc = (openId: string) => liveRef.current.world.docs.find((d) => d.openId === openId)!;
    const session = (key: string) => liveRef.current.world.sessions.find((s) => s.key === key)!;
    const patchDoc = (openId: string, over: Partial<OpenDoc>) =>
      liveRef.current.world.docs.map((d) => (d.openId === openId ? { ...d, ...over } : d));
    const patchSession = (key: string, over: Partial<Session>) =>
      liveRef.current.world.sessions.map((s) => (s.key === key ? { ...s, ...over } : s));
    const adopt = (s: Session): Partial<Session> =>
      s.custody === "observed"
        ? { custody: "controlled", name: `revit-${String(s.year).slice(-2)}-${s.pid ?? 0}` }
        : {};

    const newFixtureSession = (
      year: number,
      posture: Session["posture"],
      addins: Session["addins"],
      name: string,
      owner: By,
    ): Session => ({
      key: `s-${name}-${Date.now()}`,
      name,
      year,
      pid: 31000 + Math.floor(Math.random() * 4000),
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
      memoryMb: 540,
      dialogs: [],
    });

    const runLiveControl = (
      verb: "open" | "start",
      request: Record<string, unknown>,
      cli: string,
      pendingLabel: string,
    ): Outcome => {
      const owner = liveRef.current.openOwner;
      if (!owner) {
        return pushLiveReceipt({
          by: "you",
          cli,
          kind: "refused",
          text: "Live OpenControls shell owner is not attached in this view. Command copied/previewed below.",
        });
      }
      void owner
        .control(verb, { request, refusal: null })
        .run()
        .then((res) => {
          const out = outcomeOf(res);
          pushLiveReceipt({
            by: "you",
            cli,
            kind: out.kind === "receipt" ? "ok" : "refused",
            text: out.label,
          });
        })
        .catch((err: unknown) => {
          pushLiveReceipt({
            by: "you",
            cli,
            kind: "error",
            text: err instanceof Error ? err.message : String(err),
          });
        });
      return pushLiveReceipt({
        by: "you",
        cli,
        kind: "ok",
        text: pendingLabel,
      });
    };

    const api: Desk = {
      get mode() {
        return liveRef.current.mode;
      },
      setMode: (next) => setPinnedMode(next),
      get census() {
        return census;
      },
      get world() {
        return liveRef.current.world;
      },
      get liveBusy() {
        return liveRef.current.openOwner?.busy() ?? null;
      },
      restore: () => setFixtureWorld(FIXTURE_WORLD),

      open(plan, by = "you") {
        const w = liveRef.current.world;
        if (plan.refusals[0]) {
          return refuse(
            by,
            plan.cli,
            plan.refusals[0].code,
            plan.refusals[0].says,
            plan.refusals[0].detail,
          );
        }
        if (plan.already) return api.focus(plan.already.doc.openId);
        if (plan.target.kind === "none")
          return refuse(by, plan.cli, "session.none", "No Revit chosen.");

        if (liveRef.current.mode === "live") {
          const into =
            plan.target.kind === "reuse" && plan.target.session.liveRaw
              ? { session: selectionOf(plan.target.session.liveRaw.row) }
              : plan.target.kind === "start"
                ? {
                    start: {
                      year: String(plan.target.year),
                      owner: "you" as const,
                      addins: "on" as const,
                    },
                  }
                : null;
          if (!into) {
            return pushLiveReceipt({
              by,
              cli: plan.cli,
              kind: "refused",
              text: "Could not resolve live session selector. Run the previewed CLI command directly.",
            });
          }
          const parsed = instancesActions["instances.open"].input.parse({
            source: plan.source.selector,
            into,
          });
          return runLiveControl(
            "open",
            parsed,
            plan.cli,
            `Sent live instances.open for ${plan.source.title}…`,
          );
        }

        const { source, ask } = plan;
        let sessions = w.sessions;
        let target: Session;
        if (plan.target.kind === "start") {
          const f = (k: string) => plan.facets.find((x) => x.key === k)!.value;
          target = newFixtureSession(
            plan.target.year,
            f("posture") as Session["posture"],
            f("addins") as Session["addins"],
            `${by === "pea" ? "pea" : "you"}-${String(plan.target.year).slice(-2)}${f("posture") === "background" ? "-bg" : ""}`,
            by,
          );
          sessions = [...sessions, target];
          settleFixtureSession(target.key);
        } else {
          target = plan.target.session;
          sessions = sessions.map((s) => (s.key === target.key ? { ...s, ...adopt(s) } : s));
        }

        const detached = plan.facets.find((f) => f.key === "detach")?.value === "detach";
        const upgraded = !!(source.savedYear && target.year > source.savedYear);
        const opened: OpenDoc = {
          openId: `${target.pid ?? 0}-${source.key}`,
          session: target.key,
          source: source.key,
          title:
            source.origin === "template"
              ? `${source.ext === "rft" ? "Family" : "Project"}1 (from ${source.title})`
              : source.title,
          ext: source.ext,
          isFamily: source.ext === "rfa" || source.ext === "rft",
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
          upgradedFrom: upgraded ? source.savedYear! : undefined,
          selector: source.selector,
        };

        const docs = [
          ...w.docs.map((d) => (d.session === target.key ? { ...d, active: false } : d)),
          opened,
        ];
        const sources =
          ask.unsynced === "discard"
            ? w.sources.map((s) => (s.key === source.key ? { ...s, unsynced: undefined } : s))
            : w.sources;
        const notes = [
          upgraded ? `upgraded from ${source.savedYear} in memory, not saved` : "",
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

        return commitFixture(
          { sessions, docs, sources },
          {
            by,
            cli: plan.cli,
            kind: "ok",
            text: `Opened ${opened.title} in ${plan.target.kind === "start" ? `a new Revit ${target.year}` : sessionLabel(target)}${notes.length ? ` (${notes.join("; ")})` : ""}.`,
          },
        );
      },

      focus(openId) {
        const d = doc(openId);
        const s = session(d.session);
        const cli = `pe-revit doc focus ${sessionArg(s)} --doc ${openId}`;
        if (liveRef.current.mode === "live") {
          return pushLiveReceipt({
            by: "you",
            cli,
            kind: "ok",
            text: `Previewed live focus command for ${d.title} (document.focus AX op — copy CLI below).`,
          });
        }
        const docs = liveRef.current.world.docs.map((x) =>
          x.session === d.session ? { ...x, active: x.openId === openId } : x,
        );
        return commitFixture(
          { docs },
          { by: "you", cli, kind: "ok", text: `${d.title} is in front in ${sessionLabel(s)}.` },
        );
      },

      inspect(openId) {
        const d = doc(openId);
        const s = session(d.session);
        const cli = `pe-revit doc list ${sessionArg(s)} --holdings --doc ${openId}`;
        if (liveRef.current.mode === "live") {
          return pushLiveReceipt({
            by: "you",
            cli,
            kind: "ok",
            text: `Live holdings come directly from the host census leg for ${d.title}.`,
          });
        }
        return commitFixture(
          { docs: patchDoc(openId, { holdings: defaultHoldingsOf(d) }) },
          { by: "you", cli, kind: "ok", text: `Read holdings of ${d.title}.` },
        );
      },

      save(openId, to) {
        const d = doc(openId);
        const s = session(d.session);
        const base = `pe-revit doc save ${sessionArg(s)} --doc ${openId}`;
        const cli =
          to.kind === "central"
            ? `${base} --central${to.comment ? ` --comment "${to.comment}"` : ""} --release ${to.release}`
            : to.kind === "save-as"
              ? `${base} --out "${to.out}"${to.worksets ? ` --worksets ${to.worksets}` : ""}`
              : base;

        if (liveRef.current.mode === "live") {
          return pushLiveReceipt({
            by: "you",
            cli,
            kind: "refused",
            text: `Live safety guard: previewed ${to.kind === "central" ? "Sync with Central" : to.kind} CLI for ${d.title} without mutating the active Revit document.`,
          });
        }

        if (to.kind === "central") {
          if (!d.workshared || d.persistence === "detached")
            return refuse("you", cli, "doc.not-central", `${d.title} has no central to sync with.`);
          const h = d.holdings ?? defaultHoldingsOf(d);
          return commitFixture(
            {
              docs: patchDoc(openId, {
                modified: false,
                holdings: {
                  ...h,
                  readAgo: "just now",
                  unsavedChanges: 0,
                  savedNotSynced: false,
                  centralChanges: 0,
                  ...(to.release === "all"
                    ? { borrowed: 0, worksets: [], borrowedSubjects: [], requesters: [] }
                    : {}),
                },
              }),
              sessions: patchSession(s.key, adopt(s)),
            },
            {
              by: "you",
              cli,
              kind: "ok",
              text: `Synchronized ${d.title} with central${to.release === "all" ? " and released all borrows" : ", keeping borrowed subjects"}.`,
            },
          );
        }

        if (to.kind === "save-as") {
          if (!to.out.trim())
            return refuse("you", cli, "doc.out-required", "Save As needs a destination path.");
          return commitFixture(
            {
              docs: patchDoc(openId, {
                modified: false,
                title: to.out
                  .split(/[\\/]/)
                  .pop()!
                  .replace(/\.r..$/i, ""),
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
              text: `Saved as ${to.out}. Open document moved to the new path.`,
            },
          );
        }

        if (d.persistence === "new")
          return refuse(
            "you",
            cli,
            "doc.never-saved",
            `${d.title} has never been saved. Use Save As.`,
          );
        const h = d.holdings;
        return commitFixture(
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
            cli,
            kind: "ok",
            text:
              d.persistence === "cloud"
                ? `Saved ${d.title} to local cloud cache. Sync with Central to publish.`
                : `Saved ${d.title}.`,
          },
        );
      },

      reload(openId) {
        const d = doc(openId);
        const s = session(d.session);
        const cli = `pe-revit doc open --reload ${sessionArg(s)} --doc ${openId}`;
        if (liveRef.current.mode === "live") {
          return pushLiveReceipt({
            by: "you",
            cli,
            kind: "refused",
            text: `Live safety guard: previewed Reload Latest CLI for ${d.title}.`,
          });
        }
        if (!d.workshared || d.persistence === "detached")
          return refuse("you", cli, "doc.not-central", `${d.title} has no central to reload from.`);
        return commitFixture(
          {
            docs: patchDoc(openId, {
              holdings: d.holdings
                ? { ...d.holdings, centralChanges: 0, readAgo: "just now" }
                : null,
            }),
          },
          { by: "you", cli, kind: "ok", text: `Reloaded latest central changes into ${d.title}.` },
        );
      },

      close(openId, unsaved, release) {
        const d = doc(openId);
        const s = session(d.session);
        const cli = `pe-revit doc close ${sessionArg(s)} --doc ${openId} --unsaved ${unsaved}${release ? ` --release ${release}` : ""}`;
        if (liveRef.current.mode === "live") {
          return pushLiveReceipt({
            by: "you",
            cli,
            kind: "refused",
            text: `Live safety guard: close (${unsaved}) previewed as CLI so live session documents stay protected.`,
          });
        }
        if (unsaved === "keep" && d.modified && d.persistence === "new")
          return refuse(
            "you",
            cli,
            "doc.unsaveable",
            `${d.title} has never been saved. Save As first, or discard.`,
          );
        return commitFixture(
          {
            docs: liveRef.current.world.docs.filter((x) => x.openId !== openId),
            sessions: patchSession(s.key, adopt(s)),
          },
          {
            by: "you",
            cli,
            kind: "ok",
            text: `Closed ${d.title}${d.modified ? (unsaved === "keep" ? ", saved first" : ", unsaved edits discarded") : ""}.`,
          },
        );
      },

      start(year, posture, addins, name) {
        const cli = `pe-revit session start --installed --year ${String(year).slice(-2)} --id ${name}${posture === "background" ? " --background" : ""}${addins === "all" && year === 2026 ? " --all-addins" : ""}`;
        if (liveRef.current.mode === "live") {
          return runLiveControl(
            "start",
            { year: String(year), owner: "you", addins: "on" },
            cli,
            `Starting live Revit ${year} via host OpenControls…`,
          );
        }
        const clash = liveRef.current.world.sessions.find((s) => s.name === name);
        if (clash)
          return refuse(
            "you",
            cli,
            "session.id-taken",
            `A Revit named ${name} is already running.`,
          );
        const s = newFixtureSession(year, posture, addins, name, "you");
        settleFixtureSession(s.key);
        return commitFixture(
          { sessions: [...liveRef.current.world.sessions, s] },
          { by: "you", cli, kind: "ok", text: `Started Revit ${year} as ${name}.` },
        );
      },

      stop(key, unsaved) {
        const s = session(key);
        const cli = `pe-revit session stop ${sessionArg(s)} --unsaved ${unsaved}`;
        if (liveRef.current.mode === "live") {
          return pushLiveReceipt({
            by: "you",
            cli,
            kind: "refused",
            text: `Live safety guard: Stop (${unsaved}) previewed as CLI to protect running Revit ${s.year}.`,
          });
        }
        if (s.custody === "foreign")
          return refuse("you", cli, s.refusal!.code, s.refusal!.says, s.refusal!.detail);
        return commitFixture(
          {
            sessions: liveRef.current.world.sessions.filter((x) => x.key !== key),
            docs: liveRef.current.world.docs.filter((d) => d.session !== key),
            acquisitions: liveRef.current.world.acquisitions.map((a) =>
              a.session === key ? { ...a, openId: null } : a,
            ),
          },
          { by: "you", cli, kind: "ok", text: `Stopped ${sessionLabel(s)}.` },
        );
      },

      reset(key, unsaved) {
        const s = session(key);
        const cli = `pe-revit session reset ${sessionArg(s)} --unsaved ${unsaved}`;
        if (liveRef.current.mode === "live") {
          return pushLiveReceipt({
            by: "you",
            cli,
            kind: "refused",
            text: `Live safety guard: Reset (${unsaved}) previewed as CLI to protect running Revit ${s.year}.`,
          });
        }
        if (s.custody === "foreign")
          return refuse("you", cli, s.refusal!.code, s.refusal!.says, s.refusal!.detail);
        const stuck = s.dialogs.find((d) => !d.receiver);
        if (stuck)
          return refuse(
            "you",
            cli,
            "session.dialog-unreachable",
            `“${stuck.title}” appeared before the SDK loaded. Answer it directly in Revit.`,
          );
        const dirty = liveRef.current.world.docs.filter((d) => d.session === key && d.modified);
        if (unsaved === "keep" && dirty.length)
          return commitFixture(
            { sessions: patchSession(key, { dialogs: [], health: "idle", op: null, ...adopt(s) }) },
            {
              by: "you",
              cli,
              kind: "refused",
              text: `Dismissed dialogs, but ${dirty.length} unsaved document${dirty.length > 1 ? "s" : ""} stayed open.`,
              detail: dirty.map((d) => `${d.title} (${d.openId})`).join("\n"),
            },
          );
        return commitFixture(
          {
            sessions: patchSession(key, { dialogs: [], health: "idle", op: null, ...adopt(s) }),
            docs: liveRef.current.world.docs.filter((d) => d.session !== key),
          },
          {
            by: "you",
            cli,
            kind: "ok",
            text: `Reset ${sessionLabel(s)}: dialogs cleared, docs closed.`,
          },
        );
      },

      hr(key, restart) {
        const s = session(key);
        const cli = `pe-revit hr ${sessionArg(s)}${restart ? " --restart" : ""}`;
        if (liveRef.current.mode === "live") {
          return pushLiveReceipt({
            by: "you",
            cli,
            kind: "refused",
            text: `Live safety guard: ${restart ? "Cold restart" : "Hot reload"} previewed as CLI.`,
          });
        }
        if (s.reload !== "hot" && !restart)
          return refuse(
            "you",
            cli,
            "session.no-hot-reload",
            "Installed sessions do not support hot reload.",
          );
        if (s.health === "boot-blocked")
          return refuse(
            "you",
            cli,
            "session.boot-blocked",
            `${sessionLabel(s)} is still boot-blocked.`,
          );
        return commitFixture(
          {},
          {
            by: "you",
            cli,
            kind: "ok",
            text: restart
              ? `Cold-restarted ${sessionLabel(s)} on a fresh build and reopened saved documents.`
              : `Hot-reloaded checkout changes into ${sessionLabel(s)}.`,
          },
        );
      },

      press(key, dialogId, button) {
        const s = session(key);
        const d = s.dialogs.find((x) => x.id === dialogId);
        const cli = `pe-revit session dialogs ${sessionArg(s)} ${button ? `--press "${button}"` : `--dismiss ${d?.hwnd ?? dialogId}`} --expect-observation ${d?.observationId ?? dialogId}`;
        if (liveRef.current.mode === "live") {
          return pushLiveReceipt({
            by: "you",
            cli,
            kind: "ok",
            text: `Previewed seat-leased dialog action (${button ?? "Dismiss"}) for live ${sessionLabel(s)}.`,
          });
        }
        if (!d?.receiver)
          return refuse(
            "you",
            cli,
            "session.dialog-unreachable",
            `“${d?.title ?? "Dialog"}” appeared before the SDK loaded. Answer it directly in Revit.`,
          );
        const left = s.dialogs.filter((x) => x.id !== dialogId);
        return commitFixture(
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
            text: `${button ? `Pressed “${button}”` : `Dismissed “${d.title}”`} in ${sessionLabel(s)} (seat auto-leased, focus untouched).`,
          },
        );
      },

      handover(id) {
        const a = liveRef.current.world.acquisitions.find((x) => x.id === id)!;
        const cli = `pe-revit acquisition handover ${id}`;
        return commitFixture(
          {
            acquisitions: liveRef.current.world.acquisitions.map((x) =>
              x.id === id
                ? {
                    ...x,
                    state: "handed-over",
                    handover: {
                      result: x.resultPath,
                      added: 1,
                      modified: Math.max(1, x.changes - 1),
                      deleted: 0,
                      uncompared: [],
                    },
                  }
                : x,
            ),
            docs: a.openId ? patchDoc(a.openId, { modified: false }) : liveRef.current.world.docs,
          },
          {
            by: "you",
            cli,
            kind: "ok",
            text: `Handed over ${id}: target-level receipt & result saved beside baseline. Nothing merged or synced.`,
          },
        );
      },

      cleanup(id, unsaved) {
        const a = liveRef.current.world.acquisitions.find((x) => x.id === id)!;
        const cli = `pe-revit acquisition cleanup ${id} --unsaved ${unsaved}`;
        const d = a.openId
          ? liveRef.current.world.docs.find((x) => x.openId === a.openId)
          : undefined;
        if (unsaved === "keep" && d?.modified)
          return refuse(
            "you",
            cli,
            "acquisition.unhanded-changes",
            `${a.changes} changes in this copy were never handed over. Hand over first, or discard.`,
          );
        const docs = liveRef.current.world.docs.filter((x) => x.openId !== a.openId);
        const empty = !docs.some((x) => x.session === a.session);
        const s = session(a.session);
        return commitFixture(
          {
            docs,
            acquisitions: liveRef.current.world.acquisitions.filter((x) => x.id !== id),
            sessions:
              empty && s?.owner === "pea"
                ? liveRef.current.world.sessions.filter((x) => x.key !== a.session)
                : liveRef.current.world.sessions,
          },
          {
            by: "you",
            cli,
            kind: "ok",
            text: `Released ${id}: working copy closed and purged${a.handover ? "; handover result kept" : ""}.`,
          },
        );
      },
    };
    return api;
  }, [census]);

  const value = useMemo(
    () =>
      Object.create(desk, {
        world: { value: world },
        mode: { value: mode },
        census: { value: census },
        liveBusy: { value: openOwner?.busy() ?? null },
      }) as Desk,
    [desk, world, mode, census, openOwner],
  );

  return <DeskContext value={value}>{children}</DeskContext>;
}

/** Composed open asks keyed by source key, shared across Timetable and Year Chart. */
export function useAsks() {
  const [asks, setAsks] = useState<Readonly<Record<string, OpenAsk>>>({});
  return {
    of: (source: string): OpenAsk => asks[source] ?? { source, into: { kind: "auto" } },
    put: (next: OpenAsk) => setAsks((all) => ({ ...all, [next.source]: next })),
    drop: (source: string) => setAsks(({ [source]: _, ...rest }) => rest),
  };
}

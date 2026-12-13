/**
 * Round 2 Synthesis Plane 4: Machine (/proto-r2-open)
 *
 * Unified 5-state Facet Planner (`ask | hazard | set | default | na`), workshared holdings
 * manifest, blocking modal observation TTL, and Muse Pivot 3 target-level Pea handover receipts.
 * Shared identically by Timetable, Year-Latitude Chart, Signal Chain wire adapters, and Cockpit.
 */
import type { MachineSession } from "@pe/host-contracts/agent";

export type By = "you" | "pea";

export type FlagKey =
  | "into"
  | "posture"
  | "addins"
  | "window"
  | "detach"
  | "upgrade"
  | "unsynced"
  | "links"
  | "wait";

export interface QuickFix {
  readonly label: string;
  readonly kind: "facet" | "cockpit";
  readonly key?: FlagKey;
  readonly value?: string;
  readonly sessionKey?: string;
}

/** One refusal, SDK code first: plain words for the person, raw detail one press away, plus 1-click fixes. */
export interface Refusal {
  readonly code: string;
  readonly says: string;
  readonly fix?: string;
  readonly detail?: string;
  readonly quickFixes?: readonly QuickFix[];
}

export interface DialogButton {
  readonly id: string;
  readonly label: string;
  readonly role: "primary" | "secondary";
}

export interface RevitDialog {
  readonly id: string;
  readonly hwnd: string;
  readonly observationId: string;
  readonly ttlSeconds: number;
  readonly windowTitle: string;
  readonly dimensions: string;
  readonly capturedAt: string;
  readonly title: string;
  readonly body: string;
  readonly buttons: readonly DialogButton[];
  /** True when the SDK in-process receiver can press it; false for pre-load trust prompts. */
  readonly receiver: boolean;
  readonly blocksBoot: boolean;
  readonly observedSec: number;
  readonly seatHolder: string | null;
}

export type Health = "idle" | "running" | "starting" | "dialog" | "boot-blocked" | "stalled";

export interface Session {
  readonly key: string;
  /** `--id`. Null for a Revit started from its icon, addressed by `--pid`. */
  readonly name: string | null;
  readonly year: number;
  readonly pid: number | null;
  readonly startedAgo: string;
  readonly custody: "controlled" | "observed" | "foreign";
  readonly refusal: Refusal | null;
  readonly owner: By;
  readonly posture: "foreground" | "background";
  readonly payload: "installed" | "checkout";
  readonly addins: "private" | "all";
  readonly reload: "hot" | "none";
  readonly health: Health;
  readonly op: string | null;
  readonly dialogs: readonly RevitDialog[];
  readonly memoryMb: number | null;
  readonly worktree?: string;
  readonly descriptorPath?: string;
  /** Present on live Machine sessions so live OpenControls can send exact SDK selectors. */
  readonly liveRaw?: MachineSession;
}

export interface BorrowedSubject {
  readonly id: string;
  readonly name: string;
  readonly category: string;
  readonly workset: string;
  readonly changedSinceSync: boolean;
}

export interface BorrowRequester {
  readonly who: string;
  readonly wants: string;
  readonly requestedAt: string;
}

export interface Holdings {
  readonly readAgo: string;
  /** Null is unknown/unread, never zero. */
  readonly unsavedChanges: number | null;
  readonly savedNotSynced: boolean | null;
  readonly borrowed: number | null;
  readonly worksets: readonly string[];
  readonly centralChanges: number | null;
  readonly borrowedSubjects: readonly BorrowedSubject[];
  readonly requesters: readonly BorrowRequester[];
}

export interface OpenDoc {
  readonly openId: string;
  readonly session: string;
  readonly source: string;
  readonly title: string;
  readonly ext: "rvt" | "rfa" | "rte" | "rft";
  readonly isFamily: boolean;
  readonly persistence: "local" | "cloud" | "detached" | "new";
  readonly workshared: boolean;
  readonly active: boolean;
  readonly window: "windowed" | "headless";
  readonly modified: boolean;
  /** Null until someone inspects: `doc list --holdings` is a costly read. */
  readonly holdings: Holdings | null;
  readonly acquisition?: string;
  readonly upgradedFrom?: number;
  readonly selector: string;
}

export interface Source {
  readonly key: string;
  readonly title: string;
  readonly origin: "local" | "cloud" | "template" | "library";
  readonly ext: "rvt" | "rfa" | "rte" | "rft";
  /** The SDK `doc open` source: exact local path or `cld://` identity, never a bare title. */
  readonly selector: string;
  readonly where: string;
  readonly savedYear: number | null;
  readonly savedYearFailure?: string;
  readonly workshared: boolean;
  readonly recentIn: readonly number[];
  readonly lastOpened: string | null;
  readonly unsynced?: { readonly changes: number; readonly savedAgo: string };
  readonly links?: readonly { readonly name: string; readonly missing: boolean }[];
  readonly cloud?: { readonly hub: string; readonly project: string; readonly folder: string };
  readonly familyCategory?: string;
}

/** Muse Pivot 3: exact target-level before/after delta from Pea's background working copy. */
export interface TargetReceiptDiff {
  readonly targetId: string;
  readonly subject: string;
  readonly parameter: string;
  readonly before: string;
  readonly after: string;
  readonly scope: "type" | "instance";
}

export interface Acquisition {
  readonly id: string;
  readonly source: string;
  readonly openId: string | null;
  readonly session: string;
  readonly task: string;
  readonly sourceKind: "local-byte-copy" | "aps-cloud-version";
  readonly baseline: string;
  readonly work: string;
  readonly resultPath: string;
  readonly changes: number;
  readonly state: "working" | "handed-over" | "released";
  readonly targetDiffs: readonly TargetReceiptDiff[];
  readonly handover: {
    readonly result: string;
    readonly added: number;
    readonly modified: number;
    readonly deleted: number;
    readonly uncompared: readonly string[];
  } | null;
}

export interface Receipt {
  readonly n: number;
  readonly at: string;
  readonly by: By;
  readonly cli: string;
  readonly kind: "ok" | "refused" | "error";
  readonly text: string;
  readonly detail?: string;
}

export interface World {
  readonly mode: "live" | "fixture";
  readonly installedYears: readonly number[];
  readonly sessions: readonly Session[];
  readonly docs: readonly OpenDoc[];
  readonly sources: readonly Source[];
  readonly acquisitions: readonly Acquisition[];
  readonly tape: readonly Receipt[];
}

/* ── The Open Ask & 5-State Facet Plan ─────────────────────────────────────────────────────── */

export type Into =
  | { readonly kind: "auto" }
  | { readonly kind: "session"; readonly session: string }
  | { readonly kind: "start"; readonly year: number };

export interface OpenAsk {
  readonly source: string;
  readonly into: Into;
  readonly posture?: "foreground" | "background";
  readonly addins?: "private" | "all";
  readonly window?: "windowed" | "headless";
  readonly detach?: boolean;
  readonly upgrade?: boolean;
  readonly unsynced?: "keep" | "discard";
  readonly links?: "allow" | "refuse";
  readonly wait?: boolean;
  readonly deadline?: number;
}

export const askOf = (source: string, over: Partial<OpenAsk> = {}): OpenAsk => ({
  source,
  into: { kind: "auto" },
  ...over,
});

export interface Choice {
  readonly value: string;
  readonly label: string;
  readonly does: string;
  readonly refusal?: string;
}

export type FacetState = "ask" | "hazard" | "set" | "default" | "na";

export interface Facet {
  readonly key: FlagKey;
  readonly label: string;
  readonly state: FacetState;
  readonly value: string;
  readonly word: string;
  readonly why: string;
  readonly choices: readonly Choice[];
}

export interface OpenPlan {
  readonly ask: OpenAsk;
  readonly source: Source;
  readonly already: { readonly doc: OpenDoc; readonly session: Session } | null;
  readonly target:
    | { readonly kind: "reuse"; readonly session: Session }
    | { readonly kind: "start"; readonly year: number }
    | { readonly kind: "none" };
  readonly targetWhy: string;
  readonly facets: readonly Facet[];
  readonly refusals: readonly Refusal[];
  readonly cli: string;
  readonly request: Record<string, unknown>;
}

export const yy = (year: number) => `R${String(year).slice(-2)}`;
export const sessionLabel = (s: Session) => s.name ?? (s.pid ? `pid ${s.pid}` : `Revit ${s.year}`);
const quote = (text: string) => (/\s/.test(text) ? `"${text}"` : text);
export const sessionArg = (s: Session) =>
  s.name ? `--id ${s.name}` : s.pid ? `--pid ${s.pid}` : `--year ${String(s.year).slice(-2)}`;

const usable = (s: Session) =>
  s.custody !== "foreign" &&
  s.health !== "boot-blocked" &&
  s.health !== "dialog" &&
  s.health !== "stalled";

export const REFUSALS = {
  newer: (source: Source, year: number, installedYears: readonly number[]): Refusal => {
    const valid = installedYears.find((y) => source.savedYear && y >= source.savedYear);
    return {
      code: "doc.saved-in-newer-revit",
      says: `${source.title} was saved in Revit ${source.savedYear}; Revit ${year} cannot open a newer file.`,
      fix: valid ? `Route to Revit ${valid}.` : `Open it in Revit ${source.savedYear} or later.`,
      detail: `savedYear=${source.savedYear} targetYear=${year}\nRevit never opens a file saved by a later release.`,
      quickFixes: valid
        ? [
            {
              label: `Switch to Revit ${valid}`,
              kind: "facet",
              key: "into",
              value: `start:${valid}`,
            },
          ]
        : undefined,
    };
  },
  notInstalled: (source: Source, installedYears: readonly number[]): Refusal => ({
    code: "session.year-not-installed",
    says: `No installed Revit is new enough: this file was saved in Revit ${source.savedYear}.`,
    fix:
      installedYears.length > 0
        ? `Installed here: ${installedYears.join(", ")}.`
        : "No Revit installations detected on this machine.",
    detail: `installedYears=[${installedYears.join(",")}] savedYear=${source.savedYear}`,
  }),
  yearUnknown: (source: Source, installedYears: readonly number[]): Refusal => {
    const newest = installedYears.at(-1);
    return {
      code: "doc.saved-year-unread",
      says: "The file’s saved Revit year could not be read, so no Revit is picked automatically.",
      fix: "Choose a Revit year explicitly.",
      detail: source.savedYearFailure,
      quickFixes: newest
        ? [
            {
              label: `Target Revit ${newest}`,
              kind: "facet",
              key: "into",
              value: `start:${newest}`,
            },
          ]
        : undefined,
    };
  },
  mismatch: (source: Source, year: number): Refusal => ({
    code: "session.year-mismatch",
    says: `Opening a Revit ${source.savedYear} file in Revit ${year} upgrades it in memory. Saving afterwards is one-way.`,
    fix: "Allow --upgrade in memory, or route to the file’s own year.",
    detail: `savedYear=${source.savedYear} targetYear=${year} requires --upgrade`,
    quickFixes: [
      { label: "Allow --upgrade", kind: "facet", key: "upgrade", value: "upgrade" },
      ...(source.savedYear
        ? [
            {
              label: `Use Revit ${source.savedYear}`,
              kind: "facet" as const,
              key: "into" as const,
              value: `start:${source.savedYear}`,
            },
          ]
        : []),
    ],
  }),
  unsynced: (source: Source): Refusal => ({
    code: "doc.unsynced-required",
    says: `This machine holds ${source.unsynced?.changes} unsynced changes to ${source.title}, saved ${source.unsynced?.savedAgo}. Keep or discard them explicitly.`,
    detail: "cloud open requires --unsynced keep|discard (no silent default)",
    quickFixes: [
      { label: "Keep local changes", kind: "facet", key: "unsynced", value: "keep" },
      { label: "Discard & open cloud latest", kind: "facet", key: "unsynced", value: "discard" },
    ],
  }),
  links: (source: Source): Refusal => {
    const missing = source.links?.filter((l) => l.missing) ?? [];
    return {
      code: "doc.links-missing",
      says: `${missing.length} linked file${missing.length === 1 ? "" : "s"} missing: ${missing.map((l) => l.name).join(", ")}.`,
      fix: "Allow opening without them, or restore the linked files.",
      detail: "missing links refuse unless --links allow",
      quickFixes: [{ label: "Set --links allow", kind: "facet", key: "links", value: "allow" }],
    };
  },
  blocked: (s: Session): Refusal => ({
    code: s.health === "boot-blocked" ? "session.boot-blocked" : "session.dialog-waiting",
    says: `${sessionLabel(s)} is waiting on “${s.dialogs[0]?.title ?? "a dialog"}” and cannot accept an open.`,
    fix: "Answer the dialog in the Cockpit, or pick another Revit.",
    detail: `pid=${s.pid ?? "?"} dialog="${s.dialogs[0]?.title ?? "unknown"}" observed ${s.dialogs[0]?.observedSec ?? 0}s ago`,
    quickFixes: [
      { label: `Inspect ${sessionLabel(s)} in Cockpit`, kind: "cockpit", sessionKey: s.key },
    ],
  }),
  foreign: (s: Session): Refusal =>
    s.refusal ?? {
      code: "session.foreign-root",
      says: "Another checkout owns this Revit. You can inspect it, not drive it.",
    },
} as const;

/**
 * Stateless `open.plan` evaluation: resolves target engine, computes all 9 facets with 5-state
 * disclosure (`ask | hazard | set | default | na`), lists refusals with 1-click quick-fixes,
 * and synthesizes the exact `pe-revit` CLI command.
 */
export function planOpen(world: World, a: OpenAsk, by: By = "you"): OpenPlan {
  const source = world.sources.find((s) => s.key === a.source) ?? world.sources[0]!;
  const installed = world.installedYears;
  const held = world.docs.find((d) => d.source === source.key && !d.acquisition);
  const already = held
    ? { doc: held, session: world.sessions.find((s) => s.key === held.session)! }
    : null;
  const refusals: Refusal[] = [];
  const saved = source.savedYear;

  const mine = world.sessions.filter((s) => (by === "pea" ? s.owner === "pea" : s.owner === "you"));
  const match = mine.find((s) => s.year === saved && usable(s));
  let target: OpenPlan["target"] = { kind: "none" };
  let targetWhy = "";

  if (a.into.kind === "session") {
    const wanted = a.into.session;
    const s = world.sessions.find((x) => x.key === wanted);
    if (s) {
      target = { kind: "reuse", session: s };
      targetWhy = "you picked this Revit";
      if (s.custody === "foreign") refusals.push(REFUSALS.foreign(s));
      else if (!usable(s)) refusals.push(REFUSALS.blocked(s));
    } else {
      targetWhy = "chosen session is no longer running";
    }
  } else if (a.into.kind === "start") {
    target = { kind: "start", year: a.into.year };
    targetWhy = "you asked for a new Revit";
  } else if (saved === null) {
    refusals.push(REFUSALS.yearUnknown(source, installed));
    targetWhy = "saved year unread";
  } else if (!installed.includes(saved) && !match) {
    refusals.push(REFUSALS.notInstalled(source, installed));
    targetWhy = `Revit ${saved} is not installed`;
  } else if (match) {
    target = { kind: "reuse", session: match };
    targetWhy = "already running, same year as the file";
  } else {
    target = { kind: "start", year: saved };
    const busy = mine.find((s) => s.year === saved && !usable(s));
    targetWhy = busy
      ? `${sessionLabel(busy)} is the right year but waiting on a dialog`
      : `no Revit ${saved} is running`;
  }

  const year =
    target.kind === "reuse" ? target.session.year : target.kind === "start" ? target.year : null;
  const starting = target.kind === "start";
  const background =
    target.kind === "reuse"
      ? target.session.posture === "background"
      : (a.posture ?? (by === "pea" ? "background" : "foreground")) === "background";

  if (year && saved && year < saved) refusals.push(REFUSALS.newer(source, year, installed));

  const facets: Facet[] = [];
  const running = world.sessions.filter((s) => s.owner === "you" || by === "pea");

  facets.push({
    key: "into",
    label: "Revit",
    state:
      a.into.kind !== "auto"
        ? "set"
        : target.kind === "none"
          ? "ask"
          : target.kind === "reuse" && target.session.custody === "observed"
            ? "hazard"
            : "default",
    value:
      target.kind === "reuse"
        ? target.session.key
        : target.kind === "start"
          ? `start:${target.year}`
          : "",
    word:
      target.kind === "reuse"
        ? `${sessionLabel(target.session)} (${yy(target.session.year)}, running)`
        : target.kind === "start"
          ? `a new Revit ${target.year}`
          : "choose a Revit",
    why: targetWhy,
    choices: [
      ...running.map((s) => ({
        value: s.key,
        label: `${sessionLabel(s)} · ${yy(s.year)} running`,
        does:
          saved && s.year > saved
            ? `upgrades from ${saved} in memory`
            : s.posture === "background"
              ? "background, headless"
              : "reuses this Revit",
        refusal:
          s.custody === "foreign"
            ? REFUSALS.foreign(s).says
            : !usable(s)
              ? REFUSALS.blocked(s).says
              : saved && s.year < saved
                ? REFUSALS.newer(source, s.year, installed).says
                : undefined,
      })),
      ...installed.map((y) => ({
        value: `start:${y}`,
        label: `Start Revit ${y}`,
        does: saved && y > saved ? `upgrades from ${saved} in memory` : "new process (~40 s)",
        refusal: saved && y < saved ? REFUSALS.newer(source, y, installed).says : undefined,
      })),
    ],
  });

  facets.push({
    key: "posture",
    label: "Posture",
    state: !starting ? "na" : a.posture ? "set" : "default",
    value: background ? "background" : "foreground",
    word: background ? "in the background" : "in front",
    why: !starting
      ? "a running Revit keeps the posture it started with"
      : by === "pea"
        ? "Pea always starts in the background"
        : "your Revit comes to the front",
    choices: [
      { value: "foreground", label: "Foreground", does: "your window, brought forward" },
      { value: "background", label: "Background", does: "no window; documents open headless" },
    ],
  });

  const privateOk = year === 2026;
  const addins = a.addins ?? (privateOk ? "private" : "all");
  facets.push({
    key: "addins",
    label: "Add-ins",
    state: !starting ? "na" : a.addins ? "set" : "default",
    value: addins,
    word: addins === "private" ? "private add-ins" : "all add-ins",
    why: !starting
      ? "add-ins load once, when Revit starts"
      : privateOk
        ? "Revit 2026 starts with only Pe’s own add-ins"
        : `private startup is not proven on Revit ${year}; usual add-in folders load`,
    choices: [
      {
        value: "private",
        label: "Private",
        does: "only Pe’s add-ins; nothing else can prompt",
        refusal: privateOk || !starting ? undefined : `Not proven on Revit ${year}`,
      },
      {
        value: "all",
        label: "All add-ins",
        does: "unsigned third-party add-ins may prompt at boot",
      },
    ],
  });

  const windowed = a.window ?? (background ? "headless" : "windowed");
  facets.push({
    key: "window",
    label: "Window",
    state:
      source.origin === "template" && !background
        ? "default"
        : background
          ? "na"
          : a.window
            ? "set"
            : "default",
    value: background ? "headless" : windowed,
    word: (background ? "headless" : windowed) === "headless" ? "headless" : "in a window",
    why: background ? "a background Revit has no windows" : "a foreground open shows its view",
    choices: [
      { value: "windowed", label: "Windowed", does: "opens its last view" },
      { value: "headless", label: "Headless", does: "no view; faster, scripts only" },
    ],
  });

  const detachable = source.workshared && source.origin === "local";
  facets.push({
    key: "detach",
    label: "Central",
    state: !detachable ? "na" : by === "pea" ? "set" : a.detach !== undefined ? "set" : "default",
    value: detachable && (a.detach || by === "pea") ? "detach" : "attached",
    word:
      detachable && (a.detach || by === "pea") ? "detached from central" : "attached to central",
    why: !source.workshared
      ? "not a workshared model"
      : source.origin === "cloud"
        ? "a cloud model has no local central to detach from"
        : by === "pea"
          ? "Pea’s copies are always detached"
          : "your local copy stays tied to central",
    choices: [
      { value: "attached", label: "Attached", does: "borrows and syncs as usual" },
      {
        value: "detach",
        label: "Detached",
        does: "independent copy, worksets preserved; cannot sync back",
      },
    ],
  });

  const crossing = !!(year && saved && year > saved);
  if (crossing && !a.upgrade) refusals.push(REFUSALS.mismatch(source, year));
  facets.push({
    key: "upgrade",
    label: "Upgrade",
    state: !crossing ? "na" : a.upgrade ? "set" : "ask",
    value: a.upgrade ? "upgrade" : a.upgrade === false ? "no" : "",
    word: a.upgrade ? `upgrading ${saved} → ${year}` : `upgrade ${saved} → ${year}?`,
    why: !crossing
      ? saved
        ? `the file is already Revit ${saved}`
        : "saved year unknown"
      : "nothing is saved by the open; a later save is one-way",
    choices: [
      { value: "no", label: "Do not upgrade", does: "refuses this target" },
      {
        value: "upgrade",
        label: "Upgrade in memory",
        does: `opens as Revit ${year}; file on disk stays ${saved} until saved`,
      },
    ],
  });

  const cloud = source.origin === "cloud";
  const pendingUnsynced = cloud && !!source.unsynced && !a.unsynced;
  if (pendingUnsynced) refusals.push(REFUSALS.unsynced(source));
  facets.push({
    key: "unsynced",
    label: "Unsynced work",
    state: !cloud ? "na" : pendingUnsynced ? "ask" : a.unsynced ? "set" : "default",
    value: a.unsynced ?? (cloud && !source.unsynced ? "keep" : ""),
    word:
      !a.unsynced && source.unsynced
        ? `keep or discard ${source.unsynced.changes} unsynced changes?`
        : a.unsynced === "discard"
          ? `discarding ${source.unsynced?.changes ?? 0} unsynced changes`
          : source.unsynced
            ? `keeping ${source.unsynced.changes} unsynced changes`
            : "nothing unsynced here",
    why: !cloud
      ? "only a cloud model keeps unsynced work on this machine"
      : source.unsynced
        ? `saved here ${source.unsynced.savedAgo}, never synced`
        : "no unsynced edits in this machine’s cache",
    choices: [
      { value: "keep", label: "Keep", does: "opens this machine’s copy with its unsynced work" },
      {
        value: "discard",
        label: "Discard",
        does: source.unsynced
          ? `drops ${source.unsynced.changes} changes and opens cloud latest`
          : "opens cloud latest",
      },
    ],
  });

  const missing = source.links?.filter((l) => l.missing) ?? [];
  if (missing.length && a.links !== "allow") refusals.push(REFUSALS.links(source));
  facets.push({
    key: "links",
    label: "Missing links",
    state: !source.links
      ? "na"
      : missing.length
        ? a.links === "allow"
          ? "set"
          : "ask"
        : a.links
          ? "set"
          : "default",
    value: a.links ?? "refuse",
    word: missing.length
      ? a.links === "allow"
        ? `without ${missing.length} missing links`
        : `${missing.length} links missing: allow?`
      : "all links present",
    why: !source.links
      ? "this file links nothing"
      : missing.length
        ? `${missing.map((l) => l.name).join(", ")} not found`
        : `${source.links.length} of ${source.links.length} linked files found`,
    choices: [
      { value: "refuse", label: "Refuse", does: "does not open a broken coordination model" },
      { value: "allow", label: "Allow", does: "opens without them and reports each one" },
    ],
  });

  facets.push({
    key: "wait",
    label: "Wait",
    state: a.wait === false || a.deadline ? "set" : "default",
    value: a.wait === false ? "no-wait" : String(a.deadline ?? 120),
    word: a.wait === false ? "without waiting" : `waiting up to ${a.deadline ?? 120} s`,
    why: "the open returns when the document list is current, or at the deadline",
    choices: [
      { value: "120", label: "Wait 120 s", does: "returns the opened document" },
      { value: "600", label: "Wait 10 min", does: "for a large central" },
      { value: "no-wait", label: "Do not wait", does: "returns request id; read result later" },
    ],
  });

  /* Exact `pe-revit` CLI command synthesis. */
  const flags: string[] = [];
  if (target.kind === "reuse") flags.push(sessionArg(target.session));
  if (target.kind === "start") {
    flags.push("--start", `--year ${String(target.year).slice(-2)}`);
    if (background) flags.push("--background");
    if (addins === "all" && privateOk) flags.push("--all-addins");
  }
  if ((background ? "headless" : windowed) === "headless") flags.push("--window headless");
  if (detachable && (a.detach || by === "pea")) flags.push("--detach");
  if (crossing && a.upgrade) flags.push("--upgrade");
  if (cloud) flags.push(`--unsynced ${a.unsynced ?? (source.unsynced ? "?" : "keep")}`);
  if (a.links === "allow") flags.push("--links allow");
  if (a.wait === false) flags.push("--no-wait");
  else if (a.deadline) flags.push(`--deadline ${a.deadline}`);
  const head =
    source.origin === "template" ? `--template ${quote(source.selector)}` : quote(source.selector);
  const cli = `pe-revit doc open ${head} ${flags.join(" ")}`.trim();

  const request = {
    source: source.selector,
    ...(source.origin === "template" ? { template: true } : {}),
    into:
      target.kind === "reuse"
        ? {
            session: target.session.name
              ? { id: target.session.name }
              : { pid: target.session.pid },
          }
        : target.kind === "start"
          ? {
              start: {
                year: target.year,
                posture: background ? "background" : "foreground",
                addins,
              },
            }
          : null,
    window: background ? "headless" : windowed,
    ...(detachable ? { detach: !!(a.detach || by === "pea") } : {}),
    ...(crossing ? { upgrade: !!a.upgrade } : {}),
    ...(cloud ? { unsynced: a.unsynced ?? (source.unsynced ? null : "keep") } : {}),
    ...(source.links ? { links: a.links ?? "refuse" } : {}),
    wait: a.wait === false ? false : { deadlineSeconds: a.deadline ?? 120 },
  };

  return { ask: a, source, already, target, targetWhy, facets, refusals, cli, request };
}

export function answer(a: OpenAsk, key: FlagKey, value: string): OpenAsk {
  switch (key) {
    case "into":
      return {
        ...a,
        upgrade: undefined,
        into: value.startsWith("start:")
          ? { kind: "start", year: Number(value.slice(6)) }
          : value === "auto"
            ? { kind: "auto" }
            : { kind: "session", session: value },
      };
    case "posture":
      return { ...a, posture: value as OpenAsk["posture"] };
    case "addins":
      return { ...a, addins: value as OpenAsk["addins"] };
    case "window":
      return { ...a, window: value as OpenAsk["window"] };
    case "detach":
      return { ...a, detach: value === "detach" };
    case "upgrade":
      return { ...a, upgrade: value === "upgrade" };
    case "unsynced":
      return { ...a, unsynced: value as OpenAsk["unsynced"] };
    case "links":
      return { ...a, links: value as OpenAsk["links"] };
    case "wait":
      return value === "no-wait"
        ? { ...a, wait: false, deadline: undefined }
        : { ...a, wait: undefined, deadline: value === "120" ? undefined : Number(value) };
  }
}

export const runnable = (plan: OpenPlan) => !plan.already && plan.refusals.length === 0;
export const docsOf = (world: World, session: string) =>
  world.docs.filter((d) => d.session === session);
export const sessionOf = (world: World, key: string) => world.sessions.find((s) => s.key === key);
export const sourceOf = (world: World, key: string) => world.sources.find((s) => s.key === key);
export const acquisitionOf = (world: World, id?: string) =>
  id ? world.acquisitions.find((a) => a.id === id) : undefined;

/** One worst-first state word per document. Bold is unsaved local state (house rule 6). */
export function docState(doc: OpenDoc): {
  word: string;
  tone?: "caution" | "pea" | "alarm";
  bold?: boolean;
} {
  const h = doc.holdings;
  if (doc.acquisition)
    return { word: doc.modified ? "Pea’s copy · changed" : "Pea’s copy", tone: "pea" };
  if (h?.requesters.length)
    return { word: `${h.requesters.length} borrow request`, tone: "alarm", bold: true };
  if (doc.modified)
    return { word: h?.unsavedChanges ? `${h.unsavedChanges} unsaved` : "unsaved", bold: true };
  if (h?.savedNotSynced) return { word: "saved · not synced", tone: "caution" };
  if (doc.persistence === "detached") return { word: "detached" };
  return { word: "saved" };
}

export interface CloudNode {
  readonly key: string;
  readonly label: string;
  readonly depth: "hub" | "project" | "folder";
  readonly children: readonly (CloudNode | Source)[];
}

export function cloudTree(sources: readonly Source[]): readonly CloudNode[] {
  const cloud = sources.filter((s) => s.cloud);
  const group = <T>(items: readonly T[], of: (item: T) => string) =>
    [...new Set(items.map(of))].map((name) => [name, items.filter((i) => of(i) === name)] as const);
  return group(cloud, (s) => s.cloud!.hub).map(([hub, inHub]) => ({
    key: `hub:${hub}`,
    label: hub,
    depth: "hub",
    children: group(inHub, (s) => s.cloud!.project).map(([project, inProject]) => ({
      key: `project:${hub}/${project}`,
      label: project,
      depth: "project",
      children: group(inProject, (s) => s.cloud!.folder).map(([folder, models]) => ({
        key: `folder:${hub}/${project}/${folder}`,
        label: folder,
        depth: "folder",
        children: models,
      })),
    })),
  }));
}

/** Cross-plane deep links carrying ?place= (Muse Option C). */
export function planeHref(plane: "sheet" | "family" | "standards", placeKey: string): string {
  const base =
    plane === "sheet"
      ? "/proto-r2-sheet"
      : plane === "family"
        ? "/proto-r2-family"
        : "/proto-r2-standards";
  return `${base}?place=${encodeURIComponent(placeKey)}`;
}

/**
 * Prototype model for Open / Sessions / Documents (cleanroom round, 2026-12-13). These shapes are
 * the proposed `machine.read` and `open.plan` contract in REVIT-AX-PROPOSAL.md, not today's
 * `instances.*` wire shapes. Everything here is fixture-backed: nothing calls the host.
 */

export type Year = 2024 | 2025 | 2026 | 2027;
export const INSTALLED: readonly Year[] = [2024, 2025, 2026];
export type By = "you" | "pea";

/** One refusal, the SDK's code first: plain words for the person, the raw detail one press away. */
export interface Refusal {
  readonly code: string;
  readonly says: string;
  readonly fix?: string;
  readonly detail?: string;
}

export interface RevitDialog {
  readonly id: string;
  readonly title: string;
  readonly body: string;
  readonly buttons: readonly string[];
  /** The SDK's in-process receiver can press it. Without one (a pre-load trust prompt) only Revit can. */
  readonly receiver: boolean;
  readonly blocksBoot: boolean;
  readonly observedSec: number;
}

export type Health = "idle" | "running" | "starting" | "dialog" | "boot-blocked" | "stalled";

export interface Session {
  readonly key: string;
  /** `--id`. Null for a Revit started from its icon, addressed by `--pid`. */
  readonly name: string | null;
  readonly year: Year;
  readonly pid: number;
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
  readonly worktree?: string;
}

export interface Holdings {
  readonly readAgo: string;
  /** Null is unknown, never zero. */
  readonly unsavedChanges: number | null;
  readonly savedNotSynced: boolean | null;
  readonly borrowed: number | null;
  readonly worksets: readonly string[];
  readonly centralChanges: number | null;
  readonly requesters: readonly { who: string; wants: string }[];
}

export interface OpenDoc {
  readonly openId: string;
  readonly session: string;
  readonly source: string;
  readonly title: string;
  readonly persistence: "local" | "cloud" | "detached" | "new";
  readonly workshared: boolean;
  readonly active: boolean;
  readonly window: "windowed" | "headless";
  readonly modified: boolean;
  /** Null until someone inspects: `doc list --holdings` is a costly read. */
  readonly holdings: Holdings | null;
  readonly acquisition?: string;
  readonly upgradedFrom?: Year;
}

export interface Source {
  readonly key: string;
  readonly title: string;
  readonly origin: "local" | "cloud" | "template";
  readonly ext: "rvt" | "rfa" | "rte" | "rft";
  /** The SDK `doc open` source: the exact path or `cld://` identity, never a bare title. */
  readonly selector: string;
  readonly where: string;
  readonly savedYear: Year | null;
  readonly savedYearFailure?: string;
  readonly workshared: boolean;
  readonly recentIn: readonly Year[];
  readonly lastOpened: string | null;
  /** Unsynced work saved in this machine's cloud cache, when the plan read found any. */
  readonly unsynced?: { readonly changes: number; readonly savedAgo: string };
  readonly links?: readonly { readonly name: string; readonly missing: boolean }[];
  readonly cloud?: { readonly hub: string; readonly project: string; readonly folder: string };
}

export interface Acquisition {
  readonly id: string;
  readonly source: string;
  readonly openId: string | null;
  readonly session: string;
  readonly task: string;
  readonly baseline: string;
  readonly work: string;
  readonly changes: number;
  readonly state: "working" | "handed-over" | "released";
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
  readonly sessions: readonly Session[];
  readonly docs: readonly OpenDoc[];
  readonly sources: readonly Source[];
  readonly acquisitions: readonly Acquisition[];
  readonly tape: readonly Receipt[];
}

/* ── The open ask and its plan ──────────────────────────────────────────────────────────────── */

export type Into =
  | { readonly kind: "auto" }
  | { readonly kind: "session"; readonly session: string }
  | { readonly kind: "start"; readonly year: Year };

/** What a person or Pea says. Every field but `source` is optional: the plan answers the rest. */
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
export const ask = (source: string, over: Partial<OpenAsk> = {}): OpenAsk => ({
  source,
  into: { kind: "auto" },
  ...over,
});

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

export interface Choice {
  readonly value: string;
  readonly label: string;
  /** What choosing it does, in one clause. */
  readonly does: string;
  readonly refusal?: string;
}

/**
 * One SDK flag as the plan sees it for this source and target. `state` is the disclosure rule:
 * `ask` has no safe default and must be answered; `hazard` took a default that hides something worth
 * a look; `set` was chosen; `default` is quiet; `na` cannot apply here and says why.
 */
export interface Facet {
  readonly key: FlagKey;
  readonly label: string;
  readonly state: "ask" | "hazard" | "set" | "default" | "na";
  readonly value: string;
  /** The word that sits in the sentence. */
  readonly word: string;
  readonly why: string;
  readonly choices: readonly Choice[];
}

export interface OpenPlan {
  readonly ask: OpenAsk;
  readonly source: Source;
  /** Already open: the plan is to go to it (or reload latest), never to open it twice. */
  readonly already: { readonly doc: OpenDoc; readonly session: Session } | null;
  readonly target:
    | { readonly kind: "reuse"; readonly session: Session }
    | { readonly kind: "start"; readonly year: Year }
    | { readonly kind: "none" };
  readonly targetWhy: string;
  readonly facets: readonly Facet[];
  readonly refusals: readonly Refusal[];
  readonly cli: string;
  readonly request: Record<string, unknown>;
}

export const yy = (year: number) => `R${String(year).slice(2)}`;
export const sessionLabel = (s: Session) => s.name ?? `pid ${s.pid}`;
export const sessionWord = (s: Session) =>
  `${yy(s.year)} ${s.owner === "pea" ? "Pea’s" : s.custody === "foreign" ? "foreign" : "yours"}`;
const quote = (text: string) => (/\s/.test(text) ? `"${text}"` : text);
const sessionArg = (s: Session) => (s.name ? `--id ${s.name}` : `--pid ${s.pid}`);

export const REFUSALS = {
  newer: (source: Source, year: Year): Refusal => ({
    code: "doc.saved-in-newer-revit",
    says: `${source.title} was saved in Revit ${source.savedYear}; Revit ${year} cannot open a newer file.`,
    fix: `Open it in Revit ${source.savedYear} or later.`,
    detail: `savedYear=${source.savedYear} targetYear=${year}\nRevit never opens a file saved by a later release.`,
  }),
  notInstalled: (source: Source): Refusal => ({
    code: "session.year-not-installed",
    says: `No installed Revit is new enough: this file was saved in Revit ${source.savedYear}.`,
    fix: `Installed here: ${INSTALLED.join(", ")}.`,
    detail: `installedYears=[${INSTALLED.join(",")}] savedYear=${source.savedYear}`,
  }),
  yearUnknown: (source: Source): Refusal => ({
    code: "doc.saved-year-unread",
    says: "The file’s saved Revit year could not be read, so no Revit is picked for you.",
    fix: "Choose a Revit year.",
    detail: source.savedYearFailure,
  }),
  mismatch: (source: Source, year: Year): Refusal => ({
    code: "session.year-mismatch",
    says: `Opening a Revit ${source.savedYear} file in Revit ${year} upgrades it in memory. Saving afterwards is one-way.`,
    fix: "Say upgrade, or pick the file’s own year.",
    detail: `savedYear=${source.savedYear} targetYear=${year} requires --upgrade`,
  }),
  unsynced: (source: Source): Refusal => ({
    code: "doc.unsynced-required",
    says: `This machine holds ${source.unsynced?.changes} unsynced changes to ${source.title}, saved ${source.unsynced?.savedAgo}. Keep them or discard them: there is no default.`,
    detail: "cloud open requires --unsynced keep|discard",
  }),
  links: (source: Source): Refusal => ({
    code: "doc.links-missing",
    says: `${source.links?.filter((l) => l.missing).length} linked files are missing: ${source.links
      ?.filter((l) => l.missing)
      .map((l) => l.name)
      .join(", ")}.`,
    fix: "Allow opening without them, or restore the files.",
    detail: "missing links refuse unless --links allow",
  }),
  blocked: (s: Session): Refusal => ({
    code: s.health === "boot-blocked" ? "session.boot-blocked" : "session.dialog-waiting",
    says: `${sessionLabel(s)} is waiting on “${s.dialogs[0]?.title ?? "a dialog"}” and cannot take an open.`,
    fix: "Answer the dialog, or pick another Revit.",
    detail: `pid=${s.pid} dialog="${s.dialogs[0]?.title}" observed ${s.dialogs[0]?.observedSec}s ago`,
  }),
  foreign: (s: Session): Refusal =>
    s.refusal ?? { code: "session.foreign-root", says: "Another checkout owns this Revit." },
} as const;

const usable = (s: Session) =>
  s.custody !== "foreign" && s.health !== "boot-blocked" && s.health !== "dialog";

/**
 * The plan read: stateless, costs no Revit time, and never launches. It resolves the target, lists
 * every flag with whether it applies and why, and names each refusal the run would hit, before the
 * press instead of after the launch.
 */
export function planOpen(world: World, a: OpenAsk, by: By = "you"): OpenPlan {
  const source = world.sources.find((s) => s.key === a.source)!;
  const held = world.docs.find((d) => d.source === source.key && !d.acquisition);
  const already = held
    ? { doc: held, session: world.sessions.find((s) => s.key === held.session)! }
    : null;
  const refusals: Refusal[] = [];
  const saved = source.savedYear;

  /* Target. */
  const mine = world.sessions.filter((s) => (by === "pea" ? s.owner === "pea" : s.owner === "you"));
  const match = mine.find((s) => s.year === saved && usable(s));
  let target: OpenPlan["target"] = { kind: "none" };
  let targetWhy = "";
  if (a.into.kind === "session") {
    const s = world.sessions.find((x) => x.key === (a.into as { session: string }).session)!;
    target = { kind: "reuse", session: s };
    targetWhy = "you picked this Revit";
    if (s.custody === "foreign") refusals.push(REFUSALS.foreign(s));
    else if (!usable(s)) refusals.push(REFUSALS.blocked(s));
  } else if (a.into.kind === "start") {
    target = { kind: "start", year: a.into.year };
    targetWhy = "you asked for a new Revit";
  } else if (saved === null) {
    refusals.push(REFUSALS.yearUnknown(source));
    targetWhy = "saved year unread";
  } else if (!INSTALLED.includes(saved)) {
    refusals.push(REFUSALS.notInstalled(source));
    targetWhy = `Revit ${saved} is not installed`;
  } else if (match) {
    target = { kind: "reuse", session: match };
    targetWhy = `already running, same year as the file`;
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

  if (year && saved && year < saved) refusals.push(REFUSALS.newer(source, year));

  /* Facets: every flag, each with its applicability. */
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
            ? "hazard" // the default is right, but running it adopts a Revit nobody adopted yet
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
                ? REFUSALS.newer(source, s.year).says
                : undefined,
      })),
      ...INSTALLED.map((y) => ({
        value: `start:${y}`,
        label: `Start Revit ${y}`,
        does: saved && y > saved ? `upgrades from ${saved} in memory` : "a new process, about 40 s",
        refusal: saved && y < saved ? REFUSALS.newer(source, y).says : undefined,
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
        : `private startup is not proven on Revit ${year}; the usual add-in folders load`,
    choices: [
      {
        value: "private",
        label: "Private",
        does: "only Pe’s add-ins; nothing else can prompt",
        refusal: privateOk || !starting ? undefined : `Not available on Revit ${year}`,
      },
      { value: "all", label: "All add-ins", does: "an unsigned add-in may prompt at boot" },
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
        does: "an independent copy, worksets preserved; cannot sync back",
      },
    ],
  });

  const crossing = !!(year && saved && year > saved);
  if (crossing && !a.upgrade) refusals.push(REFUSALS.mismatch(source, year as Year));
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
        does: `opens as Revit ${year}; the file on disk is untouched until saved`,
      },
    ],
  });

  const cloud = source.origin === "cloud";
  const pending = cloud && !!source.unsynced && !a.unsynced;
  if (pending) refusals.push(REFUSALS.unsynced(source));
  facets.push({
    key: "unsynced",
    label: "Unsynced work",
    state: !cloud ? "na" : pending ? "ask" : a.unsynced ? "set" : "default",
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
        : "the plan read found no unsynced work in this machine’s cache, so keep is exact",
    choices: [
      { value: "keep", label: "Keep", does: "opens this machine’s copy with its unsynced work" },
      {
        value: "discard",
        label: "Discard",
        does: source.unsynced
          ? `drops ${source.unsynced.changes} changes and opens the cloud’s latest`
          : "opens the cloud’s latest",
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
        : `${source.links.length} of ${source.links.length} linked files found before opening`,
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
      {
        value: "no-wait",
        label: "Do not wait",
        does: "returns a request id; read the result later",
      },
    ],
  });

  /* The same ask as the SDK's own command line. */
  const flags: string[] = [];
  if (target.kind === "reuse") flags.push(sessionArg(target.session));
  if (target.kind === "start") {
    flags.push("--start", `--year ${String(target.year).slice(2)}`);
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

/** Apply one facet choice to an ask. The sentence, the checklist, the grid and the bar all edit through this. */
export function answer(a: OpenAsk, key: FlagKey, value: string): OpenAsk {
  switch (key) {
    case "into":
      return {
        ...a,
        upgrade: undefined,
        into: value.startsWith("start:")
          ? { kind: "start", year: Number(value.slice(6)) as Year }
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

export const facet = (plan: OpenPlan, key: FlagKey) => plan.facets.find((f) => f.key === key)!;
export const asks = (plan: OpenPlan) => plan.facets.filter((f) => f.state === "ask");
export const runnable = (plan: OpenPlan) => !plan.already && plan.refusals.length === 0;

/** Which session and documents a thing touches, for the views that draw relations. */
export const docsOf = (world: World, session: string) =>
  world.docs.filter((d) => d.session === session);
export const sessionOf = (world: World, key: string) => world.sessions.find((s) => s.key === key);
export const sourceOf = (world: World, key: string) => world.sources.find((s) => s.key === key);
export const acquisitionOf = (world: World, id?: string) =>
  id ? world.acquisitions.find((a) => a.id === id) : undefined;

/** A document's one state word, worst first. Bold is unsaved local state (house rule 6). */
export function docState(doc: OpenDoc): { word: string; tone?: "caution" | "pea"; bold?: boolean } {
  const h = doc.holdings;
  if (doc.acquisition)
    return { word: doc.modified ? "Pea’s copy · changed" : "Pea’s copy", tone: "pea" };
  if (doc.modified)
    return { word: h?.unsavedChanges ? `${h.unsavedChanges} unsaved` : "unsaved", bold: true };
  if (h?.savedNotSynced) return { word: "saved, not synced", tone: "caution" };
  if (doc.persistence === "detached") return { word: "detached" };
  return { word: "saved" };
}

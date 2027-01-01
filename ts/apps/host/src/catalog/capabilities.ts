import {
  discoveryMachine,
  type Capability,
  type CapabilityCatalog,
  type CapabilitySearch,
  type DocumentKey,
  type Machine,
} from "@pe/host-contracts/agent";
import type { CapabilitySourceStatus } from "./capability-source-status.ts";

import { scriptSourceRevision } from "../script-revision.ts";
import type { HostSessionScope } from "@pe/host-contracts/operation-types";
import { isDeepStrictEqual } from "node:util";
import {
  emptyContent,
  hasCatalogTarget,
  inSession,
  noRibbon,
  ready,
  scopeKey,
  source,
  targetRequired,
  unknown,
  type Entry,
  type PageBinding,
  type ScopedPages,
  type Source,
} from "./capability-scope.ts";
import type { HostWorkRegistration } from "@pe/host-contracts/agent";

import { pageEntries, skillRow, type PageSources } from "@pe/product-catalog/page-entries";
import type { SkillSnapshot } from "@pe/product-catalog/skill-snapshot";
import { recentsSource } from "./capability-readings.ts";
const CATALOG_SCOPES = 8;
const HELD_REFRESH_MS = 5_000;
const REVIT_REFRESH_MS = 15_000;
const REVIT_EDIT_SETTLE_MS = 1_500;

export interface CapabilityCatalogSource {
  read(scope?: HostSessionScope, revalidateRevit?: boolean): Promise<CapabilityCatalog>;
  search(
    scope: HostSessionScope,
    mode: "revit" | "actions",
    revalidate?: boolean,
  ): Promise<CapabilitySearch>;
  changed(event: CatalogChange): Promise<void>;
  observe(listener: () => void, scope?: HostSessionScope): () => void;
  revitCommandIcon(hash: string): Buffer | null;
}

export type CapabilityContent = Pick<
  PageSources,
  "packages" | "skills" | "pages" | "scriptIcons"
> & {
  diagnostics: CapabilityCatalog["diagnostics"];
  sources?: Partial<Pick<CapabilityCatalog["sources"], "packages" | "skills" | "pages">>;
};

export type ListedRows = { rows: readonly Capability[]; status: CapabilitySourceStatus };
export type RevitCommandListing = ListedRows & {
  bridgeSessionId?: string;
  icons?: ReadonlyMap<string, Buffer>;
};
type CatalogChange =
  | { kind: "content" }
  | { kind: "connected" | "disconnected"; sessionId: string }
  | { kind: "documents" | "edits"; sessionId: string; documentKeys?: readonly DocumentKey[] };
export type NativeRows = {
  operations?: readonly { key: string }[];
  bridgeSessionId?: string;
  bridgeCatalogError?: string;
};
export function createCapabilityCatalogSource(options: {
  readOps: (scope: HostSessionScope) => Promise<NativeRows>;
  readRecents: () => Promise<unknown>;
  routes: () => readonly HostWorkRegistration["spec"][];
  machine: () => Machine;
  content?: () => Promise<CapabilityContent>;
  firmStatus?: () => CapabilitySourceStatus;
  projectSkills?: () => Promise<{
    skills: readonly SkillSnapshot[];
    status?: CapabilitySourceStatus;
  }>;
  pageScope?: (scope: HostSessionScope) => Promise<PageBinding | undefined>;
  pages?: (scope: HostSessionScope, pointer: string) => Promise<ListedRows>;
  revitCommands?: (scope: HostSessionScope) => Promise<RevitCommandListing>;
}): CapabilityCatalogSource {
  const entries = new Map<string, Entry>();
  const recents = recentsSource(options.readRecents);
  let trimScheduled = false;
  function scheduleTrim() {
    if (trimScheduled) return;
    trimScheduled = true;
    queueMicrotask(trim);
  }

  function trim() {
    trimScheduled = false;
    const idle = [...entries].filter(
      ([, entry]) =>
        !entry.uses &&
        !entry.readers.size &&
        !Object.values(entry.parts).some((part) => part.flight),
    );
    for (const [key] of idle.slice(0, Math.max(0, idle.length - CATALOG_SCOPES)))
      entries.delete(key);
  }

  function entryFor(scope: HostSessionScope): Entry {
    const key = scopeKey(scope);
    const entry = entries.get(key) ?? {
      scope,
      parts: {
        native: source<NativeRows>(),
        content: source<CapabilityContent>(),
        pages: source<ScopedPages | undefined>(),
        revit: source<RevitCommandListing>(),
      },
      readers: new Map(),
      uses: 0,
    };
    entries.delete(key);
    entries.set(key, entry);
    return entry;
  }

  async function use<T>(scope: HostSessionScope, read: (entry: Entry) => Promise<T>): Promise<T> {
    const entry = entryFor(scope);
    entry.uses++;
    try {
      return await read(entry);
    } finally {
      entry.uses--;
      scheduleTrim();
    }
  }

  const notify = (entry: Entry) => {
    for (const [token, listener] of [...entry.readers]) {
      if (!entry.readers.has(token)) continue;
      try {
        listener();
      } catch (error) {
        console.error("Capability catalog observer failed", error);
      }
    }
  };

  const pageBinding = async (scope: HostSessionScope) => {
    if (!hasCatalogTarget(scope) || !options.pageScope) return;
    try {
      return await options.pageScope(scope);
    } catch {
      return undefined;
    }
  };
  const pagePointer = async (scope: HostSessionScope) =>
    hasCatalogTarget(scope) && options.pageScope ? (await pageBinding(scope))?.pointer : null;

  const reads = {
    native: async (scope: HostSessionScope): Promise<NativeRows> => {
      if (!hasCatalogTarget(scope)) return { bridgeCatalogError: targetRequired };
      return options.readOps(scope).catch((error) => ({
        bridgeCatalogError: `did not answer: ${message(error)}`,
      }));
    },
    content: async (): Promise<CapabilityContent> => {
      try {
        return await (options.content?.() ?? emptyContent);
      } catch (error) {
        const problem = unknown(message(error));
        return { ...emptyContent, sources: { packages: problem, skills: problem, pages: problem } };
      }
    },
    pages: async (scope: HostSessionScope): Promise<ScopedPages | undefined> => {
      const binding = await pageBinding(scope);
      if (!binding) return;
      if (!binding.pointer || !options.pages) return { ...binding, rows: [], status: ready };
      try {
        return { ...(await options.pages(scope, binding.pointer)), ...binding };
      } catch (error) {
        return { ...binding, rows: [], status: unknown(message(error)) };
      }
    },
    revit: async (scope: HostSessionScope): Promise<RevitCommandListing> => {
      if (!hasCatalogTarget(scope)) return noRibbon(targetRequired);
      try {
        return await (options.revitCommands?.(scope) ??
          noRibbon("The Revit command source is unavailable."));
      } catch (error) {
        return noRibbon(message(error));
      }
    },
  };

  function refresh<T>(
    entry: Entry,
    part: Source<T>,
    read: (scope: HostSessionScope) => Promise<T>,
  ): Promise<void> {
    return (part.flight ??= Promise.resolve().then(async () => {
      for (;;) {
        const revision = part.wanted;
        const started = Date.now();
        const value = await read(entry.scope);
        if (revision !== part.wanted) continue;
        const previous = part.sample;
        const unchanged = previous && isDeepStrictEqual(previous.value, value);
        const before = !unchanged || pending(part) ? observedRows(entry) : undefined;
        part.sample = { value: unchanged ? previous.value : value, at: Date.now() };
        const { edited } = part;
        if (edited)
          part.edited =
            edited.last < started
              ? undefined
              : { ...edited, first: Math.max(edited.first, started) };
        part.settled = revision;
        publish(entry, before);
        if (part.settled !== part.wanted) continue;
        part.flight = undefined;
        scheduleTrim();
        return;
      }
    }));
  }

  function invalidateSource<T>(
    entry: Entry,
    part: Source<T>,
    read: (scope: HostSessionScope) => Promise<T>,
    withdraw?: T,
  ) {
    part.wanted++;
    if (withdraw !== undefined) part.sample = { value: withdraw, at: Date.now() };
    return refresh(entry, part, read);
  }

  const due = <T>(part: Source<T>, ms = HELD_REFRESH_MS) =>
    !part.sample || Date.now() - part.sample.at >= ms;
  const seen = <T>(part: Source<T>) => part.sample !== undefined || part.flight !== undefined;

  async function commands(entry: Entry, revalidate = false, waitForFirst = true) {
    if (!options.revitCommands || !hasCatalogTarget(entry.scope)) return;
    const part = entry.parts.revit;
    if (revalidate) await refresh(entry, part, reads.revit);
    else if (
      due(
        part,
        part.sample?.value.status.state === "unknown" ? HELD_REFRESH_MS : REVIT_REFRESH_MS,
      ) ||
      (part.edited && Date.now() - part.edited.first >= REVIT_EDIT_SETTLE_MS)
    ) {
      const task = refresh(entry, part, reads.revit);
      if (!part.sample && waitForFirst) await task;
    }
  }

  const pending = <T>(part: Source<T>) => part.settled !== part.wanted;
  function ribbonRows(entry: Entry) {
    if (!options.revitCommands) return;
    const part = entry.parts.revit;
    const sample = part.sample?.value;
    if (sample) return sample;
    return noRibbon(hasCatalogTarget(entry.scope) ? "Reading Revit commands." : targetRequired);
  }

  function readParts(entry: Entry) {
    const { native, content, pages } = entry.parts;
    const cold: Promise<void>[] = [];
    if (!native.sample) cold.push(refresh(entry, native, reads.native));
    else if (hasCatalogTarget(entry.scope) && native.sample.value.bridgeCatalogError && due(native))
      void refresh(entry, native, reads.native);
    if (!content.sample) cold.push(refresh(entry, content, reads.content));
    if (hasCatalogTarget(entry.scope) && options.pages) {
      if (!pages.sample) cold.push(refresh(entry, pages, reads.pages));
      else if (due(pages)) void refresh(entry, pages, reads.pages);
    }
    return Promise.all(cold);
  }

  function scopedRows(entry: Entry, pointer: string | null | undefined, revit?: ListedRows) {
    const { scope } = entry;
    const native = entry.parts.native.sample?.value;
    const content = entry.parts.content.sample?.value ?? emptyContent;
    const contentStatus = entry.parts.content.sample ? ready : unknown("Reading contributions.");
    const previousPages = entry.parts.pages.sample?.value;
    const pages = pointer && previousPages?.pointer === pointer ? previousPages : undefined;
    const pageRows = pointer === null ? content.pages : pages?.rows;
    const pageSource =
      pointer === null ? entry.parts.content : pages ? entry.parts.pages : undefined;
    const checkingPages = !!pageSource?.sample && pageSource.settled !== pageSource.wanted;
    const checkingStatus = unknown("Checking this Page again.");
    const availabilityKnown =
      native !== undefined && !native.bridgeCatalogError && !pending(entry.parts.native);
    let projection = entry.projection;
    if (
      !projection ||
      projection.native !== native ||
      projection.content !== content ||
      projection.pages !== pageRows ||
      projection.checkingPages !== checkingPages ||
      projection.availabilityKnown !== availabilityKnown
    ) {
      projection = entry.projection = {
        native,
        content,
        pages: pageRows,
        checkingPages,
        availabilityKnown,
        rows: pageEntries(
          {
            ...content,
            pages: checkingPages
              ? pageRows?.map((page) => ({ ...page, availability: checkingStatus }))
              : pageRows,
          },
          scriptSourceRevision,
        ),
      };
    }
    return {
      bridgeSessionId: native?.bridgeSessionId,
      sources: {
        "route registry": ready,
        catalog: availabilityKnown
          ? ready
          : unknown(
              native?.bridgeCatalogError ??
                (hasCatalogTarget(scope) ? "Reading native operations." : targetRequired),
            ),
        packages: content.sources?.packages ?? contentStatus,
        skills: content.sources?.skills ?? contentStatus,
        pages: checkingPages
          ? checkingStatus
          : (pages?.status ??
            (pointer === null
              ? (content.sources?.pages ?? contentStatus)
              : pointer
                ? unknown("Reading Pages for this project.")
                : unknown("The Page target is unavailable."))),
        ...(revit ? { "Revit commands": revit.status } : {}),
      },
      diagnostics: content.diagnostics,
      capabilities: [...projection.rows, ...(revit?.rows ?? [])],
    };
  }

  function observedRows(entry: Entry) {
    if (!entry.readers.size) return;
    const pointer =
      hasCatalogTarget(entry.scope) && options.pageScope
        ? entry.parts.pages.sample?.value?.pointer
        : null;
    return scopedRows(entry, pointer, ribbonRows(entry));
  }

  function publish(entry: Entry, before: ReturnType<typeof observedRows>) {
    if (before && !isDeepStrictEqual(before, observedRows(entry))) notify(entry);
  }

  function currentRows(entry: Entry, pointer: string | null | undefined) {
    if (pointer && entry.parts.pages.sample?.value?.pointer !== pointer && options.pages)
      void refresh(entry, entry.parts.pages, reads.pages);
    return scopedRows(entry, pointer, ribbonRows(entry));
  }

  async function changed(event: CatalogChange) {
    const tasks: Promise<void>[] = [];
    const affected: { entry: Entry; before: ReturnType<typeof observedRows> }[] = [];
    for (const entry of entries.values()) {
      if (
        event.kind !== "content" &&
        (!hasCatalogTarget(entry.scope) ||
          !inSession(entry, event.sessionId) ||
          ("documentKeys" in event &&
            event.documentKeys &&
            !event.documentKeys.some((key) => key === entry.scope.documentKey)))
      )
        continue;
      const count = tasks.length;
      const before = observedRows(entry);
      const { native, content, pages, revit } = entry.parts;
      if (event.kind === "content") {
        if (seen(content)) tasks.push(invalidateSource(entry, content, reads.content));
        if (seen(pages)) tasks.push(invalidateSource(entry, pages, reads.pages));
      } else {
        const nativeSample = native.sample?.value;
        const ribbonSample = revit.sample?.value;
        if (event.kind === "connected") {
          if (!nativeSample?.bridgeSessionId || nativeSample.bridgeCatalogError)
            tasks.push(invalidateSource(entry, native, reads.native));
          if (
            options.revitCommands &&
            (!ribbonSample?.bridgeSessionId || ribbonSample.status.state === "unknown")
          )
            tasks.push(invalidateSource(entry, revit, reads.revit));

          const pageSample = pages.sample?.value;
          if (
            options.pageScope &&
            (!pageSample?.bridgeSessionId || pageSample.status.state === "unknown")
          )
            tasks.push(refresh(entry, pages, reads.pages));
          if (tasks.length !== count) affected.push({ entry, before });
          continue;
        }
        if (event.kind === "disconnected") {
          const reason = "The Revit bridge attachment disconnected.";
          tasks.push(
            invalidateSource(
              entry,
              native,
              reads.native,
              nativeSample?.bridgeSessionId === event.sessionId
                ? { bridgeCatalogError: reason }
                : undefined,
            ),
          );
          if (options.revitCommands)
            tasks.push(
              invalidateSource(
                entry,
                revit,
                reads.revit,
                ribbonSample?.bridgeSessionId === event.sessionId ? noRibbon(reason) : undefined,
              ),
            );
          if (seen(pages)) {
            pages.sample = undefined;
            tasks.push(invalidateSource(entry, pages, reads.pages));
          }
        } else {
          tasks.push(invalidateSource(entry, native, reads.native));
          if (options.revitCommands) {
            if (event.kind === "edits") {
              const now = Date.now();
              revit.edited = { first: revit.edited?.first ?? now, last: now };
            } else
              tasks.push(
                invalidateSource(
                  entry,
                  revit,
                  reads.revit,
                  revit.sample ? noRibbon("Reading Revit commands.") : undefined,
                ),
              );
          }
          if (options.pageScope) tasks.push(invalidateSource(entry, pages, reads.pages));
        }
      }
      if (tasks.length !== count) affected.push({ entry, before });
    }
    for (const { entry, before } of affected) publish(entry, before);
    await Promise.all(tasks);
  }

  return {
    changed,
    observe: (listener, scope = {}) => {
      const entry = entryFor(scope);
      const token = {};
      entry.readers.set(token, listener);
      if (entry.readers.size === 1) void commands(entry, false, false);
      entry.timer ??= setInterval(() => {
        if (hasCatalogTarget(scope)) {
          const { native, pages } = entry.parts;
          if (native.sample?.value.bridgeCatalogError && due(native))
            void refresh(entry, native, reads.native);
          if (options.pages && due(pages)) void refresh(entry, pages, reads.pages);
          void commands(entry, false, false);
        }
      }, HELD_REFRESH_MS);
      entry.timer.unref();
      return () => {
        if (!entry.readers.delete(token) || entry.readers.size) return;
        clearInterval(entry.timer);
        entry.timer = undefined;
        scheduleTrim();
      };
    },
    search: (scope, mode, revalidate = false) =>
      use(scope, async (entry) => {
        if (mode === "revit") {
          await commands(entry, revalidate, revalidate);
          const revit = ribbonRows(entry);
          return {
            capabilities: [...(revit?.rows ?? [])],
            sources: {
              "Revit commands":
                revit?.status ?? unknown("The Revit command source is unavailable."),
            },
            diagnostics: [],
          };
        }
        void readParts(entry);
        const [pointer] = await Promise.all([pagePointer(scope), commands(entry, false, false)]);
        const rows = currentRows(entry, pointer);
        return {
          ...rows,
          capabilities: rows.capabilities.filter(
            ({ needs }) => hasCatalogTarget(scope) || needs === "nothing" || needs === "session",
          ),
        };
      }),
    revitCommandIcon: (hash) => {
      for (const { parts } of entries.values()) {
        const png = parts.revit.sample?.value.icons?.get(hash);
        if (png) return png;
      }
      return null;
    },
    read: (scope = {}, revalidateRevit = false) =>
      use(scope, async (entry) => {
        const [recent, project] = await Promise.all([
          recents(),
          options.projectSkills?.() ??
            Promise.resolve<{
              skills: readonly SkillSnapshot[];
              status?: CapabilitySourceStatus;
            }>({ skills: [] }),
          commands(entry, revalidateRevit),
          readParts(entry),
        ]);
        const scoped = currentRows(entry, await pagePointer(scope));
        const seen = new Set(scoped.capabilities.map((row) => row.key));
        const extra = project.skills.map(skillRow).filter((row) => !seen.has(row.key));
        return {
          ...scoped,
          capabilities: extra.length ? [...scoped.capabilities, ...extra] : scoped.capabilities,
          at: new Date().toISOString(),
          machine: discoveryMachine(options.machine()),
          recents: recent.recents,
          sources: {
            ...scoped.sources,
            recents: recent.status,
            ...(options.firmStatus ? { firm: options.firmStatus() } : {}),
            ...(project.status ? { project: project.status } : {}),
          },
        };
      }),
  };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

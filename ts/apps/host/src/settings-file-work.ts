/**
 * The Settings route's file Work doors (route:settings, ADR 0071 Seam 3): `settings.adopt` records a
 * tier file's saved bytes as its Work's basis, `settings.apply` lands the staged edits on that basis
 * through the tier writer (`writeSettingTier`) and confirms retirement via `home-write` evidence.
 */
import { readFileSync } from "node:fs";
import { Context, Effect, Option } from "effect";
import {
  canonicalRouteInput,
  HOME_SETTINGS_FILE,
  settingsCandidate,
  type FileAddress,
  type SettingTier,
  type WorkHandle,
} from "@pe/host-contracts/agent";
import type { SettingOwner } from "@pe/host-contracts/agent/setting-owners";
import { productPathNames } from "@pe/host-contracts/contracts";
import { sha256Hex } from "@pe/host-contracts/node/kinds";
import {
  defineCommand,
  defineWorkWrite,
  HomeRead,
  type HomesService,
  type RevitFleet,
  type Sha256,
} from "@pe/host-core";
import {
  confirmable,
  consumedWork,
  productIO,
  productRefusal,
  productTry,
  readProductWork,
} from "@pe/host-internal/product-command";
import { projectSettingsHomeId, readTier } from "@pe/host-internal/settings-files";
import { commands, tools } from "@pe/product-catalog/actions";
import { settingOwners } from "@pe/product-catalog/contracts";
import type { RouteWorkspace } from "@pe/runtime";
import type { HomesServices } from "./home-apply.ts";
import { resolveRibbonPage } from "./ribbon-settings.ts";
import { writeSettingTier } from "./tiered-settings.ts";

export interface SettingsFileDependencies {
  readonly homeRead?: HomeRead["Service"];
  readonly homes?: HomesService["Service"];
  readonly homesServices?: Context.Context<HomesServices>;
  readonly workspace?: RouteWorkspace;
  readonly projectPointers?: () => Promise<ReadonlyArray<string>>;
}

/** A Settings file Work's tier file: its declared owner, its tier, and the pointer its home names. */
const settingsFileOf = Effect.fn("SettingsFile.resolve")(function* (
  file: FileAddress,
  fleet: Pick<RevitFleet["Service"], "roster">,
  deps: SettingsFileDependencies = {},
) {
  const owner = HOME_SETTINGS_FILE.exec(file.path)?.[1] ?? "";
  if (!Object.hasOwn(settingOwners, owner))
    return yield* productRefusal(
      `${file.path} is not a declared ${productPathNames.homeSettingsDirectoryName}/<owner>.json file`,
    );
  if (file.home === "user" || file.home === "firm")
    return { owner, tier: file.home, pointer: null as string | null, expectedHomeId: undefined };
  // The settings route never holds a `pod:` file (`fileWorkRoute`); what is left is a project home.
  const id = file.home.slice("project:".length);
  let pointer: string | undefined;
  if (deps.projectPointers) {
    const pointers = yield* productIO("settings.pointers", deps.projectPointers);
    pointer = pointers.find((p) => projectSettingsHomeId(p) === id);
  }
  if (!pointer) {
    const homeRead = yield* HomeRead;
    const roster = yield* fleet.roster;
    for (const doc of roster.documents) {
      const home = yield* homeRead
        .projectHome(doc.act.key)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isSome(home) && home.value.homeId === id) {
        pointer = home.value.label;
        break;
      }
    }
  }
  if (!pointer)
    return yield* productRefusal(
      `The ${file.home} home does not resolve here; open its model first.`,
    );
  return { owner, tier: "project" as const, pointer, expectedHomeId: id };
});

/** The tier file as it stands: its path and exact bytes (`null` when absent). */
function settingsFileBytes(at: { owner: string; tier: SettingTier; pointer: string | null }) {
  const read = readTier(at.tier, at.owner, at.pointer);
  if (read.path === null) throw productRefusal(read.notFound ?? `No ${at.tier} home`);
  if (read.error !== undefined)
    throw productRefusal(`${read.path} can't be read, so it is kept as it is: ${read.error}`);
  const bytes = read.sha256 === null ? null : readFileSync(read.path, "utf8");
  // One read answers both: a file replaced between the two reads refuses rather than mixing them.
  if (bytes !== null && sha256Hex(bytes) !== read.sha256)
    throw productRefusal(`${read.path} changed while it was read; read it again.`);
  return { path: read.path, sha256: read.sha256, rawContent: bytes };
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const same = (a: unknown, b: unknown) =>
  a === undefined || b === undefined ? a === b : canonicalRouteInput(a) === canonicalRouteInput(b);

/**
 * The declared setting changes a candidate makes over its basis (`null` deletes). Any difference
 * no declared setting of this owner and tier accepts refuses, so Apply never drops an edit silently.
 */
function settingChanges(
  name: string,
  owner: SettingOwner,
  tier: SettingTier,
  before: Json,
  after: Json,
) {
  const changes: { path: string[]; value: unknown }[] = [];
  const visit = (path: string[], was: unknown, now: unknown) => {
    if (same(was, now)) return;
    if (owner.at(path)) {
      const value = now ?? null;
      if (!owner.accepts(path, value, tier))
        throw productRefusal(
          `No declared setting accepts ${name} ${path.join(".")} with that value at ${tier}.`,
        );
      return void changes.push({ path, value });
    }
    if ((isObject(was) || was === undefined) && (isObject(now) || now === undefined)) {
      for (const key of new Set([...Object.keys(was ?? {}), ...Object.keys(now ?? {})]))
        visit([...path, key], was?.[key], now?.[key]);
      return;
    }
    throw productRefusal(
      `No declared ${name} setting is at ${path.join(".")}; nothing was written.`,
    );
  };
  // `written` is the tier writer's own stamp, never an authored setting.
  const { written: _was, ...was } = before;
  const { written: _now, ...now } = after;
  visit([], was, now);
  return changes;
}

const fileHandleOf = (handle: WorkHandle | undefined) =>
  handle?.key.binding === "file"
    ? Effect.succeed({ ...handle, key: handle.key })
    : Effect.fail(productRefusal("Settings file Work is required"));

const parseJsonObject = (text: () => string) => {
  let json: unknown;
  try {
    json = JSON.parse(text().replace(/^\uFEFF/, ""));
  } catch (error) {
    throw productRefusal(error instanceof Error ? error.message : String(error));
  }
  if (!isObject(json)) throw productRefusal("Settings JSON must be an object");
  return json;
};

/**
 * route:settings' file Work doors (ADR 0071 Seam 3). `settings.adopt` records the file's saved bytes
 * as the Work's basis; `settings.apply` lands the staged edits through `writeSettingTier` (`HomesService.apply`),
 * confirming retirement with exact `home-write` evidence so concurrent edits survive untouched.
 */
export function settingsFileExecutors(
  fleet: Pick<RevitFleet["Service"], "roster">,
  deps: SettingsFileDependencies = {},
) {
  const publishSettings = (
    key: Extract<WorkHandle["key"], { binding: "file" }>,
    by: import("@pe/host-core").Writer,
    admissionId: string,
    patches: readonly import("@pe/host-contracts/agent").RouteStatePatch[],
    maxAttempts = 1,
  ) =>
    Effect.gen(function* () {
      if (!deps.workspace)
        return yield* productRefusal("Work storage is unavailable", "work.unavailable", 503);
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const live = yield* productIO("work.view", () => deps.workspace!.view(key, "settings"));
        const res = yield* productIO("work.publish", () =>
          deps.workspace!.publish(
            key,
            "settings",
            by,
            [...patches],
            live?.revision ?? 0,
            admissionId,
          ),
        );
        if (res.ok) return res;
      }
      return yield* productRefusal("Work publish refused", "work.publish");
    });

  const adopt = defineCommand(
    { key: "settings.adopt", input: commands["settings.adopt"].input },
    {
      bind: (input, ctx) =>
        Effect.gen(function* () {
          const handle = yield* fileHandleOf(input.work);
          const doc = yield* readProductWork(tools.settings.work.schema, handle);
          const at = yield* settingsFileOf(handle.key.file, fleet, deps);
          const saved = yield* productTry("settings.read", () => settingsFileBytes(at));
          if (input.sha256 !== undefined && input.sha256 !== saved.sha256)
            return yield* productRefusal(
              "The settings file changed; read it and adopt the current bytes",
            );
          if (!input.replaceEdits && Object.values(doc.fields).some((cell) => cell.edit))
            return yield* productRefusal(
              "Pending edits retain their original basis; explicitly replace edits to adopt another baseline",
            );
          return {
            prepared: {
              key: handle.key,
              by: ctx.by,
              admissionId: ctx.admissionId,
              // An absent file is a basis too: its edits stage over `{}` and Apply creates it.
              basis: {
                file: handle.key.file,
                rawContent: saved.rawContent ?? "{}",
                sha256: saved.sha256,
              },
            },
            claims: [],
            consumes: [
              consumedWork(handle, doc),
              { kind: "file" as const, probe: { path: saved.path }, expected: saved.sha256 },
            ],
            footprint: [],
          };
        }),
      run: (p) =>
        Effect.gen(function* () {
          yield* publishSettings(p.key, p.by, p.admissionId, [
            { path: ["basis"], value: p.basis },
            { path: ["fields"], value: {} },
          ]);
          const envelope = yield* productIO("work.read", () =>
            deps.workspace!.read(p.key, "settings"),
          );
          return { result: { envelope } };
        }),
    },
  );

  const apply = defineWorkWrite(
    { key: "settings.apply", input: commands["settings.apply"].input },
    {
      bind: (input, ctx) =>
        Effect.gen(function* () {
          const handle = yield* fileHandleOf(input.work);
          const doc = yield* readProductWork(tools.settings.work.schema, handle);
          const { basis } = doc;
          if (!basis)
            return yield* productRefusal(
              "Adopt the settings file's saved bytes before applying; this Work has no basis",
            );
          if (canonicalRouteInput(basis.file) !== canonicalRouteInput(handle.key.file))
            return yield* productRefusal("The Work's basis is another file");
          const at = yield* settingsFileOf(handle.key.file, fleet, deps);
          const owner = settingOwners[at.owner]!;
          if (owner.managedBy)
            return yield* productRefusal(
              `${at.owner} settings are managed through ${owner.managedBy}; apply them there.`,
            );
          const saved = yield* productTry("settings.read", () => settingsFileBytes(at));
          if (saved.sha256 !== basis.sha256)
            return yield* productRefusal(
              `${saved.path} changed since its basis was adopted; adopt the current bytes and review the edits again.`,
            );
          const changes = yield* productTry("settings.invalid", () =>
            settingChanges(
              at.owner,
              owner,
              at.tier,
              parseJsonObject(() => basis.rawContent),
              parseJsonObject(() => settingsCandidate(basis.rawContent, doc.fields)),
            ),
          );
          if (!changes.length)
            return yield* productRefusal("No declared setting changed; nothing to apply.");
          if (at.owner === "toolbar")
            for (const { value } of changes)
              if (value !== null)
                yield* productIO("settings.toolbar", () =>
                  resolveRibbonPage(at.tier, value, at.pointer),
                );
          const tokens = Object.entries(doc.fields).flatMap(([field, cell]) => {
            const token = cell.edit
              ? confirmable(ctx.mintConfirmation, handle, doc, ["fields", field])
              : undefined;
            return token ? [token] : [];
          });
          return {
            prepared: {
              key: handle.key,
              by: ctx.by,
              admissionId: ctx.admissionId,
              tokens,
              path: saved.path,
              pointer: at.pointer,
              request: {
                owner: at.owner,
                tier: at.tier,
                expectedSha256: basis.sha256,
                ...(at.expectedHomeId ? { expectedHomeId: at.expectedHomeId } : {}),
                changes,
              },
            },
            claims: [],
            consumes: [
              consumedWork(handle, doc),
              { kind: "file" as const, probe: { path: saved.path }, expected: basis.sha256 },
            ],
            footprint: [{ kind: "file" as const, path: saved.path }],
          };
        }),
      run: (p, step) =>
        Effect.gen(function* () {
          if (!deps.homesServices)
            return yield* productRefusal(
              "Homes services are unavailable on this host.",
              "homes.unavailable",
              503,
            );
          const wrote = yield* productIO("settings.write", () =>
            writeSettingTier(p.request, {
              services: deps.homesServices!,
              identity: p.by,
              pointer: p.pointer,
              expectedPath: p.path,
            }),
          );
          if (!wrote.ok)
            return yield* productRefusal(wrote.message, "settings.write", wrote.status);
          const { ok: _ok, seq, ...file } = wrote;
          yield* step.confirm(
            p.tokens.map((token) => ({
              token,
              evidence: {
                kind: "home-write" as const,
                seq,
                sha256: (file.sha256 || null) as Sha256 | null,
              },
            })),
          );
          // The written bytes are the next basis; a writer racing in between leaves the basis unset.
          // Post-confirm basis publish is best-effort (bounded CAS retries) so an already-committed
          // file write + confirmed home-write retirement never falsely settles as failed/notDispatched.
          const bytes = yield* productTry("settings.read", () => readFileSync(p.path, "utf8")).pipe(
            Effect.orElseSucceed(() => null),
          );
          const publication = yield* publishSettings(
            p.key,
            p.by,
            p.admissionId,
            [
              {
                path: ["basis"],
                value:
                  bytes !== null && sha256Hex(bytes) === file.sha256
                    ? { file: p.key.file, rawContent: bytes, sha256: file.sha256 }
                    : null,
              },
            ],
            5,
          ).pipe(Effect.orElseSucceed(() => null));
          // Drain RouteWorkspace's serialized tail so any concurrent edit queued on basis publication
          // lands before ActionJournal's settle transaction retires consumed cells.
          yield* productIO("work.view", () => deps.workspace!.view(p.key, "settings")).pipe(
            Effect.orElseSucceed(() => undefined),
          );
          return { result: { file, publication } };
        }),
    },
  );

  return { "settings.adopt": adopt, "settings.apply": apply };
}

import { readFileSync } from "node:fs";
import { Context, Effect } from "effect";
import {
  canonicalRouteInput,
  HOME_SETTINGS_FILE,
  settingsCandidate,
  suggestionsWaiting,
  suggestionsWaitingText,
  type Caller,
  type FileAddress,
  type SettingTier,
  type WorkHandle,
  type WorkKey,
} from "@pe/host-contracts/agent";
import type { SettingOwner } from "@pe/host-contracts/agent/setting-owners";
import { productPathNames } from "@pe/host-contracts/contracts";
import { sha256Hex } from "@pe/host-contracts/node/kinds";
import { defineCommand, type RevitFleet, type Sha256 } from "@pe/host-core";
import {
  editCell,
  consumedWork,
  productIO,
  productRefusal,
  productTry,
  readProductWork,
} from "@pe/host-internal/product-command";
import { readTier } from "@pe/host-internal/settings-files";
import { commands, tools } from "@pe/product-catalog/actions";
import { settingOwner } from "@pe/product-catalog/contracts";
import type { RouteWorkspace } from "@pe/runtime";
import { openProject } from "./file-homes.ts";
import type { HomesServices } from "./home-apply.ts";
import { resolveRibbonPage } from "./ribbon-settings.ts";
import { personOnlyRefusal, writeSettingTier } from "./tiered-settings.ts";

export interface SettingsFileDependencies {
  readonly homesServices?: Context.Context<HomesServices>;
  readonly workspace?: RouteWorkspace;
}

export const settingsWorkRefusal = (key: WorkKey, caller: Caller) =>
  key.binding === "file"
    ? personOnlyRefusal(HOME_SETTINGS_FILE.exec(key.file.path)?.[1] ?? "", caller)
    : null;

const settingsFileOf = Effect.fn("SettingsFile.resolve")(function* (
  file: FileAddress,
  fleet: Pick<RevitFleet["Service"], "roster">,
  caller: Caller,
) {
  const owner = HOME_SETTINGS_FILE.exec(file.path)?.[1] ?? "";
  if (!settingOwner(owner))
    return yield* productRefusal(
      `${file.path} is not a declared ${productPathNames.homeSettingsDirectoryName}/<owner>.json file`,
    );
  const personOnly = personOnlyRefusal(owner, caller);
  if (personOnly) return yield* productRefusal(personOnly);
  if (file.home === "user" || file.home === "firm")
    return { owner, tier: file.home, pointer: null as string | null, expectedHomeId: undefined };
  const project = openProject(file.home, (yield* fleet.roster).documents);
  if (!project)
    return yield* productRefusal(
      `The ${file.home} home does not resolve here; open its model first.`,
    );
  return {
    owner,
    tier: "project" as const,
    pointer: project.pointer,
    expectedHomeId: project.publicId,
  };
});

export function settingsFileBytes(at: {
  owner: string;
  tier: SettingTier;
  pointer: string | null;
}) {
  const read = readTier(at.tier, at.owner, at.pointer);
  if (read.path === null) throw productRefusal(read.notFound ?? `No ${at.tier} home`);
  if (read.error !== undefined)
    throw productRefusal(`${read.path} can't be read, so it is kept as it is: ${read.error}`);
  const bytes = read.sha256 === null ? null : readFileSync(read.path, "utf8");
  if (bytes !== null && sha256Hex(bytes) !== read.sha256)
    throw productRefusal(`${read.path} changed while it was read; read it again.`);
  return { path: read.path, sha256: read.sha256, rawContent: bytes };
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const same = (a: unknown, b: unknown) =>
  a === undefined || b === undefined ? a === b : canonicalRouteInput(a) === canonicalRouteInput(b);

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

export function settingsFileExecutors(
  fleet: Pick<RevitFleet["Service"], "roster">,
  deps: SettingsFileDependencies = {},
  fields?: readonly string[],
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
          const at = yield* settingsFileOf(handle.key.file, fleet, ctx.by.caller);
          const saved = yield* productTry("settings.read", () => settingsFileBytes(at));
          if (input.sha256 !== undefined && input.sha256 !== saved.sha256)
            return yield* productRefusal(
              "The settings file changed; read it and adopt the current bytes",
            );
          if (
            !input.replaceEdits &&
            Object.values(doc.fields).some((cell) => cell.edit || cell.suggestion)
          )
            return yield* productRefusal(
              "Pending edits retain their original basis; explicitly replace edits to adopt another baseline",
            );
          return {
            prepared: {
              key: handle.key,
              by: ctx.by,
              admissionId: ctx.admissionId,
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

  const apply = defineCommand(
    { key: "settings.apply", input: commands["settings.apply"].input },
    {
      bind: (input, ctx) =>
        Effect.gen(function* () {
          const handle = yield* fileHandleOf(input.work);
          const live = yield* readProductWork(tools.settings.work.schema, handle);
          const waiting = suggestionsWaiting(
            fields ? fields.map((field) => live.fields[field]) : live.fields,
          );
          if (waiting)
            return yield* productRefusal(
              suggestionsWaitingText(waiting, handle.key.route),
              "work.suggestions-waiting",
            );
          if (
            fields &&
            (new Set(fields).size !== fields.length ||
              fields.some((field) => !live.fields[field]?.edit))
          )
            return yield* productRefusal("Choose each staged setting once and plan again.");
          const doc = fields
            ? {
                ...live,
                fields: Object.fromEntries(fields.map((field) => [field, live.fields[field]!])),
              }
            : live;
          const { basis } = doc;
          if (!basis)
            return yield* productRefusal(
              "Adopt the settings file's saved bytes before applying; this Work has no basis",
            );
          if (canonicalRouteInput(basis.file) !== canonicalRouteInput(handle.key.file))
            return yield* productRefusal("The Work's basis is another file");
          const at = yield* settingsFileOf(handle.key.file, fleet, ctx.by.caller);
          const owner = settingOwner(at.owner)!;
          if (owner.managedBy)
            return yield* productRefusal(
              `${at.owner} settings are managed through ${owner.managedBy}; apply them there.`,
            );
          if (
            owner.personOnly &&
            Object.values(doc.fields).some(({ edit }) => edit?.by === "pea" && !edit.acceptedBy)
          )
            return yield* productRefusal(
              "Pea staged a change to its own permission, so nothing was saved. Discard the staged edits, then choose the value yourself.",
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
          const retirementCells = Object.entries(doc.fields).flatMap(([field, cell]) =>
            cell.edit ? (editCell(handle, doc, ["fields", field]) ?? []) : [],
          );
          return {
            retirementCells,
            prepared: {
              key: handle.key,
              by: ctx.by,
              admissionId: ctx.admissionId,
              retirementCells,
              path: saved.path,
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
              consumedWork(
                handle,
                doc,
                fields?.map((field) => ["fields", field, "edit"]),
              ),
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
          const at = yield* settingsFileOf(p.key.file, fleet, p.by.caller);
          const wrote = yield* productIO("settings.write", () =>
            writeSettingTier(p.request, {
              services: deps.homesServices!,
              identity: p.by,
              pointer: at.pointer,
              expectedPath: p.path,
            }),
          );
          if (!wrote.ok)
            return yield* productRefusal(wrote.message, "settings.write", wrote.status);
          const { ok: _ok, seq, ...file } = wrote;
          yield* step.retire(p.retirementCells, {
            kind: "home-write",
            seq,
            sha256: (file.sha256 || null) as Sha256 | null,
          });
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
          yield* productIO("work.view", () => deps.workspace!.view(p.key, "settings")).pipe(
            Effect.orElseSucceed(() => undefined),
          );
          return { result: { file, publication } };
        }),
    },
  );

  return { "settings.adopt": adopt, "settings.apply": apply };
}

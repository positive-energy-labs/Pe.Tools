/**
 * The Settings route's file Work doors (route:settings, ADR 0071 Seam 3): `settings.adopt` records a
 * tier file's saved bytes as its Work's basis, `settings.apply` lands the staged edits on that basis
 * through the tier writer (`writeSettingTier`).
 */
import { readFileSync } from "node:fs";
import { Context, Effect, Option } from "effect";
import { z } from "zod";
import {
  canonicalRouteInput,
  HOME_SETTINGS_FILE,
  settingsCandidate,
  settingsRouteState,
  workHandleSchema,
  type FileAddress,
  type SettingTier,
  type WorkHandle,
} from "@pe/host-contracts/agent";
import type { SettingOwner } from "@pe/host-contracts/agent/setting-owners";
import { productPathNames } from "@pe/host-contracts/contracts";
import { sha256Hex } from "@pe/host-contracts/node/kinds";
import { HomesService, RequestIdentity, type HomeRead } from "@pe/host-core";
import type { HomesServices } from "./home-apply.ts";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import {
  command,
  refused,
  StepFailure,
  type CommandContext,
  type CommandFleet,
} from "@pe/host-internal/product";
import { projectSettingsHomeId, readTier } from "@pe/host-internal/settings-files";
import { commands, tools } from "@pe/product-catalog/actions";
import { settingOwners } from "@pe/product-catalog/contracts";
import { resolveRibbonPage } from "./ribbon-settings.ts";
import { writeSettingTier } from "./tiered-settings.ts";

export interface SettingsFileDependencies {
  readonly homeRead?: HomeRead["Service"];
  readonly homes?: HomesService["Service"];
  readonly homesServices?: Context.Context<HomesServices>;
  readonly projectPointers?: () => Promise<ReadonlyArray<string>>;
}

/** A Settings file Work's tier file: its declared owner, its tier, and the pointer its home names. */
async function settingsFileOf(
  file: FileAddress,
  fleet: Pick<CommandFleet, "roster">,
  deps: SettingsFileDependencies = {},
) {
  const owner = HOME_SETTINGS_FILE.exec(file.path)?.[1] ?? "";
  if (!Object.hasOwn(settingOwners, owner))
    throw refused(
      `${file.path} is not a declared ${productPathNames.homeSettingsDirectoryName}/<owner>.json file`,
    );
  if (file.home === "user" || file.home === "firm")
    return { owner, tier: file.home, pointer: null, expectedHomeId: undefined };
  // The settings route never holds a `pod:` file (`fileWorkRoute`); what is left is a project home.
  const id = file.home.slice("project:".length);
  let pointer: string | undefined;
  if (deps.projectPointers) {
    const pointers = await deps.projectPointers();
    pointer = pointers.find((p) => projectSettingsHomeId(p) === id);
  }
  if (!pointer && deps.homeRead) {
    // effect-edge: island, phase 5
    const roster = await Effect.runPromise(fleet.roster);
    for (const doc of roster.documents) {
      // effect-edge: island, phase 5
      const home = await Effect.runPromise(
        deps.homeRead.projectHome(doc.act.key).pipe(
          Effect.provide(FeedDepsNoopLayer),
          Effect.orElseSucceed(() => Option.none()),
        ),
      );
      if (Option.isSome(home) && home.value.homeId === id) {
        pointer = home.value.label;
        break;
      }
    }
  }
  if (!pointer) throw refused(`The ${file.home} home does not resolve here; open its model first.`);
  return { owner, tier: "project" as const, pointer, expectedHomeId: id };
}

/** The tier file as it stands: its path and exact bytes (`null` when absent). */
function settingsFileBytes(at: Awaited<ReturnType<typeof settingsFileOf>>) {
  const read = readTier(at.tier, at.owner, at.pointer);
  if (read.path === null) throw refused(read.notFound ?? `No ${at.tier} home`);
  if (read.error !== undefined)
    throw refused(`${read.path} can't be read, so it is kept as it is: ${read.error}`);
  const bytes = read.sha256 === null ? null : readFileSync(read.path, "utf8");
  // One read answers both: a file replaced between the two reads refuses rather than mixing them.
  if (bytes !== null && sha256Hex(bytes) !== read.sha256)
    throw refused(`${read.path} changed while it was read; read it again.`);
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
        throw refused(
          `No declared setting accepts ${name} ${path.join(".")} with that value at ${tier}.`,
        );
      return void changes.push({ path, value });
    }
    if ((isObject(was) || was === undefined) && (isObject(now) || now === undefined)) {
      for (const key of new Set([...Object.keys(was ?? {}), ...Object.keys(now ?? {})]))
        visit([...path, key], was?.[key], now?.[key]);
      return;
    }
    throw refused(`No declared ${name} setting is at ${path.join(".")}; nothing was written.`);
  };
  // `written` is the tier writer's own stamp, never an authored setting.
  const { written: _was, ...was } = before;
  const { written: _now, ...now } = after;
  visit([], was, now);
  return changes;
}

const handleOf = (ctx: CommandContext) => {
  const handle = (ctx.admission.input as { work?: WorkHandle }).work;
  if (handle?.key.binding !== "file") throw refused("Settings file Work is required");
  return { ...handle, key: handle.key };
};

const adoptedSchema = z.strictObject({
  kind: z.literal("settings-adopt"),
  basis: settingsRouteState.schema.shape.basis.unwrap().unwrap(),
});
const appliedSchema = z.strictObject({
  kind: z.literal("settings-apply"),
  document: settingsRouteState.schema,
  path: z.string(),
  pointer: z.string().nullable(),
  request: z.strictObject({
    owner: z.string(),
    tier: z.enum(["user", "firm", "project"]),
    expectedSha256: z.string().nullable(),
    expectedHomeId: z.string().optional(),
    changes: z.array(z.strictObject({ path: z.array(z.string()), value: z.unknown() })),
  }),
});

/**
 * route:settings' file Work doors (ADR 0071 Seam 3). `settings.adopt` records the file's saved bytes
 * as the Work's basis; `settings.apply` lands the staged edits through `writeSettingTier`, so the
 * declared-owner validation, the basis SHA check, the `home_write` row and the atomic rename are the
 * tier writer's, and the Timeline undoes the write like any other Settings save.
 */
export function settingsFileExecutors(
  fleet: Pick<CommandFleet, "roster">,
  deps: SettingsFileDependencies = {},
) {
  const adopt = command(commands["settings.adopt"], adoptedSchema, {
    bind: async (ctx) => {
      const input = ctx.admission.input,
        handle = handleOf(ctx),
        doc = await ctx.selectWork(tools.settings.work, handle, () => ({
          cells: [],
          facts: [["basis"], ["fields"]],
        }));
      const saved = settingsFileBytes(await settingsFileOf(handle.key.file, fleet, deps));
      if (input.sha256 !== undefined && input.sha256 !== saved.sha256)
        throw refused("The settings file changed; read it and adopt the current bytes");
      if (!input.replaceEdits && Object.values(doc.fields).some((cell) => cell.edit))
        throw refused(
          "Pending edits retain their original basis; explicitly replace edits to adopt another baseline",
        );
      return {
        consumes: [{ kind: "file", probe: { path: saved.path }, expected: saved.sha256 }],
        effects: [],
        prepare: async () => ({
          kind: "settings-adopt",
          // An absent file is a basis too: its edits stage over `{}` and Apply creates it.
          basis: {
            file: handle.key.file,
            rawContent: saved.rawContent ?? "{}",
            sha256: saved.sha256,
          },
        }),
      };
    },
    run: (ctx, execution) =>
      Effect.gen(function* () {
        const { key } = handleOf(ctx);
        yield* execution.publishWork(key, "settings", [
          { path: ["basis"], value: execution.prepared.basis },
          { path: ["fields"], value: {} },
        ]);
        return { envelope: yield* Effect.promise(() => ctx.work.read(key, "settings")) };
      }),
  });
  const apply = command(commands["settings.apply"], appliedSchema, {
    // The written file consumed every staged field edit.
    retire: (p, _outcomes, input) => {
      const { key } = workHandleSchema.parse(input.work);
      const paths = Object.entries(p.document.fields).flatMap(([field, cell]) =>
        cell.edit ? [["fields", field]] : [],
      );
      return [{ work: key, route: "settings", paths }];
    },
    bind: async (ctx) => {
      const handle = handleOf(ctx),
        doc = await ctx.selectWork(tools.settings.work, handle, () => ({ facts: [["basis"]] })),
        { basis } = doc;
      if (!basis)
        throw refused(
          "Adopt the settings file's saved bytes before applying; this Work has no basis",
        );
      if (canonicalRouteInput(basis.file) !== canonicalRouteInput(handle.key.file))
        throw refused("The Work's basis is another file");
      const at = await settingsFileOf(handle.key.file, fleet, deps),
        owner = settingOwners[at.owner]!;
      if (owner.managedBy)
        throw refused(
          `${at.owner} settings are managed through ${owner.managedBy}; apply them there.`,
        );
      const saved = settingsFileBytes(at);
      if (saved.sha256 !== basis.sha256)
        throw refused(
          `${saved.path} changed since its basis was adopted; adopt the current bytes and review the edits again.`,
        );
      // The basis bytes, or the candidate the staged edits make over them, as a JSON object.
      const parse = (text: () => string) => {
        let json: unknown;
        try {
          json = JSON.parse(text().replace(/^\uFEFF/, ""));
        } catch (error) {
          throw refused(error instanceof Error ? error.message : String(error));
        }
        if (!isObject(json)) throw refused("Settings JSON must be an object");
        return json;
      };
      const changes = settingChanges(
        at.owner,
        owner,
        at.tier,
        parse(() => basis.rawContent),
        parse(() => settingsCandidate(basis.rawContent, doc.fields)),
      );
      if (!changes.length) throw refused("No declared setting changed; nothing to apply.");
      if (at.owner === "toolbar")
        for (const { value } of changes)
          if (value !== null) await resolveRibbonPage(at.tier, value, at.pointer);
      return {
        consumes: [{ kind: "file", probe: { path: saved.path }, expected: basis.sha256 }],
        effects: [{ kind: "file", path: saved.path }],
        prepare: async () => ({
          kind: "settings-apply",
          document: doc,
          path: saved.path,
          pointer: at.pointer,
          request: {
            owner: at.owner,
            tier: at.tier,
            expectedSha256: basis.sha256,
            ...(at.expectedHomeId ? { expectedHomeId: at.expectedHomeId } : {}),
            changes,
          },
        }),
      };
    },
    run: (ctx, execution) =>
      Effect.gen(function* () {
        const p = execution.prepared,
          { key } = handleOf(ctx);
        const written = yield* execution.step("file", "settings.tiers.write", p.request, () =>
          Effect.gen(function* () {
            const activeHomes = Option.getOrUndefined(yield* Effect.serviceOption(HomesService));
            const services =
              activeHomes && deps.homesServices
                ? Context.add(deps.homesServices, HomesService, activeHomes)
                : deps.homesServices;
            if (!services) {
              return yield* Effect.fail(
                new StepFailure("Homes services are unavailable on this host.", 503, "refused"),
              );
            }
            const identity = Option.getOrElse(yield* Effect.serviceOption(RequestIdentity), () => ({
              requestId: ctx.admission.id,
              caller: ctx.caller,
              readOnly: ctx.caller.kind !== "human" && ctx.caller.kind !== "pea",
            }));
            const wrote = yield* Effect.promise(() =>
              writeSettingTier(p.request, {
                services,
                identity,
                pointer: p.pointer,
                expectedPath: p.path,
              }),
            );
            if (!wrote.ok)
              return yield* Effect.fail(new StepFailure(wrote.message, wrote.status, "refused"));
            const { ok: _ok, ...file } = wrote;
            return file;
          }),
        );
        // The written bytes are the next basis; a writer racing in between leaves the basis unset.
        const bytes = readFileSync(p.path, "utf8");
        const publication = yield* execution.publishWork(key, "settings", [
          {
            path: ["basis"],
            value:
              sha256Hex(bytes) === written.sha256
                ? { file: key.file, rawContent: bytes, sha256: written.sha256 }
                : null,
          },
        ]);
        return { file: written, publication };
      }),
  });
  return { "settings.adopt": adopt, "settings.apply": apply };
}

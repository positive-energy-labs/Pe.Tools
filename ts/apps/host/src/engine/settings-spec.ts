import type {
  agentSettingsSpecSchema,
  AgentSettingsField,
} from "@pe/agent-contracts/agent-settings";
import {
  ClaudeSettings,
  ClientServerSettingsPatch,
  CodexSettings,
  DEFAULT_SERVER_SETTINGS,
  isSecretSetting,
  ServerSettings,
} from "@t3tools/contracts/settings";
import { Option, Schema, SchemaAST as AST } from "effect";

// Import the manifest by file because the tarball does not export its package.json.
import contractsPackage from "../../node_modules/@t3tools/contracts/package.json" with { type: "json" };

/** The packed `@t3tools/contracts` tarball is built from this tag; the sidecar binary is staged at the same tag. */
const source = {
  tag: `v${contractsPackage.version}`,
  commit: "bc0f04da94f64b5e487c598761a43b4cf06b2ac9",
};

/** The only hand-written part: which client-patchable server settings Pe shows. */
const general = [
  "responseStreamingMode",
  "continueThreadsAfterServerUpdate",
  "idleCompaction",
  "snoozeLimitedThreads",
  "autoResumeLimitedThreads",
  "sidebarAutoSettleAfterDays",
  "sidebarAutoSettleOnMerge",
  "promptSuggestionsEnabled",
  "threadTitleInstructions",
] as const satisfies ReadonlyArray<
  keyof typeof ServerSettings.fields & keyof typeof ClientServerSettingsPatch.fields
>;

/** Pe lanes run only these two drivers; labels match T3's own provider clients. */
const drivers = [
  { driver: "codex", label: "Codex", settings: CodexSettings },
  { driver: "claudeAgent", label: "Claude", settings: ClaudeSettings },
] as const;

// A number's bounds ride on its isBetween check's representation annotation.
const Between = Schema.Struct({
  id: Schema.Literal("effect/schema/isBetween"),
  payload: Schema.Struct({
    minimum: Schema.optionalKey(Schema.Number),
    maximum: Schema.optionalKey(Schema.Number),
  }),
});
const decodeBetween = Schema.decodeUnknownOption(Between);
const decodeDefault = Schema.decodeUnknownSync(Schema.NullOr(Schema.Json));
const at = (value: unknown, key: PropertyKey): unknown =>
  typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;

const title = (key: string) =>
  key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[-_]+/g, " ")
    .replace(/^./, (c) => c.toUpperCase());
const variants = (ast: AST.AST): AST.AST[] =>
  AST.isUnion(ast) ? ast.types.flatMap(variants) : AST.isUndefined(ast) ? [] : [ast];

function describe(
  path: readonly [string, ...string[]],
  schema: Schema.Top,
  defaultValue: unknown,
  driver: string | null,
): AgentSettingsField {
  const annotations = Schema.resolveAnnotationsKey(schema) ?? Schema.resolveAnnotations(schema);
  const form = annotations?.providerSettingsForm;
  // Defaults accept undefined on the encoded side. It is absence, not an editable choice.
  const members = variants(AST.toEncoded(schema.ast));
  const number = members.find(AST.isNumber);
  const nullableNumber = number && members.length === 2 && members.some(AST.isNull);
  const scalar = nullableNumber ? number : members.length === 1 ? members[0] : undefined;
  const bounds = nullableNumber
    ? (number.checks
        ?.flatMap((check) => Option.toArray(decodeBetween(check.annotations?.["representation"])))
        .at(0)?.payload ?? {})
    : {};
  const choices =
    form?.options ??
    (members.every(AST.isLiteral)
      ? members.flatMap(({ literal }) =>
          typeof literal === "bigint" ? [] : [{ value: literal, label: title(String(literal)) }],
        )
      : []);
  const secret = isSecretSetting(schema);
  const type = secret
    ? "string"
    : choices.length
      ? "choice"
      : scalar && AST.isBoolean(scalar)
        ? "boolean"
        : scalar && AST.isNumber(scalar)
          ? "number"
          : scalar && AST.isString(scalar)
            ? "string"
            : "json";
  return {
    path,
    type,
    title: annotations?.title ?? title(path.at(-1) ?? path[0]),
    description: annotations?.description ?? null,
    choices,
    default: secret ? null : decodeDefault(defaultValue ?? null),
    secret,
    driver,
    hidden: form?.hidden ?? false,
    ...(nullableNumber ? { nullable: true } : {}),
    ...(typeof bounds.minimum === "number" ? { minimum: bounds.minimum } : {}),
    ...(typeof bounds.maximum === "number" ? { maximum: bounds.maximum } : {}),
    ...(form?.placeholder === undefined ? {} : { placeholder: form.placeholder }),
    ...(form?.control === "textarea" ? { multiline: true } : {}),
    ...(form?.visibleWhen === undefined ? {} : { visibleWhen: form.visibleWhen }),
    ...(form?.clearWhenEmpty === "omit" ? { omitWhenEmpty: true } : {}),
  };
}

// Traverse struct leaves like T3's managedSettings.ts. Records and arrays are single values.
function leaves(path: readonly [string, ...string[]], ast: AST.AST, value: unknown) {
  if (AST.isObjects(ast) && ast.propertySignatures.length && !ast.indexSignatures.length)
    return ast.propertySignatures.flatMap(({ name, type }): AgentSettingsField[] =>
      leaves([...path, String(name)], type, at(value, name)),
    );
  return [describe(path, Schema.make(ast), value, null)];
}

/** T3's settings reprojected from its own pinned schemas, never re-authored. */
export function settingsSpec(): typeof agentSettingsSpecSchema.Type {
  const builtIn = Schema.encodeSync(ServerSettings)(DEFAULT_SERVER_SETTINGS);
  return {
    source,
    general: general.flatMap((key) => leaves([key], ServerSettings.fields[key].ast, builtIn[key])),
    drivers: drivers.map(({ driver, label, settings }) => {
      const order = Schema.resolveAnnotations(settings)?.providerSettingsFormSchema?.order ?? [];
      const defaults = Schema.encodeSync(settings)(Schema.decodeUnknownSync(settings)({}));
      const fields = new Map<string, Schema.Top>(Object.entries(settings.fields));
      return {
        driver,
        label,
        fields: [...new Set([...order, ...fields.keys()])].flatMap((key) => {
          const field = fields.get(key);
          return field ? [describe([key], field, at(defaults, key), driver)] : [];
        }),
      };
    }),
  };
}

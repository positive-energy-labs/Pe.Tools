// Run with: node ts/apps/host/scripts/t3-settings-gen.mjs <installed T3 checkout>
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const tag = "v0.1.13";
const commit = "bc0f04da94f64b5e487c598761a43b4cf06b2ac9";
const output = new URL("../src/engine/agent-settings.generated.json", import.meta.url);
const script = fileURLToPath(import.meta.url);
const [, , checkoutPath, mode] = process.argv;
if (!checkoutPath) throw new Error("Usage: node t3-settings-gen.mjs <installed T3 checkout>");
const checkout = resolve(checkoutPath);

if (mode !== "--project") {
  const git = (...args) =>
    execFileSync("git", ["-C", checkout, ...args], { encoding: "utf8" }).trim();
  if (git("rev-parse", "HEAD") !== commit || git("rev-parse", `${tag}^{commit}`) !== commit)
    throw new Error(`T3 must be checked out at ${tag} (${commit})`);
  if (git("status", "--porcelain", "--untracked-files=no"))
    throw new Error("T3 has tracked changes. Use a clean checkout to generate settings.");
  const { engines } = JSON.parse(readFileSync(resolve(checkout, "package.json"), "utf8"));
  const projection = execFileSync(
    "vp",
    ["env", "exec", "--node", engines.node, "node", script, checkout, "--project"],
    { cwd: checkout, stdio: ["ignore", "pipe", "inherit"], encoding: "utf8" },
  );
  const formatted = execFileSync("vp", ["fmt", "--stdin-filepath", fileURLToPath(output)], {
    cwd: new URL("../../../", import.meta.url),
    input: projection,
  });
  writeFileSync(output, formatted);
} else {
  const at = (path) => pathToFileURL(resolve(checkout, path)).href;
  const require = createRequire(at("packages/contracts/package.json"));
  // These four modules belong to the selected T3 checkout, including its own Effect pin.
  const sources = new Map([
    ["#t3-effect-schema", pathToFileURL(require.resolve("effect/Schema")).href],
    ["#t3-effect-ast", pathToFileURL(require.resolve("effect/SchemaAST")).href],
    ["#t3-server-settings", at("packages/contracts/src/settings.ts")],
    ["#t3-provider-clients", at("packages/client-runtime/src/providerClients.ts")],
  ]);
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const source = context.parentURL === import.meta.url ? sources.get(specifier) : undefined;
      return source ? nextResolve(source, context) : nextResolve(specifier, context);
    },
  });
  const Schema = await import("#t3-effect-schema");
  const AST = await import("#t3-effect-ast");
  const { ServerSettings, ClientServerSettingsPatch, DEFAULT_SERVER_SETTINGS, isSecretSetting } =
    await import("#t3-server-settings");
  const { providerClients } = await import("#t3-provider-clients");
  const allowlist = JSON.parse(
    readFileSync(new URL("./t3-settings-allowlist.json", import.meta.url), "utf8"),
  );
  const title = (key) =>
    key
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .replace(/[-_]+/g, " ")
      .replace(/^./, (c) => c.toUpperCase());
  const variants = (ast) =>
    AST.isUnion(ast) ? ast.types.flatMap(variants) : AST.isUndefined(ast) ? [] : [ast];

  function describe(path, schema, defaultValue, driver) {
    const key = path.at(-1);
    const annotations = Schema.resolveAnnotationsKey(schema) ?? Schema.resolveAnnotations(schema);
    const form = annotations?.providerSettingsForm;
    const encoded = AST.toEncoded(schema.ast);
    // Defaults accept undefined on the encoded side. It is absence, not an editable choice.
    const members = variants(encoded);
    const number = members.find(AST.isNumber);
    const nullableNumber = number && members.length === 2 && members.some(AST.isNull);
    const scalar = nullableNumber ? number : members.length === 1 ? members[0] : encoded;
    const bounds = nullableNumber
      ? (number.checks?.find(
          ({ annotations }) => annotations?.representation?.id === "effect/schema/isBetween",
        )?.annotations?.representation?.payload ?? {})
      : {};
    const choices =
      form?.options ??
      (members.every(AST.isLiteral)
        ? members.map(({ literal }) => ({
            value: literal,
            label: title(String(literal)),
          }))
        : []);
    const secret = isSecretSetting(schema);
    const type = secret
      ? "string"
      : choices.length
        ? "choice"
        : AST.isBoolean(scalar)
          ? "boolean"
          : AST.isNumber(scalar)
            ? "number"
            : AST.isString(scalar)
              ? "string"
              : "json";
    return {
      path,
      type,
      title: annotations?.title ?? title(key),
      description: annotations?.description ?? null,
      choices,
      default: secret ? null : (defaultValue ?? null),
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

  const builtIn = Schema.encodeSync(ServerSettings)(DEFAULT_SERVER_SETTINGS);
  // Traverse struct leaves like T3's managedSettings.ts. Records and arrays are single values.
  function leaves(path, ast, value) {
    if (AST.isObjects(ast) && ast.propertySignatures.length && !ast.indexSignatures.length)
      return ast.propertySignatures.flatMap(({ name, type }) =>
        leaves([...path, name], type, value?.[name]),
      );
    return [describe(path, Schema.make(ast), value, null)];
  }

  const general = allowlist.flatMap((key) => {
    const schema = ServerSettings.fields[key];
    if (!schema || !Object.hasOwn(ClientServerSettingsPatch.fields, key))
      throw new Error(`Allowlisted setting '${key}' is missing from the client-patchable schema`);
    return leaves([key], schema.ast, builtIn[key]);
  });
  const drivers = providerClients.definitions.map(({ driverKind, label, settingsSchema }) => {
    const { order = [] } =
      Schema.resolveAnnotations(settingsSchema)?.providerSettingsFormSchema ?? {};
    const defaults = Schema.encodeSync(settingsSchema)(
      Schema.decodeUnknownSync(settingsSchema)({}),
    );
    const keys = new Set([...order, ...Object.keys(settingsSchema.fields)]);
    return {
      driver: driverKind,
      label,
      fields: [...keys].map((key) =>
        describe([key], settingsSchema.fields[key], defaults[key], driverKind),
      ),
    };
  });
  process.stdout.write(JSON.stringify({ source: { tag, commit }, general, drivers }));
  console.error(
    `Projected ${general.length} server fields and ${drivers.reduce((sum, d) => sum + d.fields.length, 0)} provider fields across ${drivers.length} drivers`,
  );
}

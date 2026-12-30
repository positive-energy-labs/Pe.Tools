import { compile } from "json-schema-to-typescript";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import contracts from "./members.json" with { type: "json" };

const members = contracts.map(({ examples, safeDefaultRequestJson, ...row }) => ({
  subject: "Document",
  touches: "Metadata",
  cardinality: "One",
  costTier: "Cheap",
  visibility: "DefaultVisible",
  internal: false,
  effect: "Read",
  needs: "document",
  ...row,
  requestExamples: examples?.map((json) => ({
    name: "example",
    description: "Example request.",
    json,
  })),
  safeDefaultRequestJson: safeDefaultRequestJson === true ? "{}" : safeDefaultRequestJson,
}));
const here = import.meta.dirname;
const root = resolve(here, "../../../..");
const out = resolve(here, "../generated");
mkdirSync(out, { recursive: true });
const emit = (file: string, lines: string[]) =>
  writeFileSync(resolve(out, file + ".generated.ts"), lines.join("\n") + "\n");
const request = "SpaceReplayQuestion";
const response = "SpaceReplayResponse";
const names = [
  members.map((m) => m.request).concat(request),
  members.flatMap((m) => (m.artifact ? [m.response, m.artifact] : [m.response])).concat(response),
];
const raw = execFileSync("dotnet", ["run", "--file", resolve(here, "DtoSchemas.cs")], {
  cwd: root,
  encoding: "utf8",
  input: names.map((n) => n.join(" ") + "\n").join(""),
  maxBuffer: 16 << 20,
});
const {
  dtos,
  constants,
}: { dtos: Record<string, string>; constants: Record<string, Record<string, number>> } = JSON.parse(
  raw.trim().split("\n").at(-1)!,
);
const lower = (s: string) => s[0].toLowerCase() + s.slice(1);
const literal = JSON.stringify;
const namespace = (s: string) =>
  s
    .split(/[.\-_]/)
    .map((p) => p[0].toUpperCase() + p.slice(1))
    .join("");
const entries = members.map(({ request, response, artifact, ...row }) => ({
  ...row,
  requestTypeName: request,
  responseTypeName: response,
  requestSchemaJson: dtos[request],
  responseSchemaJson: dtos[response],
  artifactSchemaJson: artifact ? dtos[artifact] : undefined,
}));
emit("host-catalog", [
  'import type { HostOperationDefinition } from "../src/contracts/operation-vocabulary.ts";',
  "type Entry=HostOperationDefinition & {description:string;requestSchemaJson:string;responseSchemaJson:string;artifactSchemaJson?:string;member?:string;key:" +
    members.map((m) => literal(m.key)).join("|") +
    "};",
  `export const hostOpCatalog:readonly Entry[]=${literal(entries)};`,
  `export const hostContractSchemas=${literal({ [request]: dtos[request], [response]: dtos[response] })} as const;`,
]);
const types = async (dto: string, name: string) => {
  const schema = JSON.parse(dtos[dto]);
  delete schema.title;
  return compile(schema, name, { bannerComment: "", additionalProperties: false });
};
const chunks: string[] = [];
for (const { key, request, response, artifact } of members) {
  chunks.push(
    `export namespace ${namespace(key)} {export namespace Req {${await types(request, "Request")}} export namespace Res {${await types(response, "Response")}}${artifact ? `export namespace Artifact {${await types(artifact, artifact)}}` : ""}}`,
  );
}
for (const dto of [request, response])
  chunks.push(`export namespace ${dto}Contract {${await types(dto, dto)}}`);
const exportValue = (name: string, value: unknown) =>
  `export const ${name} = ${literal(value)} as const;`;
for (const [name, fields] of Object.entries(constants))
  chunks.push(
    exportValue(
      lower(name),
      Object.fromEntries(Object.entries(fields).map(([k, v]) => [lower(k), v])),
    ),
  );
for (const [name, values] of Object.entries({
  opSubject: "Unset None Document FamilyDocument View Elements System Region Session",
  opTouches: "Unset Metadata Topology Geometry",
  opEffect: "Unset Read TransactRead SessionWrite ModelWrite Navigate Handoff",
  opCardinality: "One Many",
  opCost: "Cheap Bounded Expensive Mutation",
}))
  chunks.push(exportValue(name, Object.fromEntries(values.split(" ").map((v) => [v, v]))));
for (const [name, id] of [
  ["DuctUnitKind", "DUCT_UNIT_KINDS"],
  ["FanBlockerKind", "FAN_BLOCKER_KINDS"],
]) {
  const values = Object.values(dtos)
    .map((d) => JSON.parse(d).definitions?.[name]?.enum)
    .find(Boolean);
  if (!values) throw Error(name);
  chunks.push(exportValue(id, values), `export type ${name} = (typeof ${id})[number];`);
}
emit("host-ops", [
  ...chunks,
  "export type WriteReceipt = ScriptingExecute.Res.WriteReceipt;",
  "export interface HostOps {",
  ...members.map(
    ({ key }) =>
      `${literal(key)}:{request:${namespace(key)}.Req.Request;response:${namespace(key)}.Res.Response};`,
  ),
  "}",
  exportValue(
    "hostOpKeys",
    members.map((m) => m.key),
  ),
  exportValue(
    "hostReadOpKeys",
    members.filter((m) => ["Read", "TransactRead"].includes(m.effect)).map((m) => m.key),
  ),
  exportValue(
    "hostOpSafety",
    Object.fromEntries(
      entries.map(({ key, costTier, subject, touches, effect, cardinality, internal }) => [
        key,
        { costTier, subject, touches, effect, cardinality, internal },
      ]),
    ),
  ),
]);
const files = execFileSync(
  "git",
  ["ls-files", "--cached", "--others", "--exclude-standard", "--", "dotnet"],
  { cwd: root, encoding: "utf8" },
)
  .split("\n")
  .filter((f) => f.endsWith(".cs") && !f.includes("Tests/") && existsSync(resolve(root, f)));
const commands: string[] = [];
const homes: Record<string, Record<string, string>> = {
  "owner-blob": {},
  entity: {},
  "machine-file": {},
};
for (const file of files) {
  const source = readFileSync(resolve(root, file), "utf8");
  if (file.startsWith("dotnet/Pe.App/"))
    for (const [, cmd] of source.matchAll(
      /class (Cmd\w+)\s*:\s*(?:IExternalCommand|ProductLaunchCommand)/g,
    ))
      commands.push(cmd);
  for (const [, name, kind = "owner-blob", id] of source.matchAll(
    /NativeHome\("([^"]+)"(?:, "([^"]+)")?\)\]\s+\w+ const string \w+ = "([^"]+)"/g,
  ))
    homes[kind][name] = kind + ":" + id;
}
const keys = Object.assign({}, ...Object.values(homes));
const generation = readFileSync(
  resolve(root, "dotnet/Pe.App.Generation/PeAppGeneration.cs"),
  "utf8",
);
const writes: Record<string, string[]> = {};
for (const { member, key, internal } of members) {
  if (!member) continue;
  const method = member
    .split(".")
    .slice(-2)
    .join(".")
    .replace(/^RequestService\./, "settings.")
    .replace(/^ScriptingBridgeMessageHandler\./, "scripting.")
    .replace(/^CsMemberRegistry\./, "members.");
  const line = generation
    .split("\n")
    .find((l) => l.trim().split(/[(,)]/)[1] === method && l.includes("members.Add("));
  if (!line || internal !== line.includes("requiresVia: true"))
    throw Error("Registration drift: " + member);
  if (line.includes("writes:"))
    writes[key] = Array.from(line.matchAll(/"([^"]+)"/g), ([, name]) => {
      if (!keys[name]) throw Error(name);
      return keys[name];
    }).sort();
}
emit("native-homes", [
  exportValue("ownerBlobs", homes["owner-blob"]),
  exportValue("entities", homes.entity),
  exportValue("machineFiles", homes["machine-file"]),
  `export const operationWrites:Readonly<Record<string,readonly string[]>>=${literal(writes)};`,
]);
emit("native-commands", [exportValue("commandCodes", commands.sort())]);

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { API, DiagnosticCategory } from "tsrs/sync";
import { serverFS } from "tsrs/fs";
import { productAssemblyPaths } from "../../../packages/product-catalog/scripts/product-assembly.ts";

const ROOT = resolve(import.meta.dirname, "../../..");

const registration = resolve(ROOT, productAssemblyPaths.executors.slice("ts/".length));
const config = resolve(dirname(registration), "../tsconfig.json");
const generated = readFileSync(registration, "utf8");
const hosts = [...generated.matchAll(/^import \{ host as (host\d+) \} from "([^"]+)";\r?\n/gm)];
if (hosts.length < 2) throw Error("The registration imports no product hosts");

const osFiles = {
  directoryExists: serverFS.useOS,
  fileExists: serverFS.useOS,
  getAccessibleEntries: serverFS.useOS,
  realpath: serverFS.useOS,
  stat: serverFS.useOS,
  writeFile: serverFS.error,
  removeFile: serverFS.error,
} as const;

const broken = hosts.flatMap(([line, name = "", from]) => {
  const text = generated
    .replace(line, "")
    .replace(new RegExp(`\\b${name}, |, ${name}(?=\\])|\\b${name}(?=\\])`), "")
    .replace(new RegExp(` & [^&;]*\\b${name}\\b[^&;]*|= [^&;]*\\b${name}\\b[^&;]* & `), (term) =>
      term.startsWith("=") ? "= " : "",
    );
  if (text.includes(name)) throw Error(`${from} did not leave the registration`);
  using api = new API({
    fs: {
      ...osFiles,
      readFile: (file) => (resolve(file) === registration ? text : serverFS.useOS),
    },
  });
  const { fileNames, options } = api.parseConfigFile(config);
  using program = api.createProgram(fileNames, { ...options, noEmit: true, incremental: false });
  return [
    ...program.getProgramDiagnostics(),
    ...program.getGlobalDiagnostics(),
    ...program.getSyntacticDiagnostics(),
    ...program.getSemanticDiagnostics(),
  ]
    .filter(({ category }) => category === DiagnosticCategory.Error)
    .slice(0, 5)
    .map(
      ({ fileName, pos, text: message }) => `without ${from}: ${fileName ?? ""}(${pos}) ${message}`,
    );
});
console.log(JSON.stringify(broken));

import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  globSync,
  realpathSync,
  statSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const host = resolve(import.meta.dirname, "..");
const ts = resolve(host, "../..");
const sdk = join(host, "dist/sdk");
const types = join(sdk, "types");
const slash = (path: string) => path.replaceAll("\\", "/");
const packages = new Map(
  globSync(["packages/*/package.json", "products/*/package.json"], { cwd: ts }).map((file) => {
    const manifest = JSON.parse(readFileSync(join(ts, file), "utf8"));
    return [manifest.name as string, { dir: dirname(join(ts, file)), exports: manifest.exports }];
  }),
);

const direct = new Map([
  ["@pe/documents", "documents.ts"],
  ["@pe/revit", "revit.ts"],
  ["@pe/sdk", "sdk.ts"],
]);
function source(specifier: string) {
  const entry = direct.get(specifier);
  if (entry) return join(host, "sdk", entry);
  const [, name, sub] = /^(@pe\/[^/]+)(?:\/(.+))?$/.exec(specifier) ?? [];
  const found = name ? packages.get(name) : undefined;
  if (!found) throw Error(`SDK types: no workspace package for ${specifier}`);
  let target = found.exports?.[sub ? `./${sub}` : "."];
  if (target && typeof target !== "string")
    target = target.types ?? target.import ?? target.default;
  if (typeof target !== "string") throw Error(`SDK types: ${specifier} is not an export`);
  return join(found.dir, target);
}

const entries = ["@pe/browser", "@pe/mcps/host-client", "@pe/ducts", ...direct.keys()];
const paths = new Map<string, string>();
const outside = new Set<string>();
for (let known = -1; known !== paths.size; ) {
  known = paths.size;
  for (const each of entries) paths.set(each, source(each));
  rmSync(types, { recursive: true, force: true });
  mkdirSync(join(host, "node_modules/.cache"), { recursive: true });
  writeFileSync(
    join(host, "node_modules/.cache/tsconfig.sdk.json"),
    JSON.stringify({
      extends: slash(join(host, "tsconfig.json")),
      compilerOptions: {
        noEmit: false,
        incremental: false,
        declaration: true,
        emitDeclarationOnly: true,
        outDir: slash(types),
        rootDir: slash(ts),
      },
      include: [],
      files: [...paths.values()].map(slash),
    }),
  );
  execFileSync(
    process.execPath,
    [
      join(ts, "node_modules/tsrs/bin/tsrs"),
      "-p",
      join(host, "node_modules/.cache/tsconfig.sdk.json"),
    ],
    { stdio: "inherit" },
  );
  for (const file of globSync("**/*.d.ts", { cwd: types }))
    for (const [, specifier] of readFileSync(join(types, file), "utf8").matchAll(
      /(?:from |import\()"([^."][^"]*)"/g,
    )) {
      if (specifier!.startsWith("node:")) continue;
      const name = /^(@[^/]+\/[^/]+|[^/]+)/.exec(specifier!)![0];
      if (!packages.has(name)) outside.add(name);
      else if (!paths.has(specifier!)) paths.set(specifier!, source(specifier!));
    }
}

rmSync(join(sdk, "node_modules"), { recursive: true, force: true });
const bases = [host, ...[...packages.values()].map((each) => each.dir), ts];
for (const name of [...outside, "@types/node", "undici-types"]) {
  const found = bases
    .map((base) => join(base, "node_modules", name))
    .find((each) => existsSync(each));
  if (!found) throw Error(`SDK types: ${name} is not installed`);
  const dir = realpathSync(found);
  bases.push(resolve(dir, name.startsWith("@") ? "../../.." : "../.."));
  cpSync(dir, join(sdk, "node_modules", name), {
    recursive: true,
    filter: (file) =>
      statSync(file).isDirectory()
        ? !/[\\/](node_modules|test|tests)$/.test(file)
        : /(^|[\\/])package\.json$|\.d\.[mc]?ts$/.test(file) ||
          (name.startsWith("@pe/") && file.endsWith(".ts")),
  });
}

cpSync(join(host, "sdk"), join(sdk, "runner/sdk"), { recursive: true });
cpSync(join(host, "src/runs/worker.ts"), join(sdk, "runner/src/runs/worker.ts"));
writeFileSync(
  join(sdk, "tsconfig.json"),
  `${JSON.stringify(
    {
      compilerOptions: {
        target: "ESNext",
        module: "esnext",
        moduleResolution: "bundler",
        moduleDetection: "force",
        lib: ["ESNext", "DOM", "DOM.Iterable"],
        types: ["node"],
        typeRoots: ["./node_modules/@types"],
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        allowImportingTsExtensions: true,
        verbatimModuleSyntax: true,
        erasableSyntaxOnly: true,
        paths: Object.fromEntries(
          [...paths].map(([specifier, file]) => [
            specifier,
            [`./types/${slash(relative(ts, file)).replace(/\.ts$/, ".d.ts")}`],
          ]),
        ),
      },
    },
    null,
    2,
  )}\n`,
);
console.log(`SDK types: ${paths.size} @pe entries, outside types ${[...outside].join(", ")}`);

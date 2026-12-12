import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  assertProductDoors,
  productDependencyChanges,
  renderProductAssembly,
} from "./product-assembly.ts";

const checkout = resolve(import.meta.dirname, "../../../..");
const { outputs, dependencies } = renderProductAssembly(checkout);
const changes = [
  ...Object.entries(outputs).flatMap(([file, text]) => {
    const path = resolve(checkout, file);
    const current = existsSync(path) ? readFileSync(path, "utf8").replaceAll("\r\n", "\n") : null;
    return current === text ? [] : [{ file, text }];
  }),
  ...productDependencyChanges(checkout, dependencies),
];

if (process.argv.includes("--check")) {
  if (changes.length)
    throw Error(
      `Product assembly is stale. Run pnpm codegen from ts.\n${changes.map(({ file }) => file).join("\n")}`,
    );
  console.log("product-catalog: generated assembly and workspace links are current");
} else {
  await assertProductDoors(checkout, (source) => import(pathToFileURL(source).href));
  for (const { file, text } of changes) writeFileSync(resolve(checkout, file), text);
}

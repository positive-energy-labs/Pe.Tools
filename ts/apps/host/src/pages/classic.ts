import { stripTypeScriptTypes } from "node:module";

export function classicRevit(source: string) {
  const js = stripTypeScriptTypes(source, { mode: "strip" });
  const exports = /^export \{([^}]*)\};?\s*$/m;
  if (!exports.test(js)) throw Error("revit.ts must end with one export list");
  return `(() => {
${js.replace(exports, "globalThis.rv = {$1};")}
})();
`;
}

/** Expose the same drawing library to standalone HTML and keep its helpers private. */
export function classicRevit(source: string) {
  const exports = /^export \{([^}]*)\};?\s*$/m;
  if (!exports.test(source)) throw Error("revit.js must end with one export list");
  return `(() => {
${source.replace(exports, "globalThis.rv = {$1};")}
})();
`;
}

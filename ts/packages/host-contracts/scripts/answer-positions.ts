import type { HostAnswer } from "./host-answers.ts";

type Schema = Record<string, unknown>;

export function stringPositions(root: Schema, key: string): Map<string, string[][]> {
  const found = new Map<string, string[][]>();
  const definitions = (root.definitions ?? {}) as Record<string, Schema>;
  const at = (pointer: string, part: string) => (pointer ? `${pointer}/${part}` : part);
  const visit = (node: Schema, pointer: string, path: string[], through: readonly string[]) => {
    const ref = node.$ref;
    if (typeof ref === "string") {
      const name = ref.replace(/^#\/definitions\//, "");
      if (!(name in definitions)) throw Error(`host-typegen: ${key} names unknown ${ref}`);
      if (through.includes(name))
        throw Error(
          `host-typegen: ${key} answer is recursive through ${name}; classify it by hand`,
        );
      visit(definitions[name]!, `definitions/${name}`, path, [...through, name]);
      return;
    }
    for (const branch of ["oneOf", "anyOf", "allOf"] as const)
      ((node[branch] ?? []) as Schema[]).forEach((alt, i) =>
        visit(alt, at(pointer, `${branch}/${i}`), path, through),
      );
    const types = Array.isArray(node.type) ? node.type : [node.type];
    if (types.includes("string") && node.enum === undefined)
      found.set(pointer, [...(found.get(pointer) ?? []), path]);
    if (typeof node.additionalProperties === "object")
      throw Error(
        `host-typegen: ${key} answer position #/${pointer} is a map; its keys are strings no table classifies`,
      );
    for (const [name, inner] of Object.entries((node.properties ?? {}) as Record<string, Schema>))
      visit(inner, at(pointer, `properties/${name}`), [...path, name], through);
    if (node.items && typeof node.items === "object")
      visit(node.items as Schema, at(pointer, "items"), [...path, "*"], through);
  };
  visit(root, "", [], []);
  return found;
}

function valuePath(pointer: string): string[] {
  const parts = pointer.split("/");
  const path: string[] = [];
  for (let i = 0; i < parts.length; i++)
    if (parts[i] === "properties" && i + 1 < parts.length) path.push(parts[++i]!);
    else if (parts[i] === "items") path.push("*");
    else throw Error(`host-typegen: withheld #/${pointer} is not a path of answer properties`);
  return path;
}

export function classifiedFreeText(native: Schema, answer: HostAnswer): string[][] {
  const positions = stringPositions(native, answer.key);
  const classes: Record<string, readonly string[]> = {
    trial: answer.trial,
    uniqueIdOrTrial: answer.uniqueIdOrTrial,
    identity: answer.identity,
    freeText: answer.freeText,
  };
  const owner = new Map<string, string>();
  for (const [name, pointers] of Object.entries(classes))
    for (const pointer of pointers) {
      if (name !== "trial" && !positions.has(pointer))
        throw Error(
          `host-typegen: ${answer.key} classifies #/${pointer} as ${name}, which is not a string position of ${answer.native}`,
        );
      const prior = owner.get(pointer);
      if (prior)
        throw Error(`host-typegen: ${answer.key} classifies #/${pointer} as ${prior} and ${name}`);
      owner.set(pointer, name);
    }
  const withheld = answer.withheld.map(valuePath);
  const under = (path: string[]) => withheld.some((w) => w.every((part, i) => path[i] === part));
  const unclassified = [...positions].flatMap(([pointer, paths]) =>
    owner.has(pointer) || paths.every(under) ? [] : [pointer],
  );
  if (unclassified.length > 0)
    throw Error(
      `host-typegen: ${answer.native} has string positions ${answer.key} does not classify (identity, uniqueIdOrTrial or freeText in host-answers.ts): ${unclassified.map((p) => `#/${p}`).join(", ")}`,
    );
  return answer.freeText.flatMap((pointer) => positions.get(pointer)!);
}

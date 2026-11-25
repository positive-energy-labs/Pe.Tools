import { operationWrites } from "@pe/host-contracts/native-homes";
import type { ProductDeclaration } from "./product.ts";

/**
 * The static half of the write door (ruling 2). The home kinds C# declares with `[NativeHome]` are
 * checked: a document record, a Revit entity and a machine file. A home file, a family parameter, an
 * external file and Work have no native declaration, so they are outside this check.
 */
const NATIVE_HOME = /^(owner-blob|entity|machine-file):/;
type Declared = Pick<ProductDeclaration, "homes" | "commands" | "sheetWrites">;

/**
 * One line per home a command and its native operations disagree on. The command's native homes
 * must equal the union of the homes its `native` operations declare in C# (`[Op(Writes = ...)]`).
 * The sheet pair is one command: its plan and apply operations together.
 */
export function doorRefusals(
  product: Declared,
  declared: Readonly<Record<string, readonly string[]>> = operationWrites,
): string[] {
  const sheet = product.sheetWrites;
  const acts = [
    ...Object.entries(product.commands).map(
      ([key, command]) => [key, command.writes, command.native] as const,
    ),
    ...(sheet
      ? [
          [
            `sheet.apply on ${sheet.route}`,
            sheet.writes,
            Object.values(sheet.native ?? {}).flat(),
          ] as const,
        ]
      : []),
  ];
  return acts.flatMap(([command, writes, native]) => {
    const named = new Set(
      Object.keys(writes).flatMap((name) => {
        const key = product.homes[name]?.key;
        return key && NATIVE_HOME.test(key) ? [key] : [];
      }),
    );
    const written = new Set(native.flatMap((operation) => declared[operation] ?? []));
    return [
      ...[...written]
        .filter((home) => !named.has(home))
        .map(
          (home) =>
            `Command ${command}: a native operation writes home ${home}, which its writes does not name`,
        ),
      ...[...named]
        .filter((home) => !written.has(home))
        .map(
          (home) =>
            `Command ${command}: its writes names home ${home}, which none of its native operations writes`,
        ),
    ];
  });
}

/** Called by the generated product assembly, so a wrong `writes` stops codegen and every boot. */
export function assertProductDoor(product: string, declaration: Declared) {
  const refusals = doorRefusals(declaration);
  if (refusals.length)
    throw Error(`Product ${product} contradicts the write door:\n${refusals.join("\n")}`);
}

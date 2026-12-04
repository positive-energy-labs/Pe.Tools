import ts from "typescript";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Project the SDK types that product contracts compose with Zod. The SDK decodes its own envelopes.
const input = fileURLToPath(
  import.meta.resolve("@pe/revit-client/source/generated/pe-revit-contract"),
).replace(/\\/g, "/");
const output = fileURLToPath(new URL("../src/vendor/generated/pe-revit-wire.ts", import.meta.url));
const options: ts.CompilerOptions = {
  strictNullChecks: true,
  target: ts.ScriptTarget.ESNext,
};
const program = ts.createProgram([input], options);
const checker = program.getTypeChecker();
const source = program.getSourceFile(input)!;
type Shape =
  | string
  | { literal: unknown }
  | { union: Shape[] }
  | { array: Shape }
  | { optional: Shape }
  | { fields: Record<string, Shape> };
const definitions: Record<string, Shape> = {};
function shape(type: ts.Type): Shape {
  if (type.flags & ts.TypeFlags.Unknown) return "unknown";
  if (type.flags & ts.TypeFlags.Null) return "null";
  if (type.isStringLiteral() || type.isNumberLiteral()) return { literal: type.value };
  if (type.flags & ts.TypeFlags.BooleanLiteral)
    return { literal: checker.typeToString(type) === "true" };
  if (type.isUnion()) return { union: type.types.map(shape) };
  if (type.flags & ts.TypeFlags.String) return "string";
  // The SDK's opaque key is a JSON string. Its generated unique-symbol brand is type-only.
  if (
    type.aliasSymbol?.name === "DocumentKey" &&
    type.isIntersection() &&
    type.types.some((part) => part.flags & ts.TypeFlags.String)
  )
    return "string";
  if (type.flags & ts.TypeFlags.Number) return "number";
  if (type.flags & ts.TypeFlags.Boolean) return "boolean";
  if (checker.isTupleType(type)) throw Error(`Unsupported SDK tuple ${checker.typeToString(type)}`);
  if (checker.isArrayType(type))
    return { array: shape(checker.getTypeArguments(type as ts.TypeReference)[0]!) };
  const args = (type as ts.TypeReference).typeArguments;
  if (type.symbol?.name === "ReadonlyArray") return { array: shape(args![0]!) };
  if (type.flags & ts.TypeFlags.Object) {
    if (
      checker.getIndexInfosOfType(type).length ||
      type.getCallSignatures().length ||
      type.getConstructSignatures().length
    )
      throw Error(`Unsupported structured SDK type ${checker.typeToString(type)}`);
    if ((type as ts.ObjectType).objectFlags & (ts.ObjectFlags.Mapped | ts.ObjectFlags.Class))
      throw Error(`Unsupported structured SDK type ${checker.typeToString(type)}`);
    const name = type.symbol?.name;
    if (!name || name === "__type") return objectShape(type);
    if (!(name in definitions)) {
      definitions[name] = "unknown";
      definitions[name] = objectShape(type);
    }
    return name;
  }
  throw Error(`Unsupported SDK type ${checker.typeToString(type)}`);
}

function objectShape(type: ts.Type): Shape {
  return {
    fields: Object.fromEntries(
      checker.getPropertiesOfType(type).map((property) => {
        const declaration = property.valueDeclaration!;
        if (property.flags & ts.SymbolFlags.Optional) {
          if (!ts.isPropertySignature(declaration) || !declaration.type)
            throw Error(
              `Unsupported optional SDK field ${checker.typeToString(type)}.${property.name}`,
            );
          return [property.name, { optional: shape(checker.getTypeAtLocation(declaration.type)) }];
        }
        return [property.name, shape(checker.getTypeOfSymbolAtLocation(property, declaration))];
      }),
    ),
  };
}

const selected = [
  "SessionObservation",
  "ProcessIdentity",
  "DocumentInfo",
  "SessionDocument",
  "DocumentHoldings",
  "Holdings",
  "UpdatePlan",
  "UpdateRevit",
  "UpdateReceipt",
];
const sdkExports = checker.getExportsOfModule(checker.getSymbolAtLocation(source)!);
for (const name of selected) {
  const symbol = sdkExports.find((symbol) => symbol.name === name);
  if (!symbol) throw Error(`SDK contract has no export ${name}`);
  const projected = shape(checker.getDeclaredTypeOfSymbol(symbol));
  definitions[name] ??= projected;
}
const text = `// DO NOT EDIT. Projected from pe-revit-contract.ts by scripts/sdk-wire.ts.\n// Product Zod composition only. The SDK client decodes CLI envelopes and results.\nimport type * as SDK from "../../pe-revit-contract.ts";\nexport interface SelectedSdkTypes {\n${selected.map((name) => `  readonly ${name}: SDK.${name};`).join("\n")}\n}\nexport const contractSha256 = ${JSON.stringify(createHash("sha256").update(readFileSync(input, "utf8").replace(/\r\n/g, "\n")).digest("hex"))};\nexport const wire = ${
  "{\n" +
  Object.entries(definitions)
    .map(([name, value]) => `  ${JSON.stringify(name)}: ${JSON.stringify(value)}`)
    .join(",\n") +
  "\n}"
};\n`;
if (process.argv.includes("--check")) {
  if (readFileSync(output, "utf8").replace(/\r\n/g, "\n") !== text)
    throw Error("SDK wire projection drift: run node scripts/sdk-wire.ts");
} else writeFileSync(output, text);

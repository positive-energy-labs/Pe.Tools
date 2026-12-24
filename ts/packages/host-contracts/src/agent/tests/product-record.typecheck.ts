import type { CellKind } from "../cell-kind.ts";
import { cell, type Cell, type ProductDeclaration, type StoredWork } from "../product.ts";

const mm = { kind: "number", unit: "mm" } as const;
const length: CellKind<number> = {
  display: (value) => `${value} mm`,
  parse: () => ({ ok: false, reason: "" }),
  same: (a, b) => a === b,
};

export function productRecordTypecheck(declared: ProductDeclaration, stored: StoredWork) {
  const recorded: Cell = cell(mm, "subject", { label: "Chosen diameter", recordable: true });
  const draft: Cell = cell(mm, "subject");
  // @ts-expect-error A recordable cell carries the label its decision file is read by.
  const unlabeled: Cell = cell(mm, "subject", { default: 25, recordable: true });
  const shared = {
    publishes: { "hydronic.sizing": { fields: { diameter: { unit: "mm" } } } },
    consumes: ["mep.system.members"],
    kinds: { chosen: length },
  } satisfies Pick<ProductDeclaration, "publishes" | "consumes" | "kinds">;
  // @ts-expect-error A reading is named `<owner>.<name>`, never by a bare word.
  const bare: ProductDeclaration["consumes"] = ["members"];
  const kept: unknown = stored.problems.length ? stored.doc : stored.schemaVersion;
  void [recorded, draft, unlabeled, shared, bare, kept, declared.readings, declared.publishes];
}

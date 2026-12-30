import { assertUniqueProductKeys } from "./assembly-checks.ts";
import { isManualJEnabled, pageKeySchema, settingOwner } from "@pe/host-contracts/agent";
import { kindOf } from "@pe/host-contracts/agent/cell-kind";
import { sheetCells, type ProductDeclaration } from "@pe/host-contracts/agent/product";
import type { SettingOwner } from "@pe/host-contracts/agent/setting-owners";
import { apertureGatewaySchema, defaultApertureGateway } from "@pe/host-contracts/aperture";
import { z } from "zod";

const apertureGatewaySettingSchema = z.union([apertureGatewaySchema, z.literal(false)]);

const platformSettingOwners = {
  toolbar: {
    bindings: [],
    ...settingOwner([
      {
        name: "toolbar.ribbon",
        label: "Ribbon Page",
        default: null,
        domain: { kind: "text", shape: pageKeySchema },
        home: {
          at: "setting",
          owner: "toolbar",
          path: ["ribbon"],
          tiers: ["firm", "project", "user"],
        },
      },
    ]),
  },
  aperture: {
    bindings: [],
    managedBy: "PUT /pe/aperture",
    undoRefusal: "Change the Aperture gateway from its card in Settings › Host.",
    ...settingOwner([
      {
        name: "aperture.gateway",
        label: "Aperture gateway",
        default: defaultApertureGateway,
        domain: { kind: "value", shape: apertureGatewaySettingSchema },
        home: { at: "setting", owner: "aperture", path: ["gateway"], tiers: ["firm", "user"] },
      },
    ]),
  },
} satisfies Record<string, SettingOwner>;

const PEA_PERMISSION =
  'Only the person can change what Pea may do without asking. Nothing was changed. Ask them to open /settings, set "Setting owner" to pea and the tier to user, change "Pea in <product>", then press "Save pea settings at user".';
const standing = (product: string) => ({
  name: `pea.standing.${product}`,
  label: `Pea in ${product}`,
  default: "stage",
  domain: {
    kind: "enum" as const,
    shape: z.enum(["stage", "apply"]),
    choices: [
      { value: "stage", label: "Stage for review" },
      { value: "apply", label: "Apply and record" },
    ] as const,
  },
  home: {
    at: "setting" as const,
    owner: "pea",
    path: ["standing", product],
    tiers: ["user" as const],
  },
});

type Declared = Parameters<typeof sheetCells>[0] & {
  readonly id: string;
  readonly kinds?: ProductDeclaration["kinds"];
  readonly settingOwners: Readonly<Record<string, SettingOwner>>;
};
let installed: () => readonly Declared[] = () => [];
export const servePodProducts = (source: () => readonly Declared[]) => void (installed = source);

function assemble(products: readonly Declared[]) {
  const acting = products
    .filter((product) => Object.keys(product.commands).length || product.sheetWrites)
    .map((product) => standing(product.id));
  const declared = [
    platformSettingOwners,
    ...products.map((product) => product.settingOwners),
    { pea: { bindings: acting, personOnly: PEA_PERMISSION, ...settingOwner(acting) } },
  ];
  assertUniqueProductKeys("settings owner", declared);
  const owners: Readonly<Record<string, SettingOwner>> = Object.assign({}, ...declared);
  const cells = new Map(
    products.map((product) => [
      product.id,
      Object.fromEntries(
        Object.entries(sheetCells(product)).map(([name, cell]) => [
          name,
          { ...cell, kind: product.kinds?.[name] ?? kindOf(cell.domain) },
        ]),
      ),
    ]),
  );
  return { owners, acting, cells };
}
const qualified = (pod: Declared): Declared => ({
  ...pod,
  settingOwners: Object.fromEntries(
    Object.entries(pod.settingOwners).map(([name, owner]) => [
      name,
      { ...owner, bindings: owner.bindings.map((b) => ({ ...b, name: `${pod.id}.${b.name}` })) },
    ]),
  ),
});
export function assembleProducts(builtIn: readonly Declared[]) {
  const compiled = assemble(builtIn);
  let held: { readonly pods: readonly Declared[]; readonly all: typeof compiled } = {
    pods: [],
    all: compiled,
  };
  const today = () => {
    const pods = installed();
    if (pods.length !== held.pods.length || pods.some((pod, i) => pod !== held.pods[i]))
      held = { pods, all: assemble([...builtIn, ...pods.map(qualified)]) };
    return held.all;
  };
  const isVisibleOwner = (name: string) => name !== "loads" || isManualJEnabled();
  return {
    builtInSettingOwners: Object.freeze(Object.keys(compiled.owners)),
    settingOwner: (name: string): SettingOwner | undefined =>
      isVisibleOwner(name) && Object.hasOwn(today().owners, name)
        ? today().owners[name]
        : undefined,
    settingOwnerNames: (): readonly string[] => Object.keys(today().owners).filter(isVisibleOwner),
    productCells: (product: string) => today().cells.get(product),
    peaStanding: (product: string) => today().acting.find((b) => b.home.path[1] === product),
  };
}

import { commandTable } from "./generated/command-axes.generated.ts";
export { commandCatalogAxes, commandTable } from "./generated/command-axes.generated.ts";
export type CommandKey = keyof typeof commandTable;

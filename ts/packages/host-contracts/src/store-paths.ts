import { z } from "zod";
const homePathBrand = Symbol("home-path");
const statePathBrand = Symbol("state-path");
const homePathSchema = z.string().brand<typeof homePathBrand>();
const statePathSchema = z.string().brand<typeof statePathBrand>();
export type HomePath = z.infer<typeof homePathSchema>;
export type StatePath = z.infer<typeof statePathSchema>;
export const mintHomePath = (path: string): HomePath => homePathSchema.parse(path);
export const mintStatePath = (path: string): StatePath => statePathSchema.parse(path);

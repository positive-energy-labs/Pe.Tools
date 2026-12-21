import { join, resolve } from "node:path";

export const webRoot = resolve(import.meta.dirname, "../apps/web");
export const webClient = join(webRoot, "dist", "client");

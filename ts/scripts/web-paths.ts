import { join, resolve } from "node:path";

/** Checkout tooling launches Vite here and stages or tests its built client. */
export const webRoot = resolve(import.meta.dirname, "../apps/web");
export const webClient = join(webRoot, "dist", "client");

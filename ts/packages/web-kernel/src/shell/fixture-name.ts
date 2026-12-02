import { browserAddress, browserHasDocument } from "./browser-address";

/** Presence isolates every route; an unknown or empty name never falls through to the host. */
export const fixtureName = (search: Record<string, unknown>): string | null =>
  typeof search.fixture === "string" ? search.fixture : null;
export const currentFixture = () =>
  !browserHasDocument() ? null : fixtureName(Object.fromEntries(browserAddress().searchParams));

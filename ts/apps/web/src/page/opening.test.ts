import { expect, test } from "vite-plus/test";
import type { CapabilityCatalog } from "@pe/agent-contracts";
import { pageOpening } from "./opening";

// ADR 0062 rule 5 in the browser's openers (the plus, a workbench link, Pea's open): each asks
// `pageOpening` for a Page opened with no target.
const catalog = {
  capabilities: [
    { kind: "page", projection: { openUrl: "/pages/plain/", pageNeeds: "none" } },
    { kind: "page", projection: { openUrl: "/pages/report/", pageNeeds: "document" } },
  ],
} as unknown as CapabilityCatalog;
const open = [
  { key: "a", family: false },
  { key: "b", family: false },
];
test.each([
  ["plain", 0, undefined],
  ["plain", 1, undefined],
  ["plain", 2, undefined],
  ["report", 0, undefined],
  ["report", 1, "a"],
  ["report", 2, undefined],
  ["unlisted", 1, undefined],
] as const)("a Page %s with %i open opens on %s", (slug, count, expected) => {
  expect(pageOpening(slug, catalog, open.slice(0, count))).toBe(expected);
});

// Review 2, unconfirmed 3: until the catalogue arrives a Page's need is unknown, and unknown must
// not read as "none". A workbench link or Pea's open that lands first still records the sole document.
test.each([
  [0, undefined],
  [1, "a"],
  [2, undefined],
] as const)(
  "a Page opened before the catalogue arrives, with %i open, opens on %s",
  (count, expected) => {
    expect(pageOpening("report", undefined, open.slice(0, count))).toBe(expected);
  },
);

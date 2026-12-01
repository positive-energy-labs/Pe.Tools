import { expect, test } from "vite-plus/test";
import { emptyListSearch, pickListPill, routeAddress } from "@pe/agent-contracts";
import { createMemoryHistory } from "@tanstack/react-router";
import { addressHref } from "./address-transport";

test("typed and already encoded list searches cross the address once and decode identically", () => {
  const search = pickListPill(
    { ...emptyListSearch(), keywords: 'air: "RV-28" & supply' },
    "airType",
    "SupplyAir",
  );
  const contract = routeAddress("duct-systems");
  const history = createMemoryHistory();
  for (const value of [search, contract.write({ systemSearch: search }).systemSearch]) {
    const link =
      typeof value === "string"
        ? `/duct-systems?${new URLSearchParams({ systemSearch: value })}`
        : contract.link({ systemSearch: value });
    const query = new URL(link, "http://test.invalid").searchParams;
    history.push(addressHref("/duct-systems", query));
    const entry = new URLSearchParams(history.location.search);
    expect(entry.get("systemSearch")).toBe(JSON.stringify(search));
    expect(contract.read(Object.fromEntries(entry)).page.systemSearch).toEqual(search);
  }
  const cleared = new URL(
    contract.link({ systemSearch: emptyListSearch() }),
    "http://test.invalid",
  );
  expect(cleared.searchParams.has("systemSearch")).toBe(false);
});

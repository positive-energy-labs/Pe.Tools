import { shellActivity } from "@pe/host-contracts/agent";
import { closeSharedPeDb, sharedPeDb } from "@pe/host-internal/sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { BrowserTabs, readBrowserTabs, shownBrowserTabs } from "../src/browser-tabs.ts";

const t0 = 1_798_083_000_000;
const row = shellActivity.data.shape.rows.element;
const docs = { tab: "A", url: "https://docs.example/d/1", title: "Load calc" };
const meet = {
  tab: "B",
  url: "https://meet.google.com/abc-defg-hij",
  title: "Meet - Coordination",
};
const news = { tab: "C", url: "https://news.example/", title: "News" };

test("tabs become spans that end on change, on close and when the Host stops", ({
  onTestFinished,
}) => {
  const path = join(mkdtempSync(join(tmpdir(), "pe-tabs-")), "pe.db");
  const db = sharedPeDb(path);
  onTestFinished(() => closeSharedPeDb(path));
  expect(readBrowserTabs(db.db, t0, t0 + 60_000)).toEqual([]);
  const tabs = new BrowserTabs(db);
  tabs.observe(t0, [docs, meet, news]);
  tabs.observe(t0 + 5000, [docs, meet, news]);
  tabs.observe(t0 + 10_000, [{ ...docs, title: "Load calc v2" }, meet]);
  tabs.observe(t0 + 15_000, [{ ...docs, title: "Load calc v2" }, meet]);
  new BrowserTabs(db).observe(t0 + 60_000, []);
  const all = readBrowserTabs(db.db, t0, t0 + 120_000);
  for (const each of all) row.parse(each);
  expect(
    all.map(({ tab, title, at, through, end }) => [tab, title, at - t0, through - t0, end]),
  ).toEqual([
    ["A", "Load calc", 0, 10_000, "ended"],
    ["B", "Meet - Coordination", 0, 15_000, "ended"],
    ["C", "News", 0, 10_000, "ended"],
    ["A", "Load calc v2", 10_000, 15_000, "ended"],
  ]);
  expect(readBrowserTabs(db.db, t0 + 15_001, t0 + 120_000)).toEqual([]);
  const shown = shownBrowserTabs(all, [
    { at: t0 + 2000, through: t0 + 4000, title: "Load calc - Helium" },
    { at: t0 + 20_000, through: t0 + 30_000, title: "News - Helium" },
  ]);
  expect(shown.map(({ tab, title }) => [tab, title])).toEqual([
    ["A", "Load calc"],
    ["B", "Meet - Coordination"],
  ]);
});

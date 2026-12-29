# @pe/browser

Direct Chrome DevTools Protocol (CDP) wrapper for library callers, tests, and Pea shell agents. No Playwright runtime, no Python, no separate keeper/guardian daemon processes.

- **Typed & raw CDP:** Known commands use type-only `devtools-protocol` mappings (`send`); `sendRaw` forwards arbitrary commands returning `unknown`.
- **Ergonomic primitives on top of CDP:** JSON-checked `evaluate(fn, ...args)`, trusted `gestures(page)` (`click`, `type`, `press`, `shot`, `hover`, `locate`), compact AX-tree `snapshot()` with `@e1` refs, `download()`, which moves a tab's file out of the browser's own download folder and never changes where the person's downloads go, and `activeTab()` / `bringToFront()`.
- **Collaborative sessions via `Pe.Host`:** When `Pe.Host` is running, daily Chrome/Edge/Helium/Vivaldi attach (`attach`) and persistent Pea sessions (`launch --visible --persistent`) route through `Pe.Host`'s single long-lived `/pe/browser/ws/:id` raw-CDP multiplexer—so Chromium 144+ asks "Allow" once per browser launch and browsers outlive every agent shell. The relay accepts only local callers that present the Host's service token, which `@pe/browser` reads from the Host's service receipt. Standalone `@pe/browser` works over direct CDP with zero dependency on `Pe.Host`.
- **No arbitrary in-browser guardrails:** Only OS/Chrome physics and politeness (never close pre-existing user tabs on attached browsers; verify owner marker before deleting temporary profiles).

## Library usage

```ts
import { gestures, openBrowser } from "@pe/browser";

const browser = await openBrowser({ mode: "headless" });
try {
  const page = await browser.page({ url: "https://example.com" });
  const snap = await page.snapshot();
  console.log(snap.tree);
  await gestures(page).click("@e1");
  const title = await page.evaluate(() => document.title);
  console.log(title);
} finally {
  await browser.close();
}
```

## CLI (`pea browser` / `pe-browser`)

```bash
pea browser guide
pea browser attach
pea browser launch --visible --persistent
pea browser active SESSION
pea browser SESSION open https://example.com
pea browser targets SESSION
pea browser SESSION snapshot --target TARGET
pea browser SESSION text --target TARGET
pea browser SESSION click --target TARGET --ref @e1
pea browser SESSION download --target TARGET --click-ref @e2 --dir ./downloads
pea browser SESSION Page.navigate --target TARGET --params-file nav.json
pea browser stop SESSION
```

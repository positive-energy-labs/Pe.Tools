# Product browser smoke

From `ts`, run `pnpm test:browser:product`. This is the "product boot smoke" stage in `mise run verify`.
It starts a source Host with an isolated product home, then opens the frontend in owned headless Chrome.
The check opens the Desk tutorial through its visible button to prove the product is interactive.
It closes its browser and Host on exit.

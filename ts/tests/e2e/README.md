# Product browser smoke

From `ts`, run `pnpm test:browser:product`. This is the "product boot smoke" stage in `mise run verify`.
It starts the source Host and Vite frontend through `startHostInstance`, with private product folders, then opens the frontend in owned headless Chrome.
The check opens the Desk tutorial through its visible button to prove the product is interactive.
It closes its browser and Host on exit. A Host that does not stop fails the check.

`verify` does not run the built mode. To check built pages and feed reconnect, build `@pe/host` and `@pe/web`, set `T3CODE_PE_DIR` to a built p3 checkout and add `--built`.

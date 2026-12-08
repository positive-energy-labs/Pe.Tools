# T3 contracts

`t3tools-contracts-0.1.13.tgz` is `packages/contracts` from `pingdotgg/t3code` at tag `v0.1.13`
(`bc0f04da94f64b5e487c598761a43b4cf06b2ac9`), the same tag `scripts/stage-t3.mjs` stages
the `t3` sidecar from. T3 does not publish it. `src/` is unmodified (tests removed); `dist/` was
built against this workspace's `effect`:

```sh
git -C <t3code> archive v0.1.13 packages/contracts | tar -x --strip-components=2 -C <dir>
cd <dir> && find src -name '*.test.ts' -delete && ln -s <Pe.Tools>/ts/node_modules node_modules
vp pack src/index.ts src/settings.ts src/relay.ts --format esm --outDir dist --dts false
```

The package exports `"import"`/`"default": "./dist/<entry>.mjs"` (jiti resolves through `require`) and `"types": "./src/<entry>.ts"`, because
declaration emit fails on five oversized inferred types upstream, and lists `effect` as a peer so it
shares this workspace's instance. Bump it with the sidecar, never alone.

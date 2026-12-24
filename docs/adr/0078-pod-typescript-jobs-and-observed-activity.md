# Pods run TypeScript and write activity rows

## Context

The activity read (ADR 0076) grew one hand-written lane per vendor: Google Chat, Google Meet, Google Calendar, Fireflies. The owner reopened that on 2026-12-24: "we need to keep the future adaptable for any inputs. like different calendar, teams or zoom instead of meet, different meeting recorder, other sources like forma issue tracker, procore", and "pods are a good backdoor to avoid us locking fragile code in our bundle, and to allow any user/firm to create their own scrapers." Scraping code breaks when a vendor changes a page, and a fix should not wait for a release.

ADR 0045 said a Pod is Pages plus C# scripts. Its reason was that compiled Pod routes "need build and version match". A TypeScript file the shipped Node runs as written needs neither, so that reason does not reach it. The owner also wants our TypeScript libraries to be what Pods are written in: "its the entire reason I'm trying to build my domain libs, typed browser api, pe/pod primitives, etc into typescript".

Two outside counsels compared ways to give a Pod file our packages. Copying `node_modules` was about 150 MB. Shipping source failed because Node will not strip types under `node_modules`. One re-exporting package was rejected by the owner as a second vocabulary. Separate bundles per library each carry their own copy of shared code, so values made by one are not recognised by another.

## Decision

The activity read has one generic row, `observed`, and one write, `activity.observe`, open to any local caller the Host already admits for writes. A row carries the writer's name in `from`, a time or span, a `kind`, a `title` and the writer's own `data`. The Host stores it and does not interpret it. A row that says it is still going ends at the read's horizon while its writer keeps its promised cadence.

A Pod may list TypeScript files under `jobs` in `pod.json`, each with an interval. The Host runs each with the Node it ships, with no build step, and starts it again at the next interval if it is not still running. `pea run <file>` runs one by hand the same way. Only syntax Node can erase is allowed.

A Pod file imports our packages under their real names. The install carries one bundle of them built together, their declaration files, and the declaration files of the outside packages those mention. A resolve hook passed to Node maps `@pe/*` to that bundle. A Pod's `tsconfig.json` extends one file at a fixed machine path that the Host rewrites to point at the installed bundle, so the same Pod folder type-checks on every machine.

Chat, Meet, calendar and Fireflies are jobs of the shipped Activity Pod. The Host keeps only what needs the operating system or files a Pod cannot reach: the Tray's samples, Bluebeam session files and browser tabs.

## Consequences

- This supersedes ADR 0045's "C# scripts" as the only Pod code. Pages remain the only Pod UI.
- The packages a Pod can import are not a stable contract. They change with any release, and a Pod that breaks is fixed by Pea against the new types.
- A package joins the bundle by adding its entry to the build. Until then a Pod cannot import it.
- Any admitted local program can add rows under any name, so a reader weighs a row by its `from`. Each name keeps its own newest rows, so one writer cannot push out another's, and the number of names is capped so the read's coverage stays small.
- Pea's own shell holds no caller context, so `pea run` there can read but its write is refused.
- A machine with two signed-in people shares one pointer file; the last Host to start wins. Both installs have the same shape, so types still resolve.
- An older install rejects a `pod.json` that has `jobs`, so a Pod using them needs this release.

# The Tray reads inside the front window and which applications hold the microphone or camera

## Context

[ADR 0076](0076-private-local-activity.md) records the foreground process and its window title. A title does not say which page of a drawing set or which web address was in front, and a call leaves no trace once its window is behind another. The owner asked on 2026-12-24 for application-specific detail "without per-vendor code", for any desktop application, and for meetings "you actually attended" whatever the vendor. Asked whether microphone and camera use counts as attention, the owner answered "prob yes".

The alternatives were a reader per vendor (the Meet page reader and the browser tab sampler that [ADR 0078](0078-pod-typescript-jobs-and-observed-activity.md) kept in the Host), a browser extension, and the operating system's own surfaces. Only the last covers an application nobody wrote a reader for. Windows exposes two: UI Automation, which every accessible desktop application answers, and the per-user consent store, where Windows itself writes which application is using the microphone or camera.

## Decision

A foreground sample carries `detail`: named values the Tray reads out of the front window through UI Automation. One table in the Tray says, per process name, which element to read (by class name or automation id), whether to take its value or its name, and whether it is an address. Adding an application is adding a row. An address is stored without its query string, and its fragment is kept only when it is a plain anchor. A value that changes starts a new span, exactly as a changed title does.

A value is recorded only when settled. An editable element that has keyboard focus is being typed into, so the Tray does not read it. A value that is unsettled or unreadable keeps its last reading while the same window shows the same title. Typing in an address bar therefore neither records the typed text nor starts a span. A field with no reading is absent, and absence means nothing.

Every foreground, idle and locked sample also carries the applications Windows reports as holding the microphone or camera. The Host keeps these as their own `capture` spans, one per device and application, independent of what is in front, in the same private namespace and under the same row cap as the window spans. A break in observation ends a span as unknown; it is never bridged.

This supersedes three statements of ADR 0076:

- "The Tray observes the foreground process and up to 512 characters of its window title": it also reads the table's elements inside that window and the device consent store.
- Idle is "five minutes without input", and a foreground span "extends only through input confirmed": a held microphone or camera also confirms the person is present. While one is held the Tray does not report idle and the span extends through each sample. Lock still excludes.
- "Its menu discloses window titles": the menu names web addresses and microphone and camera use as well. The one switch still stops all of it.

Everything else in ADR 0076 stands: private ownership, the cap, honest ends, and who may read.

## Consequences

- The record now holds the address of the front browser tab, private windows included, and when each application used the microphone or camera. A path can carry a meeting code, a document id or a name. Model providers see these when Pea reads the record.
- Any application that holds a device keeps the person from going idle: a dictation tool, a recorder left running, or a device entry Windows failed to close. The `capture` row names the application so a reader can weigh it, but the attention partition cannot.
- A device user is named by its executable, or by its package name for a Store application, which need not equal the foreground process name.
- A UI Automation read crosses into another process. The Tray gives each sample a fixed time budget and never starts a second read while one is outstanding, so a hung application costs that sample its detail and nothing more. An elevated or protected window answers nothing and has no detail.
- Asking a Chromium browser for its address bar turns on that browser's accessibility support. The cost to the browser is not measured.
- A table row is code in the Tray, so a new application waits for a release. A row that a person or Pea could add on the machine is not built.
- The Host's browser tab sampler and the Meet page reader are now redundant for "what address was in front" and "was I in a call". They are not removed here.

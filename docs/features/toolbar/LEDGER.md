# toolbar ledger

The Revit-side surfaces for Pe items: the web strip (WebView2 in a ribbon panel), the dockable WebView2 pane, and native buttons for keyboard shortcuts and the Quick Access Toolbar. Spike evidence lives on branch `spike/revit-ui-primitives` (`spike/VERDICTS.md`, rounds 1 to 3, last at `077465ce`). The ribbon reconciler spike for the SDK is on `spike/ribbon-reconcile` in `Pe.Revit.Sdk-ribbon-reconcile`.

## Decided

- 2026-12-23, Find lists Revit's File menu (Save, Save As, Export, Print and the rest) before the ribbon commands. It used to read only ribbon tabs, so typing "Save" offered Save Selection. Undo and Redo sit only on the Quick Access Toolbar and are not listed.
- 2026-12-23, PROVEN[controlled Revit 2026 on `windows-desk`, `1c8de4932`, `.artifacts/closeout-20261222/fans/live/ribbon4.json`]: typing Save and Enter in Find saves the real file from the browser, tray, pane and the Find window inside Revit, and Esc returns the keyboard to the drawing. Find opens a view and an element, and lists Save As, Export, Print and Options. When another document is in front it offers no commands, the direct Save is refused and neither file changes; Save returns when the document does. The Host used to keep the old commands for up to 15 seconds because it compared which documents were open, not which was active.
- 2026-12-08 (one-surface-20261208), retired `Pe.Revit.Ui`, all five WPF palettes, and the Schedule and Family Foundry WPF windows to zero lines. `Pe.Revit.WebView` ships One Find as a pre-warmed WebView2 overlay on Revit 2025/2026. Revit 2023/2024 use the browser on `net48` with zero WebView2.
- 2026-12-08 (one-surface-20261208), the owner kept the roughly 900-line ribbon WebView strips and ratified the One Find latency targets of <50 ms median warm show, <5 ms C# admission, and <15 ms including WebView2 IPC.
- 2026-12-08 (one-surface-20261208), the owner chose `QQ` as the default One Find shortcut, seeded safely once per Revit year. Click-outside `LostFocus` dismisses the overlay without stealing focus. `Esc` returns focus to `AfxFrameOrView`.

- 2026-11-27, kaitpw ("yes to 1 and 2 for sure"): build the native Pod buttons and the startup-registered WebView2 pane. The original version and WPF decisions were superseded by One Find on 2026-12-08.
- 2026-11-27, kaitpw ("beautiful ... but yes!"): one ribbon panel per tier, Firm, Project and Mine. Tiers are never merged into one list.
- 2026-11-27, the web strip is the main toolbar surface, and native buttons exist only for keyboard shortcuts and the Quick Access Toolbar. kaitpw: "i genuinely cannot see any reason that makes the native slots better than the webview in ribbon".
- 2026-11-29, kaitpw: a tier's toolbar is one Page, named by a pointer in that tier's settings. "a usre can ask pea to make it whatever they want ... editor ui seems like to much ceremonial machinery".
- 2026-11-30, each tier starts unset and shows a collapsed gear-only panel. A set tier shows its Page plus the gear. The gear chooses or clears that tier's Page, which must come from the same or a more widely visible home. Project's gear also offers “Change project folder”. When Project has no home, the leading control is “Choose this project's folder”.
- 2026-11-29, kaitpw ("biig agree"): one key grammar. Every Do palette row is a `pe.find` row whose key `pe.do` runs with that kind's one main act: script runs, op calls, tool and Page open, Revit postable command posts. The Host saves a Place when a tool or Page opens. Pea can also open through `route:<tool>.set` while that input still allows an omitted Place.
- 2026-11-29, kaitpw: Tasks and their machinery are deleted ("useless now that I have pods/ops/scripts"). `PodScriptTaskItem` moves to the Scripts tab.
- 2026-11-29, kaitpw: the host-down palette is not accommodated ("revit bridge starts host if none exists"). The Do palette becomes a view over the host's catalog, and the `ScriptFileTemplates.cs` sentence promising host-disconnected runs is deleted with it.
- 2026-11-29, kaitpw ("i like this"): `<pe-do key=...>` is the button primitive in `pe.js`. It takes label, icon and description from the catalog row, shows a refusal when unavailable, shows busy and receipt, offers safe or full for scripts, and returns keyboard focus to the Revit view after every non-text click (spike W4: without it the next `VV` lands in the page).
- 2026-11-29, kaitpw ("I want the script ux to be homogenous"): every catalog row carries an icon. Revit commands use their ribbon image, entry points a new `pod.json` `icon`, Pages their own `<link rel=icon>`, tools the route directory icon.
- 2026-11-29, kaitpw: "give this item a shortcut" is the palette's existing shortcut editor aimed at a native button for that item ("agreed"; "the most occam solution").
- 2026-11-29, kaitpw: the strip renderer owns the leading control on each tier panel. Pea and Pages reach the same project-home act by key.
- 2026-11-30, the three fixed Focus Firm/Project/Mine toolbar commands bind through Revit's Keyboard Shortcuts dialog. Per-item shortcut assignment separately needs SDK keyed dispatch.
- 2026-11-30, round 3 (Revit 2025.5, controlled session `ui-primitives-r3-r25`): a live UIFramework shortcut assignment binds a button created at runtime after `ShortcutsHelper.LoadCommands()` re-runs, and shows it in Revit's Keyboard Shortcuts dialog. So a native shortcut button needs no pool and no restart. A startup button keeps its shortcut through re-pointing and relabeling.
- 2026-11-30, round 3: a native shortcut can focus a named element in the strip (search input, listbox); typing lands in the page, Down and Enter run the item, focus returns to the drawing and `VV` works. A native `<select>` popup draws below the strip.
- 2026-11-30, round 3: three strip panels on one shared WebView2 environment cost 9 WebView2 processes against 7 for one, one shared browser process, about 68 MB private bytes and 857 handles more across the WebView2 tree (point samples).

- 2026-12-01, the Revit pane draws Places and follows its own session by opening on each active document. The strip loads its Page directly, follows by navigating, and opens a Place in the pane through the Host. [ADR 0062](../../adr/0062-a-page-is-a-tool-its-document-is-in-its-address.md)

## Tried & rejected

- 2026-11-27, round 2: shortcuts for runtime buttons by writing `KeyboardShortcuts.xml` while Revit runs. The row never fires and the button is absent from the dialog.
- 2026-11-29, a host-owned shelf domain (item lists per tier, pin verbs, an editor). Replaced by one Page per tier; a Page already is user-owned content.
- 2026-11-30, round 3: `ShortcutsService` as written (`dotnet/Pe.Revit.Global/Ui/ShortcutsService.cs`). Writing the full command dictionary through `applyShortcutChanges` dropped other in-session bindings (the built-in `VG#VV`), and assignments did not survive a restart: `KeyboardShortcuts.xml` stayed byte-identical. `ShortcutEditorPanel` was never wired into the palette.

## Owed

- `O-FIND-UX` — Improve the awkward Elements facet toggle and restore the preview pane and right-click context menu lost in the cutover.
- `F-QQ-1` — Prove the `KeyboardShortcuts.xml` write on a live unbound profile. Preservation on an already-bound profile was proven across 192 bindings.
- `F-QQ-4` — Make `ShortcutsService.SetShortcuts` and add, remove, and clear share the atomic XML writer. They currently rely on in-memory-only `applyShortcutChanges`.
- `D-WC-24` — Run a controlled Revit 2024 smoke check once local bootstrap aligns. The Revit 2024 `net48` compile and zero WebView2 were proven.

- Per-item shortcuts (W2-D/J5) remain owner-held for SDK release and adoption. Round 4 proved persistence through Revit's `KeyboardShortcuts.xml` with `SaveShortcuts`. Verify on the production path that two keys run their own items after restart and preserve unrelated bindings.
- Drive the Do palette and shared catalog in Revit (J4), including Page and tool opens from the strip into the pane.
- Rerun Project Home (J3) live. The act writes only the model pointer, under the exact document fence; no marker file is written ([ADR 0064](../../adr/0064-the-pointer-alone-binds-a-project-home.md)). On a central, teammates see the pointer after a separate synchronization.
- Drive the starter quick command with live Revit (J7).
- Toolbar preview (J8). The preview must faithfully show the configured Page without executing it. In a 68px browser comparison, the scriptless sandbox showed the starter input but omitted the command matches that appeared in the normal frame. The normal frame retained the Page's action permissions, so the preview was withdrawn.
- SDK: land `context.Ribbon.Declare` from `spike/ribbon-reconcile`, then Pe.App's native shortcut buttons consume it.
- SDK: move receipt-retention cleanup out of the request path. `OpReceipt.Begin` (`Pe.Revit.Loader`, pinned `0.1.0-beta.227`) runs a synchronous scan of every `*.started.json` on the about 1 in 32 request IDs whose hash lands in bucket 0. With 12,000 receipts that cost 1.7 to 1.9 s per hit in a controlled Revit 2025 run, against about 3 ms for a miss; it was the 4.8 s "first catalog call". Keep the synchronous write-once admission and sweep from throttled maintenance, one at a time per store, deleting only aged temporaries. Evidence: `.artifacts/runs/toolbar-20261130/p057-first-call-cause.md`.
- SDK: agent sessions quarantine by default. `pe-revit session start` loads third-party add-ins unless `--quarantine` is passed; a lone checkout session on 2026-11-30 (journal 5220) loaded Naviate, whose login popup opened the owner's browser. Checkout and snapshot sessions should quarantine unless explicitly opted out.
- SDK: launch Revit without taking the foreground. Agent session starts and `hr --restart` activate the new Revit window and hijack the owner's typing (2026-11-30, launches at 13:10 and 13:23 matched two reports). Start the process without activation (for example `SW_SHOWNOACTIVATE`) and check whether Revit's own startup re-activates itself.
- 2026-12-01 live runs (controlled, quarantined Revit 2025; `.artifacts/runs/toolbar-20261130/live-8cd5d355/results-3.md`, `results-4.md`, `live-05ae6d82/results-5.md`) passed J1, J2, J4, J6, J7, J9, follow-active, Alt+Tab, the first key, and on `05ae6d82` the folded panel's Open in pane and gear and 20 fold/widen cycles. Still owed: J3 and J5 (owner hands-on; J5 needs a restart and a shortcut-file backup). The folded panel's buttons reach UI Automation in only 5 of 9 flyouts though they always paint. Open in pane logs nothing, so 2 missed clicks in 14 stayed unexplained. Disabled-under-modal is unreachable because a modal closes the flyout; only a disabled-frame stand-in was checked.
- `SURFACE_SHELLS` entries for the strip and the pane (`ts/packages/agent-contracts/src/route-directory.ts:104`).
- Carried from round 2: placement-time behavior of a strip click (W10), per-monitor DPI, a kernel-handle soak for popover, reload and collectible paths, the strip restore-width wart, and pane typing versus Revit shortcuts (D5).

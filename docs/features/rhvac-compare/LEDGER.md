# RHVAC Compare ledger

## Decided

- 2026-10-13, RHVAC Compare is a portable Pod with a Page and a Revit-free companion runner. `Pe.Shared.Rhvac` owns saved-file extraction, VB6 value decoding and comparison; `Pe.Rhvac.Tool` is the thin CLI/HTTP adapter. The installed Page scripting door requires Revit and is not the execution path for file reads.
- 2026-10-13, the user confirmed a saved, explicit identity registry. Stable logical room/system keys map each source SHA-256 to a row Number; an omitted assignment is unknown, explicit null is not present, and duplicate keys/assignments fail closed. Source slots and names never silently create correspondence.
- 2026-10-13, static export freezes all loaded source bytes, snapshots, registry assignments and ordered-pair comparisons into one HTML viewer. The live companion connection is stripped. The Pod home is `Documents/Pe.Tools/Pods/rhvac-compare`; its Page is `/pages/rhvac-compare--compare/`.
- 2026-10-13, extraction uses an embedded 32-bit PowerShell/Jet adapter over an owned temporary copy. C# handles domain decoding and comparison. The reader accepts `.rh9`, `.rh10` and `.r10`; VB6 scalar type 4 is single precision, both observed scalar separators are read, and non-finite values have valid JSON tags.
- 2026-12-24, one 32-bit PowerShell process reads every database of a report, and is replaced only when it dies or passes 60 seconds on one database. One process per database took 110 s on a real report with 126 embedded databases; one process takes 18 s and writes the same bytes. The tool names an unreadable report or a missing Jet driver with a `code` in its error JSON, so the host never reads message text to tell them apart.
- 2026-12-24, the install ships `Pe.Rhvac.Tool`, and an installed host runs only that copy. It targets .NET Framework 4.8 because Windows 10 1903 and later include it and the installed launcher already needs it; its old .NET 8 target would have needed a runtime that a clean PC lacks. The tool itself is 64-bit. Only the PowerShell process it starts must be 32-bit, because that process loads the Jet driver.

## Tried & rejected

- 2026-10-13, the ad hoc Python report could not regenerate its embedded-database comparisons, and exported labels had corrupted Unicode. The retained raw extraction matched fresh reads; the replacement has one complete reader/comparison pipeline and preserves source bytes before invoking Jet.
- 2026-10-13, pairing rooms/systems by Number or assemblies by index does not establish physical identity. The Pod requires explicit room/system assignments and displays stored assembly order/length without declaring reorders engineering-neutral.
- 2026-10-13, relying only on `/pages/pe.js` `pe.fetch` did not work on installed 0.7.24 because that exported helper was absent. The launcher stamps its own validated companion receipt into the live Page; static export removes it. No installed host or document binding was changed.

## Owed

- 2026-11-03, ISOFIX-R: `Pe.Rhvac.Tool` now requires a leading `--lane dev|installed --root <checkout or install root>` (it never infers its owner). The Pod's `launch.ps1` (user content, not in git) must pass it when its `tools/` runner is next rebuilt, e.g. `--lane installed --root "$env:LOCALAPPDATA\Positive Energy\Pe.Tools"`; the runner already copied into the Pod keeps its old bytes until then.
- Import the user's no-edit RHVAC 10 conversion and optional separately recalculated file; assign their records to the registry and compare conversion/save effects separately from audit inputs. Installed RHVAC is 10.1.57; the audit file records 10.1.17.
- Before route promotion, choose the host-owned file-operation adapter and Page principal/state integration. The Pod's local companion is the current adapter; no first-party route was added.

- Show the unresolved assembly category in the RHVAC export review before allowing it to become a zero row in the destination. [W-rooms-01-069]

- Move 3 baselined filesystem mutations in ts/apps/host/src/rhvac-ops.ts behind its owning write boundary and ratchet the allowance down. [owed-20261119 tooling-3-141, 1 item]
- Drive load comparison with a valid real database, a Pod launcher rebuilt with explicit lane and root, and a fresh APS sign-in. [owed-20261119 release-install-1-053, 1 item]
- Replace 1 counted type assertion in ts/apps/web/src/design-system/rhvac-native.integration.test.ts with typed fixtures or a checked constructor and ratchet the allowance down. [owed-20261119 tooling-3-367, 1 item]

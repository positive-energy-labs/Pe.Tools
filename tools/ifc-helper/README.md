# Pe.Tools Direct-IFC Helper (`pe-ifc-helper`)

Self-contained, separate out-of-process `IfcOpenShell` geometry extractor used by `Pe.Space.Runner` as Tier 2 of the hybrid direct-IFC reader:

1. **Tier 1 (in-process C# `IfcFastReader`):** Zero external dependencies. Handles tessellated IFC4 (`IfcPolygonalFaceSet`, `IfcTriangulatedFaceSet`, holes, mapped items, surface models) directly inside `Pe.Space` at 600–1,200 MB/s.
2. **Tier 2 (this separate process `pe-ifc-helper`):** Invoked only when Tier 1 reports constructive IFC2x3/CSG geometry (`IfcExtrudedAreaSolid`, `IfcBooleanResult`, `IfcRelVoidsElement`, etc.) and file size is within the bounded memory cap (256 MiB). Ships with a pinned standalone CPython `3.12.12` runtime and exact pinned wheels (`requirements.txt`) under `bin/ifc-helper/python/`, launched in isolated mode (`-I`). Emits canonical source-local `PESG` v1 binary chunks and a JSON manifest for `Pe.Space.Runner` to SHA-256 verify and stage.
3. **Fallback:** Whenever the helper is absent, exceeds the file-size cap, times out, fails, or produces partial/empty output, `Pe.Space.Runner` returns an explicit typed `native-fallback` reason (or explicit gaps when partial exploration is allowed) so Revit native geometry acquisition runs honestly. Direct-IFC geometry is always labeled `direct-ifc` (`completeness.directIfc = true`, never `exact`), never certifies `FullClear`, and never authorizes native writes.

## Process Isolation & LGPL-3.0 Compliance

`IfcOpenShell` (LGPL-3.0-or-later), `OpenCASCADE` (LGPL-2.1-with-exception), and `GEOS` via `Shapely` (LGPL-2.1) are never linked into `Pe.Space.dll`, `Pe.Space.Runner.exe`, `Pe.App.dll`, or `Pe.Host.exe`. All communication crosses an OS process boundary using CLI arguments and ephemeral `PESG` v1 / JSON files. See [THIRD-PARTY-NOTICES.md](../../THIRD-PARTY-NOTICES.md).

## CLI Contract (No Stdin)

- `python -I pe_ifc_helper.py --version`
- `python -I pe_ifc_helper.py --ifc <abs-ifc-path> --out-dir <abs-out-dir> [--scope-boxes-json <abs-json>] [--threads 1..6] [--timeout-seconds 1..25]`

Exit codes:
- `0`: Manifest and chunks written (`timedOut`, `failedElements`, `unidentifiedProducts`, and `iteratorErrors` disclose every non-acquired product).
- `2`: Invalid arguments or missing input file.
- `3`: `ifcopenshell` or `numpy` runtime dependency unavailable.
- `4`: IFC open or geometry initialization error.

## Replacing the Installed Helper (LGPL-3.0)

Pe.Tools resolves the installed helper strictly from `<installedRoot>/product.payloads.json` (`VersionedApp:ifc-helper`) and its co-located `<installedRoot>/bin/ifc-helper/python/` runtime—never from environment variables, `PATH`, or `cwd`. Users may replace `pe_ifc_helper.py` and/or the bundled `IfcOpenShell` package/runtime inside `<installedRoot>/bin/ifc-helper/` in place while keeping the CLI and `PESG` v1 manifest contract above.

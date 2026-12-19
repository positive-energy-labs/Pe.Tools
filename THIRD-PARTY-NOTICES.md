# Third-Party Notices

This product includes or interoperates with the following third-party open-source components.

## IfcOpenShell (Separate Helper Process)

- **Component:** IfcOpenShell (`ifcopenshell==0.9.0.post1`)
- **License:** GNU Lesser General Public License v3.0 or later (LGPL-3.0-or-later)
- **Upstream Source:** https://github.com/IfcOpenShell/IfcOpenShell
- **License Text:** https://www.gnu.org/licenses/lgpl-3.0.txt
- **Packaging & Isolation Boundary:**
  Pe.Tools ships `IfcOpenShell` inside a self-contained separate helper directory (`bin/ifc-helper/`, declared as `VersionedApp:ifc-helper` in `product.payloads.json`) and invokes it exclusively as an independent OS process (`bin/ifc-helper/python/` running `bin/ifc-helper/pe_ifc_helper.py` in isolated mode `-I`). Neither `IfcOpenShell` nor its native geometry libraries are statically or dynamically linked into `Pe.Space.dll`, `Pe.Space.Runner.exe`, `Pe.App.dll`, or `Pe.Host.exe`. All communication crosses the OS process boundary via documented CLI arguments and ephemeral `PESG` v1 binary/JSON files.
- **User Replacement (LGPL-3.0 Section 4):**
  Pe.Tools never executes an environment-selected helper binary. To substitute a modified or rebuilt `IfcOpenShell` runtime under LGPL-3.0, replace the files or bundled `python/` runtime inside `<installedRoot>/bin/ifc-helper/` in place while preserving the documented CLI and `PESG` v1 manifest contract in `tools/ifc-helper/README.md`.

## OpenCASCADE Technology (OCCT) (via IfcOpenShell Helper Process)

- **Component:** OpenCASCADE Technology (bundled inside the `ifcopenshell==0.9.0.post1` wheel in `bin/ifc-helper/python/`)
- **License:** GNU Lesser General Public License v2.1 with Open CASCADE Exception (LGPL-2.1-with-exception)
- **Upstream Source:** https://github.com/Open-Cascade-SAS/OCCT
- **License Text:** https://www.gnu.org/licenses/old-licenses/lgpl-2.1.txt

## CPython Standalone Runtime (via `bin/ifc-helper/python/`)

- **Component:** CPython `3.12.12` (relocatable `python-build-standalone` distribution)
- **License:** Python Software Foundation License Version 2 (PSF-2.0)
- **Upstream Source:** https://github.com/python/cpython and https://github.com/astral-sh/python-build-standalone

## Helper Python Dependencies (Pinned in `tools/ifc-helper/requirements.txt`)

- **NumPy** (`2.5.5`) — BSD-3-Clause — https://github.com/numpy/numpy
- **Shapely** (`2.2.0`, bundling GEOS under LGPL-2.1) — BSD-3-Clause (Shapely) / LGPL-2.1 (GEOS) — https://github.com/shapely/shapely
- **isodate** (`0.7.2`) — BSD-3-Clause — https://github.com/gweis/isodate
- **lark** (`1.3.1`) — MIT — https://github.com/lark-parser/lark
- **pyparsing** (`3.3.4`) — MIT — https://github.com/pyparsing/pyparsing
- **python-dateutil** (`4.0.0`) — Apache-2.0 / BSD-3-Clause — https://github.com/dateutil/dateutil
- **typing-extensions** (`4.16.0`) — PSF-2.0 — https://github.com/python/typing_extensions
- **tzdata** (`2026.6`) — Apache-2.0 — https://github.com/python/tzdata

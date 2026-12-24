"""The document-profiler and snowdon-ducts Pages on a real model: run their reads, keep a typed value over a reload, undo it.

    python tools/drives/pod-examples.py <alias or path of a mechanical model with duct systems>

Look at the pictures in ev/: each Page shows rows from this model, and after the reload only the typed value is left.
"""
import sys; sys.path.insert(0, "tools")

from drive import Drive

with Drive("pod-examples") as d:
    d.setup("--web", "--model", f"{sys.argv[1]}=pod-examples-copy.rvt")
    doc = d.document()
    d.command("pages", "node", "--import", "jiti/register", "tests/e2e/pod-examples.ts",
              d.origin, doc["key"], d.evidence, limit=1200, cwd="ts")

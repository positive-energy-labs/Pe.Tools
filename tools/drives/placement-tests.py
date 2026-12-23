"""The placement and loaded-family Revit tests, each class in its own Revit. python tools/drives/placement-tests.py [year]"""
import sys; sys.path.insert(0, "tools")
from drive import PE_REVIT, Drive

RUNS = [("2025", "PlacementDraftProofTests"), ("2025", "PlacementClearanceProofTests"),
        ("2026", "LoadedFamiliesReadTests"), ("2026", "OneEditTwoDomainsProofTests")]

with Drive("placement-tests") as d:
    runs = [(year, name) for year, name in RUNS if year in (sys.argv[1:] or [year])]
    for year in sorted({year for year, _ in runs}):
        d.command(f"startup files {year}", *PE_REVIT, "bootstrap", "verify", "--year", year)
    d.command("sessions before", *PE_REVIT, "session", "list", "--json")
    for year, name in runs:
        d.test(f"{name} {year}", f"*{name}*", year, limit=1200)
    d.command("sessions after", *PE_REVIT, "session", "list", "--json")

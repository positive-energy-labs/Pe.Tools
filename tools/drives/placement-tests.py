"""The placement and loaded-family Revit tests, each class in its own Revit. python tools/drives/placement-tests.py"""
import sys; sys.path.insert(0, "tools")
from drive import PE_REVIT, Drive

RUNS = [("2025", "PlacementDraftProofTests"), ("2025", "PlacementClearanceProofTests"),
        ("2026", "LoadedFamiliesReadTests"), ("2026", "OneEditTwoDomainsProofTests")]

with Drive("placement-tests") as d:
    for year in ("2025", "2026"):
        d.command(f"startup files {year}", *PE_REVIT, "bootstrap", "install", "--year", year)
    d.command("sessions before", *PE_REVIT, "session", "list", "--json")
    for year, name in RUNS:
        d.test(f"{name} {year}", f"*{name}*", year, limit=1200)
    d.command("sessions after", *PE_REVIT, "session", "list", "--json")

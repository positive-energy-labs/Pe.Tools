"""Revit tests by pattern, in the Revit a --session left open, each with the number that must pass.

    python tools/drives/revit-tests.py <model alias> '*Rooms_snapshot*=1' '*Placement*ProofTests*=47' [--session <name>]

A pattern that session refuses to run gets a Revit of its own. Every pattern runs, whatever the others did.
"""
import json, sys; sys.path.insert(0, "tools")

from drive import PE_REVIT, Drive

with Drive("revit-tests") as d:
    alias, *wanted = sys.argv[1:]
    d.setup("--web", "--model", f"{alias}=A.rvt")
    results = {}
    for match, count in (item.rsplit("=", 1) for item in wanted):
        for way, where in {"attached": ["--attach", "--id", f"acc-{d.run}"], "alone": ["--year", "2026"]}.items():
            said = d.command(f"{match.strip('*')} {way}", *PE_REVIT, "test", "--project", "dotnet/Pe.Revit.Tests/Pe.Revit.Tests.csproj",
                             "--match", match, "--deadline", "1200s", *where, "--json", limit=1400, codes=range(256))
            answer = json.loads(said[said.find("{"):]) if "{" in said else {}
            totals = (answer.get("result") or {}).get("summary") or {}
            ok = totals.get("passed") == int(count) and not totals.get("failed")
            results[match] = {"ok": ok, "ran": way, "expected": int(count), **totals, "failures": (answer.get("result") or {}).get("failures"),
                              "diagnostics": answer.get("diagnostics")}
            if totals.get("passed") or totals.get("failed"):
                break
        print(f"  {'PASS' if ok else 'FAIL'} {match}: {totals.get('passed')} of {count} passed, {way}", flush=True)
    d.check("every pattern passed with its full count", results and all(row["ok"] for row in results.values()), results)

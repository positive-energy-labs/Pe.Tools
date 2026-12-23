"""How many of a model's fans get a required static pressure, and what blocks the rest.

    python tools/drives/fans-ready.py <alias>
"""
import sys; sys.path.insert(0, "tools")
from collections import Counter

from drive import Drive

with Drive("fans-ready") as d:
    d.setup("--model", f"{sys.argv[1]}=A.rvt")
    target = d.document()["key"]

    def value(name, read, **args):
        return d.http(name, "POST", "/pe/reads/value", {"read": read, "args": {"target": target, **args}}, limit=600)["value"]

    roster = value("fan roster", "fans.roster")
    ports = roster.get("fans") or roster.get("ports") or roster.get("rows")
    d.check("the model has fans", ports, roster if not ports else len(ports))
    ready, blocked = [], Counter()
    for port in ports:
        calc = value(f"fan {len(ready) + sum(blocked.values()) + 1}", "fans.calc-detail", mode="fan",
                     unitId=port["unitId"], portIndex=port["portIndex"])
        reasons = {b["kind"] for b in calc.get("blockers") or []}
        blocked.update(reasons)
        if not reasons:
            ready.append(port.get("mark"))
    d.keep("summary", {"fans": len(ports), "ready": ready, "blocked": blocked})
    print(f"  {len(ready)} of {len(ports)} fans have no blocker: {ready}; blockers: {dict(blocked)}")
    d.check("a fan is ready to write", ready, blocked)

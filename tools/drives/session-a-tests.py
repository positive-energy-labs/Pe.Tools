"""Run Revit tests in one kept Revit, and check that Revit finds its Host again after a Host-only restart.

    python tools/drives/session-a-tests.py --session a [--passes 2] <test glob> [<test glob>...]

Every glob runs, even after one fails. A second pass shows what an earlier run leaves behind in the same Revit.
"""
import argparse, json, re, sys; sys.path.insert(0, "tools")

from drive import Drive, Failed

with Drive("tests") as d:
    asked = argparse.ArgumentParser()
    asked.add_argument("--passes", type=int, default=1)
    asked.add_argument("globs", nargs="+")
    asked = asked.parse_args()
    d.setup("--year", "2026", "--model", "snowdon-26=A.rvt")
    before = d.document()
    d.command("restart the Host alone", "python", "tools/acceptance.py", "host", d.run, limit=600)
    after = d.document(limit=180)
    d.check("Revit came back with the same opening", after["openId"] == before["openId"], {"before": before, "after": after})
    ready = d.script("a script runs through the new Host", "Result(new { title = doc.Title, revit = Environment.ProcessId });", after)
    d.check("it ran on that model", ready["title"], ready)
    failed = []
    for number in range(1, asked.passes + 1):
        for glob in asked.globs:
            name = f"pass {number} {glob.strip('*')}"
            try:
                summary = d.test(name, glob, 2026, "--attach", "--id", f"acc-{d.run}").get("summary")
            except Failed as failure:
                failed.append(name)
                summary = str(failure)[:300]
            print(f"ANSWER {name}: {summary}", flush=True)
    answer = d.sdk("operations this Revit binds", "op", "run", "host.ops.catalog", "--id", f"acc-{d.run}", "--body", d.keep("no-request", {}))
    keys = re.findall(r'"([a-z][\w-]*(?:\.[\w-]+)+)"', json.dumps(answer))
    d.check("no test operation is among them", len(keys) > 20 and not [k for k in keys if k.startswith("test.")], keys)
    ended = d.script("the same Revit ran it all", "Result(new { revit = Environment.ProcessId });", d.document())
    d.check("Revit never restarted", ended["revit"] == ready["revit"], [ready, ended])
    d.check("every glob passed", not failed, failed)

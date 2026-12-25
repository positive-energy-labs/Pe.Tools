"""The document-profiler, snowdon-ducts, and snowdon-circuits Pages on a real model.

    python tools/drives/pod-examples.py <alias or path of a model> [--circuits-model <alias or path>] [--foreground]

Two buttons show elements in Revit's window: "show" of snowdon-ducts and the row of snowdon-circuits. Without `--foreground` the model has
no window, so the Page must say that Revit refused; with it Revit takes the screen, and they must work. Each Pod runs as its own part so one failure never stops the other two. Look at the pictures in ev/:
document-profiler and snowdon-ducts run their reads, keep a typed value over a reload, and undo it;
snowdon-circuits types an override quickly on a real circuit, checks it is saved whole, and undoes it once.
"""
import argparse, sys; sys.path.insert(0, "tools")

from drive import Drive, Failed, short

PANELS_SCRIPT = """using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Electrical;
Result(new FilteredElementCollector(doc).OfClass(typeof(ElectricalSystem)).Cast<ElectricalSystem>()
    .Where(c => c.BaseEquipment is not null && !string.IsNullOrWhiteSpace(c.PanelName))
    .GroupBy(c => c.PanelName)
    .OrderByDescending(g => !g.Key.Contains(",") && g.Key == g.Key.Trim())
    .ThenByDescending(g => g.Count())
    .Select(g => new { name = g.Key, circuits = g.Count() })
    .Take(3)
    .ToList());"""


def echo(output: str) -> None:
    for line in output.splitlines():
        if line.strip():
            print(f"  {line}", flush=True)


class Parts:
    def __init__(self, d: Drive):
        self.d, self.results = d, {}

    def run(self, name: str, fn, *needs: str):
        if missing := [need for need in needs if self.results.get(need)]:
            self.results[name] = f"not run, because it needs {', '.join(missing)}"
            return print(f"NOT RUN {name}: it needs {', '.join(missing)}", flush=True)
        self.results[name] = "it did not end"
        try:
            value = fn()
        except Exception as error:
            if self.d.watch["back"] or self.d.watch["late"]:
                raise
            self.results[name] = short(str(error)) if isinstance(error, Failed) else self.d.between_steps(error, error.__traceback__)
            return print(f"PART FAILED {name}, going on with what does not need it", flush=True)
        self.results[name] = None
        print(f"PART PASSED {name}", flush=True)
        return value

    def finish(self) -> None:
        if failed := {name: why for name, why in self.results.items() if why}:
            raise Failed("\n  ".join(f"part {name}: {why}" for name, why in failed.items()))


parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
parser.add_argument("model", help="Revit 2026 model alias or path")
parser.add_argument("--circuits-model", help="Separate model with electrical circuits, when the first has none")
parser.add_argument("--foreground", action="store_true")
parser.add_argument("--keep", action="store_true", help="Leave Revit open after a pass")
parser.add_argument("--session", help="Share an open Revit session by name")
parser.add_argument("--when-idle", type=float, help="Wait for this many idle minutes before starting")
options = parser.parse_args()
window = {} if options.foreground else {"E2E_WINDOWLESS": "1"}

with Drive("pod-examples") as d:
    models = ["--model", f"{options.model}=A.rvt"]
    if options.circuits_model:
        models.extend(["--model", f"{options.circuits_model}=circuits-copy.rvt"])
    d.setup("--year", "2026", *(["--foreground"] if options.foreground else []), *models)
    for pod in ("document-profiler", "snowdon-ducts", "snowdon-circuits"):
        d.install_example_pod(pod)
    d.serve_pages()
    doc = d.document()

    def run_pod_page(pod: str) -> None:
        out = d.command(
            f"page {pod}",
            "node",
            "--import",
            "jiti/register",
            "tests/e2e/pod-examples.ts",
            d.origin,
            doc["key"],
            str(d.evidence),
            pod,
            env=window,
            limit=1200,
            cwd="ts",
        )
        echo(out)

    def run_circuits() -> None:
        circuits = d.document("circuits-copy.rvt") if options.circuits_model else doc
        panels = d.script("panels with circuits", PANELS_SCRIPT, circuits)
        print(f"ANSWER circuits {panels}", flush=True)
        valid = [
            row
            for row in (panels if isinstance(panels, list) else [])
            if isinstance(row, dict) and isinstance(row.get("name"), str) and row["name"].strip()
        ]
        d.check(
            "the model has a circuit to override",
            valid,
            "no named panel with circuits: run this with an electrical model",
        )
        out = d.command(
            "circuit override",
            "node",
            "--import",
            "jiti/register",
            "tests/e2e/circuit-override.ts",
            d.origin,
            circuits["key"],
            valid[0]["name"],
            str(d.evidence),
            env=window,
            limit=600,
            cwd="ts",
        )
        echo(out)

    parts = Parts(d)
    parts.run("document-profiler", lambda: run_pod_page("document-profiler"))
    parts.run("snowdon-ducts", lambda: run_pod_page("snowdon-ducts"))
    parts.run("snowdon-circuits", run_circuits)
    parts.finish()

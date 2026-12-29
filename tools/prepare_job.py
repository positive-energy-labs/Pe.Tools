"""Build what a desk job needs before it holds a Revit seat.

    python tools/prepare_job.py <the job's command...>

The desk queue runs this in the job's checkout, without a seat, when the commit has this file. The queue then keeps that
checkout for the job until a seat is free, and `acceptance.py setup` finds the builds done. A failure here ends the job:
a drive that does not parse or an add-in that does not build never takes a seat.
What it builds is a guess from the drive's text. A wrong guess costs time and nothing else, because setup builds what is missing.
"""
import sys
from pathlib import Path

import acceptance


def needs(command: list[str]) -> dict | None:
    script = next((word for word in command if word.endswith(".py")), None)
    if not script:
        return None
    file = acceptance.CHECKOUT / script
    if not file.is_file():
        sys.exit(f"{script} is not in this commit. Commit it, then queue the job again.")
    text = file.read_text(encoding="utf-8")
    try:
        compile(text, script, "exec")
    except SyntaxError as error:
        sys.exit(f"{script}:{error.lineno}: {error.msg}")
    if ".setup(" not in text:
        return None
    words = [*command, text]
    return {"web": any("--web" in word for word in words),
            "year": "2025" if any('"2025"' in word or word == "2025" for word in words) else acceptance.DEV_REVIT_YEAR}


if __name__ == "__main__":
    if wanted := needs(sys.argv[1:]):
        acceptance.build_host(wanted["web"], None, reuse=True, addin=acceptance.addin_build(wanted["year"]))
        acceptance.build_addin(wanted["year"], None)
        print(f"Prepared: Host{' and web' if wanted['web'] else ''}, add-in for Revit {wanted['year']}", flush=True)
    else:
        print("Nothing to prepare: this command does not set up a drive", flush=True)

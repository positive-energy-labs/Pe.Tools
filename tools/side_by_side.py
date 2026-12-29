"""Run a test file's tests in processes of their own, several at once: `side_by_side.main(__file__)`.

For a file whose tests mostly wait on real processes. Name tests on the command line to run only those, in one process.
"""
from concurrent.futures import ThreadPoolExecutor
import os
from pathlib import Path
import subprocess
import sys
import time
import unittest

AT_ONCE = 8


def main(file: str) -> None:
    if len(sys.argv) > 1:
        unittest.main()
    module = sys.modules["__main__"]
    names = [test.id().removeprefix("__main__.") for suite in unittest.defaultTestLoader.loadTestsFromModule(module)
             for test in suite]

    def one(name: str):
        began = time.monotonic()
        done = subprocess.run([sys.executable, Path(file).name, name], cwd=Path(file).parent, env=os.environ,
                              stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding="utf-8", errors="replace")
        # A name that finds no test passes in some Python versions, so each process must say it ran its one.
        ok = done.returncode == 0 and "Ran 1 test in" in done.stdout
        print(f"{'ok  ' if ok else 'FAIL'} {name} {time.monotonic() - began:.1f} s", flush=True)
        return ok, "skipped=1" in done.stdout, done.stdout

    with ThreadPoolExecutor(AT_ONCE) as pool:
        results = list(pool.map(one, names))
    failed = [output for ok, _, output in results if not ok]
    print(*failed, sep="\n", end="")
    print(f"Ran {len(names)} tests, {len(failed)} failed, {sum(skipped for _, skipped, _ in results)} skipped")
    sys.exit(bool(failed) or not names)

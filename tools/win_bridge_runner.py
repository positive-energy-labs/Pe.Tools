"""Commands executed on the Windows verification machine."""
import json
import os
from pathlib import Path, PureWindowsPath
import re
import subprocess
import sys

SDK = ["dotnet", "tool", "run", "pe-revit", "--"]
LOG_LIMIT = 8 * 1024 * 1024


def command_for(mode, args):
    if mode == "build":
        if not args or args[0].startswith("-"):
            args = ["dotnet/Pe.App/Pe.App.csproj", *args]
        if not any(arg in ("-c", "--configuration") or arg.startswith("--configuration=") for arg in args):
            args = [*args, "-c", "Debug.R25"]
        return ["dotnet", "build", *args, "-p:PeIsolatedBuild=true"]
    if mode == "exec":
        executable = Path(args[0]).stem.lower()
        if executable in {"revit", "pe-revit"} or executable == "dotnet" and any(
            token in ("pe-revit", "test") for token in args[1:]
        ):
            raise ValueError("Use win test or win revit for SDK-owned verification.")
        return args
    if mode == "test":
        if not args[0].startswith("-"):
            args = ["--project", *args]
        args = ["test", *args]
    if args and args[0] == "test" and not any(
        arg == "--attach" or arg.startswith("--attach=") for arg in args
    ):
        return SDK + args
    if args[:2] in (["session", "list"], ["seat", "status"]) or (
        args[:2] == ["session", "start"] and "--plan" in args
    ):
        return SDK + args
    raise ValueError("Use a fresh SDK test, session list, seat status, or session start --plan. "
                     "Durable session changes belong to the desktop acceptance driver.")


def tracked_target(value, suffixes, root):
    path = PureWindowsPath(value)
    if path.anchor or ".." in path.parts or path.suffix.lower() not in suffixes:
        raise ValueError("Use a checkout-relative, tracked project or solution.")
    file = (root / Path(*path.parts)).resolve()
    if not file.is_relative_to(root) or not file.is_file():
        raise ValueError("The project or solution must be a file within the verification checkout.")
    subprocess.run(["git", "--literal-pathspecs", "ls-files", "--error-unmatch", "--",
                    file.relative_to(root).as_posix()], cwd=root, stdout=subprocess.DEVNULL, check=True)


class Runner:
    def __init__(self, run, request, interactive):
        self.run = run
        self.request = request
        self.interactive = interactive
        self.log = run / "output.log"
        self.env = {**os.environ, "MSBUILDDISABLENODEREUSE": "1", "PE_OFFLOAD_DIR": str(run),
                    "PE_TOOLS_PRODUCT_HOME": str(run / "product-home")}

    def write(self, text):
        if not self.interactive:
            print(text, end="", flush=True)
        with self.log.open("a", encoding="utf-8") as stream:
            stream.write(text)

    def invoke(self, command):
        with subprocess.Popen(command, env=self.env, text=True, encoding="utf-8", errors="replace",
                              stdout=subprocess.PIPE, stderr=subprocess.STDOUT) as child:
            for line in child.stdout:
                self.write(line)
            return child.wait()

    def capture(self, command):
        result = subprocess.run(command, env=self.env, capture_output=True,
                                encoding="utf-8", errors="replace", timeout=60)
        self.write(result.stdout + result.stderr)
        if result.returncode:
            raise ValueError(f"The SDK probe failed with exit {result.returncode}.")
        return json.loads(result.stdout)

    def desk_ready(self):
        # The documented SDK status supplies the three desktop readings from
        # the interactive seat worker. Refuse if any sensor is inconclusive.
        try:
            status = self.capture(SDK + ["seat", "status", "--json"]).get("result") or {}
        except (ValueError, subprocess.SubprocessError) as error:
            raise ValueError(f"Display blocked or unavailable: SDK seat status failed ({error}).") from error
        problems = [f"{label}: {(status.get(key) or {}).get('state', 'unavailable')}"
                    for label, key in (("lock screen", "locked"), ("screensaver", "saverRunning"),
                                       ("display off", "displayOff"))
                    if (status.get(key) or {}).get("state") != "clear"]
        if problems:
            raise ValueError("Display blocked or unavailable (" + ", ".join(problems) + ").")

    def execute(self):
        mode = self.request["mode"]
        args = self.request["args"]
        command = command_for(mode, args)
        if mode == "build":
            tracked_target(command[2], {".csproj", ".sln", ".slnx"}, Path.cwd())
        if mode in ("build", "exec"):
            return self.invoke(command)

        if command[len(SDK)] == "test":
            values = [value for flag, value in zip(command, command[1:]) if flag == "--project"]
            if len(values) != 1:
                raise ValueError("Specify one SDK test project with --project.")
            tracked_target(values[0], {".csproj"}, Path.cwd())
        if not self.interactive:
            code = self.invoke(["dotnet", "tool", "restore"])
            if code:
                return code
        if command[len(SDK)] != "test":
            if command[len(SDK):len(SDK) + 2] == ["seat", "status"] and not self.interactive:
                return self.interactive_required()
            return self.invoke(command)
        if not self.interactive:
            test = [arg for arg in command if arg not in ("--plan", "--json")]
            plan = self.capture(test + ["--plan", "--json"]).get("result") or {}
            if plan.get("outcome") != "planned":
                raise ValueError("The SDK did not produce a runnable test plan.")
            if "--plan" in command:
                return 0
            if plan.get("mode") == "deterministic":
                return self.invoke(command)
            if plan.get("mode") != "fresh":
                raise ValueError("The SDK test plan did not identify a deterministic or fresh test.")
            return self.interactive_required()

        sys.path.insert(0, str(Path.cwd() / "tools"))
        import acceptance_seat as seat

        if not re.fullmatch(r"[0-9a-f]{32}", self.request["id"]):
            raise ValueError("Invalid seat run ID.")
        self.desk_ready()
        seat.reserve(self.run, f"win-{self.request['id']}")
        try:
            self.desk_ready()
            return self.invoke(command)
        finally:
            seat.release(self.run)

    def interactive_required(self):
        (self.run / "interactive.required").touch()
        return 42

    def finish(self, code):
        size = self.log.stat().st_size if self.log.exists() else 0
        receipt = dict(sha=self.request["sha"], mode=self.request["mode"],
                       exitCode=code, logAvailable=0 < size <= LOG_LIMIT, logBytes=size)
        pending = self.run / "result.tmp"
        pending.write_text(json.dumps(receipt) + "\n", encoding="utf-8")
        pending.replace(self.run / "result.json")


def main():
    run = Path(sys.argv[1])
    interactive = "--interactive" in sys.argv[2:]
    request = json.loads((run / "request.json").read_text(encoding="utf-8-sig"))
    os.chdir(run / "checkout")
    runner = Runner(run, request, interactive)
    if interactive:
        runner.log.touch()
        (run / "interactive.started").touch()
    try:
        code = runner.execute()
    except (OSError, ValueError, SystemExit, subprocess.SubprocessError) as error:
        runner.write(f"Windows verification refused: {error}\n")
        code = 1
    if interactive or not (run / "interactive.required").exists():
        runner.finish(code)
    return code


if __name__ == "__main__":
    sys.exit(main())

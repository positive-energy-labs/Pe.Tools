"""Native acceptance harness: dev or installed runtime, one controlled Revit on model copies.

    python tools/acceptance.py setup <run> [--installed] [--web] [--t3-dir PATH] [--host-only] [--foreground] [--year 2025|2026] [--all-addins] [--configuration CONFIG] [--snapshot | --hot-reload] [--model ALIAS|PATH[=NAME]]... [--wait-admission MINUTES]
    python tools/acceptance.py models                                   the models this machine has, by alias
    python tools/acceptance.py sdk <run> <name> <pe-revit args...>      JSON receipt -> ev/<name>.json
    python tools/acceptance.py call <run> <who> <METHOD> <path> [body.json] [--out NAME]
    python tools/acceptance.py host <run> [--web] [--reuse-build]        replace the Host while Revit stays open. --reuse-build keeps matching checkout assets
    python tools/acceptance.py census <run> [label]
    python tools/acceptance.py teardown <run>
    python tools/acceptance.py run <run> -- <command...>

Evidence lives under <checkout>/.artifacts/accept/<run>/ (run.json is the custody record).
The isolated dev product home lives under the system temp directory, outside the checkout.
Without --model, setup copies the catalog's default for the chosen Revit year, or refuses. It never upgrades a model,
and opens a copy of a shared model detached so that it cannot reach the real project.
The catalog is .private/fixtures/models/catalog.json (or under PE_PRIVATE_FIXTURES); it says what each model is good for.
Dev copies the product home. Installed uses the actual MSI and product home; its writes are censused.
Dev defaults to 2026. For native 2025 fixtures pass --year 2025 --all-addins since private startup is unproven there.
--configuration selects a checkout build configuration (e.g. Release.R25); non-Debug implies snapshot.
Dev sessions start with --snapshot (no hot-reload emitter) by default; pass --hot-reload to keep the emitter.
--host-only starts a dev host with an empty isolated home and no pre-launched Revit or models.
--web uses the pinned T3 runtime and Pe plugin on one listener, with private T3 state.
--t3-dir overrides the pin with a built p3 checkout for co-development.
`who` is cli (this host's human/cli context), anon, or ctx:<token>.
SDK custody and process identity are owned by cleanroom `pe-revit` (`session list --json`, `claims list --json`).
Commands append to ev/commands.jsonl with argv, cwd, local start/end, exitCode and output.
Run streams a trusted driver command in the caller's cwd with the run environment
and returns its exit code.
"""

import ctypes
import hashlib
import json
import mmap
import os
import re
import shutil
import socket
import stat
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from clean import writable
from workstation import WORKSPACE_INSTALL, run_command

CHECKOUT = Path(__file__).resolve().parents[1]
QUIET = getattr(subprocess, "CREATE_NO_WINDOW", 0)
MODEL_CATALOG = Path("models/catalog.json")
ADDIN = "dotnet/Pe.App/Pe.App.csproj"
ADDIN_GENERATION = "dotnet/Pe.App.Generation/Pe.App.Generation.csproj"
DEV_REVIT_YEAR = "2026"
PRODUCT_ID = "Pe.Tools"
PRODUCT_SLUG = "PeTools"
COPIED = ["Pods", "Pages", ".agents", ".claude", ".codex", ".pea", "settings", "preferences.json", "AGENTS.md"]
LOCAL = Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData" / "Local") / "Positive Energy" / "Pe.Tools"


def run_dir(run: str) -> Path:
    return CHECKOUT / ".artifacts" / "accept" / run


def load(run: str) -> dict:
    return json.loads((run_dir(run) / "run.json").read_text(encoding="utf8"))


def save(run: str, state: dict) -> None:
    target = run_dir(run) / "run.json"
    target.parent.mkdir(parents=True, exist_ok=True)
    pending = target.with_suffix(".tmp")
    pending.write_text(json.dumps(state, indent=2), encoding="utf8")
    pending.replace(target)


def log(run: str, text: str) -> None:
    line = f"- {time.strftime('%Y-%m-%dT%H:%M:%S')} {text}"
    print(line, flush=True)
    with (run_dir(run) / "LOG.md").open("a", encoding="utf8") as f:
        f.write(line + "\n")


@contextmanager
def command_record(run: str, argv: list[str], cwd: Path, output: Path | None = None):
    start = datetime.now().astimezone().isoformat()
    record = {"argv": argv, "cwd": str(cwd), "start": start, "exitCode": 0}
    try:
        yield record
    except SystemExit as error:
        record["exitCode"] = error.code if isinstance(error.code, int) else int(error.code is not None)
        raise
    except KeyboardInterrupt:
        record["exitCode"] = 130
        raise
    except Exception:
        record["exitCode"] = 1
        raise
    finally:
        record["end"] = datetime.now().astimezone().isoformat()
        record.setdefault("output", str(output) if output is not None and output.is_file() else None)
        path = run_dir(run) / "ev" / "commands.jsonl"
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("ab", buffering=0) as file:
            if os.name == "nt":
                import msvcrt
                file.seek(0)
                msvcrt.locking(file.fileno(), msvcrt.LK_LOCK, 1)
            file.write((json.dumps(record) + "\n").encode("utf8"))


def owner_home() -> Path:
    if os.name == "nt":
        buf = ctypes.create_unicode_buffer(260)
        if ctypes.windll.shell32.SHGetFolderPathW(None, 5, None, 0, buf) == 0 and buf.value:
            return Path(buf.value) / "Pe.Tools"
    return Path.home() / "Documents" / "Pe.Tools"


def pod_build_skip(pods: Path):
    def skip(directory: str, names: list[str]) -> set[str]:
        pod_dir = Path(directory).parent == pods
        return {n for n in names if n in ("obj", "bin") or (pod_dir and n == "output")}
    return skip


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as f:
        while chunk := f.read(1 << 20):
            digest.update(chunk)
    return digest.hexdigest()


def copy_hashed(source: Path, target: Path) -> str:
    """Copy source to target, writable, and return the source's sha256, from one read of the source."""
    digest = hashlib.sha256()
    with source.open("rb") as r, target.open("wb") as w:
        while chunk := r.read(1 << 20):
            digest.update(chunk)
            w.write(chunk)
    shutil.copystat(source, target)
    target.chmod(target.stat().st_mode | stat.S_IWRITE)
    return digest.hexdigest()


def main_checkout() -> Path:
    return Path(git("rev-parse", "--path-format=absolute", "--git-common-dir")).parent


def catalog_file() -> Path:
    return Path(os.environ.get("PE_PRIVATE_FIXTURES") or main_checkout() / ".private" / "fixtures") / MODEL_CATALOG


def model_catalog() -> dict:
    file = catalog_file()
    return json.loads(file.read_text(encoding="utf8")) if file.is_file() else {"defaults": {}, "models": [], "missing": str(file)}


def local_models(catalog: dict) -> dict[str, dict]:
    return {m["key"]: m for m in catalog["models"] if (m["path"]["value"] or "") and Path(m["path"]["value"]).is_file()}


def pick_models(args: list[str], year: str) -> list[list[str]]:
    given = [m.split("=", 1) for m in value_list(args, "--model")]
    if given and all(m[0].lower().endswith(".rvt") for m in given):
        return given
    catalog = model_catalog()
    if not given:
        default = catalog["defaults"].get(year)
        if not default:
            sys.exit(f"No --model given and no default Revit {year} model in {catalog.get('missing') or 'the model catalog'}; "
                     "pass --model ALIAS or --model PATH")
        given = [[default, "A.rvt"]]
    local = local_models(catalog)
    for model in given:
        if model[0].lower().endswith(".rvt"):
            continue
        if model[0] not in local:
            sys.exit(f"No model {model[0]} on this machine. It has: {', '.join(sorted(local)) or 'none'}")
        model[:] = [local[model[0]]["path"]["value"], model[1] if len(model) > 1 else f"{model[0]}.rvt"]
    return given


def list_models() -> None:
    catalog = model_catalog()
    for key, m in sorted(local_models(catalog).items()):
        opened = m["openSeconds"]["value"]
        default = "  default" if key in catalog["defaults"].values() else ""
        print(f"{key}  Revit {m['revitYear']['value']}  opens in {opened['median'] if opened else '?'} s{default}")
    print(catalog.get("missing") and f"No catalog at {catalog['missing']}" or "Contents, links and traps: catalog.md beside the catalog.")


def model_header(path: Path, field: str) -> str:
    """One line of the facts Revit writes into every model file, or "" when the file has none."""
    if not path.is_file():
        return ""
    with path.open("rb") as file, mmap.mmap(file.fileno(), 0, access=mmap.ACCESS_READ) as data:
        at = data.find(f"{field}: ".encode("utf-16-le"))
        return data[at:at + 200].decode("utf-16-le", "ignore").removeprefix(f"{field}: ") if at >= 0 else ""


def model_year(path: Path) -> str | None:
    found = re.match(r"20\d\d", model_header(path, "Format"))
    return found[0] if found else None


def detach(path: str) -> list[str]:
    """Open a shared model apart from its central: a copy still knows the real project, and Revit signs in to reach it."""
    shared = model_header(Path(path), "Worksharing")
    return ["--detach"] if shared and not shared.startswith("Not enabled") else []


def refuse_model_year(models: list[list[str]], year: str) -> None:
    for path in (Path(model[0]) for model in models):
        saved = model_year(path)
        if saved and saved != year:
            sys.exit(f"{path} was saved in Revit {saved}, and this setup starts Revit {year}. "
                     f"Pass a {year} model, or the year it was saved in.")


def owner_files(roots: list[str]) -> dict:
    def scan(directory: str) -> tuple[list, list]:
        found, below = [], []
        try:
            with os.scandir(directory) as entries:
                for entry in entries:
                    try:
                        if entry.is_dir():
                            if not entry.is_symlink() and not entry.is_junction():
                                below.append(entry.path)
                            continue
                        st = os.stat(entry.path)
                        found.append((entry.path, [st.st_size, st.st_mtime_ns]))
                    except OSError:
                        continue
        except OSError:
            pass
        return found, below

    files, level = {}, list(roots)
    with ThreadPoolExecutor(max_workers=16) as pool:
        while level:
            following = []
            for found, below in pool.map(scan, level):
                files.update(found)
                following.extend(below)
            level = following
    return files


def owner_diff(state: dict) -> dict:
    before = json.loads(Path(state["ownerBefore"]).read_text(encoding="utf8"))
    after = owner_files(state["ownerRoots"])
    return {
        "added": sorted(set(after) - set(before)),
        "removed": sorted(set(before) - set(after)),
        "changed": sorted(p for p in set(before) & set(after) if before[p] != after[p]),
    }


def sdk_state_root(state: dict) -> Path | None:
    if state.get("lane") == "installed" or not state.get("home"):
        return None
    return Path(state["home"]) / ".local-state" / "sdk" / "state"


def env(state: dict) -> dict:
    result = dict(os.environ)
    if state.get("lane") == "installed":
        for key in ("PE_TOOLS_PRODUCT_HOME", "PE_TOOLS_SOURCE_ROOT", "PE_TOOLS_HOST_SERVICE_NAME",
                    "PE_TOOLS_FRONTEND_BASE_URL", "PE_TOOLS_HOST_BASE_URL", "PE_TOOLS_HOST_EXECUTABLE_PATH",
                    "PE_REVIT_STATE_ROOT"):
            result.pop(key, None)
        result["PE_LANE"] = "installed"
    else:
        result["PE_TOOLS_PRODUCT_HOME"] = state["home"]
        sdk_root = sdk_state_root(state)
        if sdk_root is not None:
            result["PE_REVIT_STATE_ROOT"] = str(sdk_root)
    return result


def home_sdk_request(home: str, args: list[str]) -> dict:
    if not any(arg == "--recent" or arg.lower().startswith("recent:") for arg in args):
        return {"kind": "sdk", "args": args}
    recents_path = Path(home) / "Revit" / "recents.json"
    recents = json.loads(recents_path.read_text(encoding="utf-8-sig")) if recents_path.is_file() else []
    words = [arg for arg in args if arg not in ("--json", "--plan", "--installed")]
    command, verb = (words + ["", ""])[:2]
    year_vals = value_list(args, "--year") or value_list(args, "-y")
    if year_vals:
        num = int(year_vals[0])
        full_year = 2000 + num if num < 100 else num
        recents = [row for row in recents if row.get("year") == full_year]
    listing = "--recent" in args
    selectors = [i for i, arg in enumerate(args) if arg.lower().startswith("recent:")]
    if command in ("doc", "docs") and verb == "list" and listing:
        return {"kind": "local", "value": {"source": "isolated-home", "result": {"state": "ok", "recents": recents}}}
    if not listing and selectors and (command == "open" or (command in ("doc", "docs") and verb == "open")):
        if "--reload" in args:
            return {"kind": "sdk", "args": args}
        if len(selectors) > 1:
            raise ValueError("Expected one recent selector.")
        idx = selectors[0]
        title = args[idx][len("recent:"):].lower()
        matches = [row for row in recents if title and title in str(row.get("title") or "").lower()]
        exact = [row for row in matches if str(row.get("title") or "").lower() == title]
        chosen = exact[0] if len(exact) == 1 else (matches[0] if len(matches) == 1 else None)
        if not chosen:
            raise ValueError("Recent title is ambiguous. Use an exact path." if matches
                             else "No recent document matches that title.")
        path = str(chosen.get("path") or "")
        if not ((chosen.get("isCloud") and path.lower().startswith("cld://"))
                or (not chosen.get("isCloud") and Path(path).is_absolute())):
            raise ValueError("The recent document has no usable path or cloud identity.")
        return {"kind": "sdk", "args": [path if i == idx else arg for i, arg in enumerate(args)]}
    raise ValueError("Use docs list --recent or docs open recent:<title> in an isolated home.")


def sdk_verb(args: list[str]) -> tuple[str, str]:
    words = [arg for arg in args if arg not in ("--json", "--plan", "--help", "-h")]
    family, action = (words + ["", ""])[:2]
    if family.startswith("-") or family in ("session", "docs", "doc", "ops", "claims", "rehearse", "update", "seat") and action.startswith("-"):
        sys.exit("Put the SDK verb and subcommand before their options so acceptance can classify custody.")
    return family, action


PRODUCT_ID_FAMILIES = frozenset({"docs", "doc", "agent", "ops", "claims", "rehearse", "generation"})


def sdk_argv(command: list[str], args: list[str], state_root: Path | None = None) -> list[str]:
    extra: list[str] = []
    if "-h" not in args and "--help" not in args:
        family = next((arg for arg in args if not arg.startswith("-")), "")
        if family in PRODUCT_ID_FAMILIES and "--product-id" not in args:
            extra.extend(["--product-id", PRODUCT_ID])
        if state_root is not None and "--state-root" not in args:
            extra.extend(["--state-root", str(state_root)])
        if "--json" not in args:
            extra.append("--json")
    return [*command, *args, *extra]


def session_launch_id(row: dict) -> str:
    return str(row.get("launchId") or row.get("id") or "")


def session_pid(row: dict) -> int | None:
    proc = row.get("process") or {}
    pid = proc.get("pid")
    return pid if isinstance(pid, int) and pid > 0 else None


def session_active(row: dict) -> bool:
    state = str(row.get("state") or "").lower()
    return state not in ("stopped", "failed") and session_pid(row) is not None


def refuse_owner(state: dict, pid: int | None = None, port: int | None = None) -> None:
    if pid is not None and pid in state.get("revitBefore", []):
        sys.exit(f"Refusing to target owner process {pid} present before setup")
    prior_host = state.get("serviceBefore") or {}
    if pid is not None and pid == prior_host.get("pid"):
        sys.exit(f"Refusing to target owner process {pid} present before setup")
    if port is not None and port == prior_host.get("port"):
        sys.exit(f"Refusing to target owner port {port} listening before setup")


def guard_sdk(run: str, name: str, state: dict, args: list[str]) -> None:
    family, action = sdk_verb(args)
    if (family, action) == ("update", "apply") and "--plan" not in args:
        if state.get("revitBefore"):
            sys.exit("Refusing SDK update apply while this run protects pre-existing owner processes")
    if "-h" in args or "--help" in args:
        return
    if ((family, action) in (("session", "list"), ("session", "logs"), ("ops", "list"), ("claims", "list"))
            or family == "test" and "--attach" not in args
            or "--plan" in args and (family, action) == ("session", "start")):
        return
    if family not in ("session", "docs", "doc", "ops", "claims", "rehearse", "test", "seat"):
        return
    pids = value_list(args, "--pid")
    for pid in pids:
        if pid.isdecimal():
            refuse_owner(state, pid=int(pid))
    if not state.get("revitBefore"):
        return
    if (family, action) in (("ops", "cancel"), ("ops", "wait")):
        sys.exit(f"Refusing SDK ops {action}: its request ID may target the owner's Revit")
    if pids and pids[-1].isdecimal():
        return
    launches = value_list(args, "--launch") or value_list(args, "--session") or value_list(args, "--launch-id")
    if not launches or (family, action) == ("ops", "get"):
        sys.exit(f"Refusing SDK {family} {action}: select a target away from the owner's Revit")
    target_launch = launches[-1]
    exit_code, observed = sdk_call(run, f"{name}-guard", ["session", "list"])
    if exit_code != 0 or not isinstance(observed, list):
        sys.exit(f"Refusing SDK {family} {action}: cannot verify session {target_launch} against the owner snapshot")
    for row in observed:
        if session_launch_id(row).lower() == target_launch.lower():
            refuse_owner(state, pid=session_pid(row))


def record_revit(run: str, state: dict, payload: Any) -> None:
    rows: list[dict] = []
    restarted_launch: str | None = None
    if isinstance(payload, list):
        rows = [row for row in payload if isinstance(row, dict)]
    elif isinstance(payload, dict):
        if isinstance(payload.get("session"), dict):
            rows.append(payload["session"])
        if isinstance(payload.get("restartedSession"), dict) and isinstance(payload["restartedSession"].get("session"), dict):
            restarted_row = payload["restartedSession"]["session"]
            rows.append(restarted_row)
            restarted_launch = session_launch_id(restarted_row) or None
        if "launchId" in payload and "process" in payload:
            rows.append(payload)
    if restarted_launch:
        sessions = list(state.get("sessions") or [])
        if not any(existing.lower() == restarted_launch.lower() for existing in sessions):
            sessions.append(restarted_launch)
            state["sessions"] = sessions
        state["activeSession"] = restarted_launch
        save(run, state)
    owned = {name.lower() for name in state.get("sessions", [])}
    found = {
        pid
        for row in rows
        if (pid := session_pid(row)) and session_launch_id(row).lower() in owned
    } - set(state.get("revitBefore", []))
    if found - set(state.get("revitPids", [])):
        current = load(run)
        current["revitPids"] = sorted(found | set(current.get("revitPids", [])))
        save(run, current)


def sdk_call(run: str, name: str, args: list[str]) -> tuple[int, Any]:
    state = load(run)
    out = run_dir(run) / "ev"
    out.mkdir(parents=True, exist_ok=True)
    installed = state.get("lane") == "installed"
    command = ([state["installation"]["sdk"]] if installed
               else ["dotnet", "tool", "run", "pe-revit", "--"])
    state_root = sdk_state_root(state)
    argv = sdk_argv(command, args, state_root)
    cwd = Path(state["installation"]["root"] if installed else state.get("checkout", CHECKOUT))
    with command_record(run, argv, cwd) as record:
        if not installed:
            request = home_sdk_request(state["home"], args)
            if request["kind"] == "local":
                output = out / f"{name}.json"
                output.write_text(json.dumps(request["value"]), encoding="utf-8")
                record.update(output=str(output), source="isolated-home")
                return 0, request["value"]
            args = request["args"]
            argv = sdk_argv(command, args, state_root)
            record["argv"] = argv
        guard_sdk(run, name, state, args)
        result = subprocess.run(argv, cwd=cwd, env=env(state), capture_output=True)
        record["exitCode"] = result.returncode
        stdout = out / f"{name}.json"
        stdout.write_bytes(result.stdout)
        record["output"] = str(stdout)
        (out / f"{name}.stderr").write_bytes(result.stderr)
        try:
            payload = json.loads(result.stdout)
        except json.JSONDecodeError:
            log(run, f"sdk {name}: exit {result.returncode}, non-JSON output (see ev/{name}.stderr)")
            return result.returncode, {}
        log(run, f"sdk {name}: exit {result.returncode}")
        record_revit(run, state, payload)
        return result.returncode, payload


def sdk(run: str, name: str, args: list[str]) -> Any:
    _, payload = sdk_call(run, name, args)
    return payload


def service(state: dict) -> dict | None:
    installed = state.get("lane") == "installed"
    folder = (Path(state["installation"]["root"]) if installed
              else Path(state["home"]) / ".local-state") / "services"
    if installed:
        file = folder / "host.json"
        if not file.exists():
            return None
        data = json.loads(file.read_text(encoding="utf8"))
        if (data.get("lane") != "installed" or data.get("sourceRoot")
                or not same_path(data.get("executablePath"), state["installation"]["host"])):
            raise RuntimeError(f"Installed service ownership mismatch: {file}")
        return dict(data, file=str(file))
    for file in folder.glob("host-source-*.json"):
        data = json.loads(file.read_text(encoding="utf8"))
        if "port" in data and Path(data.get("sourceRoot") or "/").resolve() == CHECKOUT.resolve():
            return dict(data, file=str(file))
    return None


def same_path(left: str | None, right: str) -> bool:
    return bool(left) and os.path.normcase(os.path.abspath(left)) == os.path.normcase(os.path.abspath(right))


def installed_addin_manifest(year: str, install_root: Path | None = None, appdata: Path | None = None) -> Path:
    root = install_root or LOCAL
    roaming = appdata or Path(os.environ.get("APPDATA") or Path.home() / "AppData" / "Roaming")
    addins_dir = roaming / "Autodesk" / "Revit" / "Addins" / year
    for name in ("Pe.App.addin", "PeTools.addin"):
        candidate = addins_dir / name
        if candidate.is_file():
            return candidate
    if addins_dir.is_dir():
        for candidate in sorted(addins_dir.glob("*.addin")):
            text = candidate.read_text(encoding="utf-8", errors="replace")
            if "Pe.App.dll" in text or "PeTools" in text:
                return candidate
    staged_dir = root / "addins" / "Pe.App" / year
    if staged_dir.is_dir():
        for candidate in sorted(staged_dir.glob("*.addin")):
            return candidate
    raise RuntimeError(f"Missing installed Revit {year} add-in manifest under {addins_dir} or {staged_dir}")


def installed_identity() -> dict:
    manifest = LOCAL / "product.install.json"
    data = json.loads(manifest.read_text(encoding="utf8"))
    if data.get("product") != "Pe.Tools" or data.get("vendor") != "Positive Energy":
        raise RuntimeError(f"Unexpected installed manifest: {manifest}")
    payloads = data["payloads"]
    cli = next(p for p in payloads if p["type"] == "Cli" and p["name"] == "pe-revit")
    host = next(p for p in payloads if p["type"] == "VersionedApp" and p["name"] == "host")
    pea = next(p for p in payloads if p["type"] == "VersionedApp" and p["name"] == "pea")

    def resolve_entry(entry: dict, default_dir: str, default_file: str) -> Path:
        rel = entry.get("entryPath") or f"{default_dir}/{entry['name']}/{entry.get('entry') or default_file}"
        return LOCAL / Path(str(rel).replace("\\", "/"))

    paths = {
        "manifest": manifest,
        "sdk": resolve_entry(cli, "cli", cli["name"] + ".exe"),
        "host": resolve_entry(host, "apps", host["entry"]),
        "pea": resolve_entry(pea, "apps", pea["entry"]),
    }
    for updater_candidate in (LOCAL / "Pe.Revit.Updater.exe", LOCAL / "cli" / cli["name"] / "Pe.Revit.Updater.exe"):
        if updater_candidate.is_file():
            paths["updater"] = updater_candidate
            break
    for path in paths.values():
        if not path.is_file() or not path.resolve().is_relative_to(LOCAL.resolve()):
            raise RuntimeError(f"Missing or noncanonical installed payload: {path}")
    return {"root": str(LOCAL), "version": data.get("version"),
            **{name: str(path) for name, path in paths.items()},
            "sha256": {name: hashlib.sha256(path.read_bytes()).hexdigest() for name, path in paths.items()}}


def setup_installed(run: str, state: dict, args: list[str]) -> None:
    log(run, f"installed {state['installation']['version']}: actual home {state['home']}; writes will be recorded")
    prior_host = state["serviceBefore"] or {}
    refuse_owner(state, prior_host.get("pid"), prior_host.get("port"))
    before_code, before = sdk_call(run, "sessions-before", ["session", "list"])
    if before_code != 0 or not isinstance(before, list):
        sys.exit("Installed SDK census failed; no session was started")
    session = f"acc-{run}"
    if any(session_launch_id(row).lower() == session.lower() and session_active(row) for row in before):
        sys.exit(f"Session {session} already exists; choose a new run name")
    window = [] if "--foreground" in args else ["--background"]
    reuse = ["--reuse"] if ("--reuse" in args or os.environ.get("PE_KEEP_WARM") == "1") else []
    addin_path = installed_addin_manifest("2025", Path(state["installation"]["root"]))
    start = ["session", "start", "--lane", "installed", "--launch-id", session, "--year", "2025",
             "--product", f"{PRODUCT_ID}={PRODUCT_SLUG}:{addin_path}", *reuse, *window]
    plan_code, plan = sdk_call(run, "session-start-plan", [*start, "--plan"])
    if plan_code != 0 or not isinstance(plan, dict) or plan.get("lane") != "installed":
        sys.exit("Installed session plan did not establish installed payload; no session was started")
    installation = state["installation"]
    with (run_dir(run) / "host.log").open("ab") as output:
        host = subprocess.Popen([installation["host"]], cwd=installation["root"], env=env(state),
                                stdin=subprocess.DEVNULL, stdout=output, stderr=subprocess.STDOUT, creationflags=QUIET)
    try:
        deadline = time.monotonic() + 60
        while host.poll() is None and time.monotonic() < deadline:
            svc = service(state)
            if svc and svc["pid"] == host.pid and svc.get("instanceId"):
                break
            time.sleep(1)
        else:
            sys.exit(f"Installed host {host.pid} did not claim its service (exit={host.returncode}); inspect host.log")
        refuse_owner(state, svc["pid"], svc["port"])
        state["host"] = {"pid": host.pid, "port": svc["port"], "service": svc["file"],
                         "instanceId": svc["instanceId"], "owned": True}
        state["web"] = f"http://127.0.0.1:{svc['port']}"
        save(run, state)
    except BaseException:
        host.terminate()
        host.wait()
        raise
    status = http(state, "service", "GET", "/host/status", svc=svc, timeout=10)
    (run_dir(run) / "ev" / "host-status.json").write_text(json.dumps(status, indent=2), encoding="utf8")
    body = status.get("body") or {}
    if (status.get("status") != 200 or not isinstance(body, dict) or body.get("lane") != "installed"
            or body.get("sourceRoot") or body.get("serviceName") != "host"
            or body.get("processId") != svc["pid"]
            or not same_path(body.get("installedRoot"), state["installation"]["root"])
            or not same_path(body.get("executablePath"), state["installation"]["host"])):
        sys.exit("Installed host status identity mismatch; no model opened")
    state["sessions"].append(session)
    save(run, state)
    start_code, started = sdk_call(run, "session-start", start)
    if start_code != 0 or not isinstance(started, dict):
        sys.exit("Installed start failed; inspect session-start receipt and run census/teardown")
    for i, doc in enumerate(state["docs"]):
        open_code, _ = sdk_call(run, f"doc-open-{i}", ["docs", "open", "--launch", session, "--path", doc,
                                                       "--links", "allow", *detach(doc),
                                                       *(["--window", "headless"] if window else [])])
        if open_code != 0:
            sys.exit(f"Opening model copy {i} failed; inspect its receipt before continuing")
    census(run, "setup")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def service_context_path(svc_file: str | Path) -> Path:
    path = Path(svc_file)
    canonical = path.parent.parent / "state" / "service" / f"{path.stem}.context"
    return canonical if canonical.is_file() else path.with_suffix(".context")


def http(state: dict, who: str, method: str, path: str, body: bytes | None = None, *,
         svc=None, timeout: float = 300, headers: dict | None = None) -> dict:
    if not path.startswith("/"):
        sys.exit("Host call path must begin with /")
    svc = svc or service(state)
    if not svc:
        return {"status": None, "body": "no service file for this run lane"}
    refuse_owner(state, svc["pid"], svc["port"])
    headers = {"content-type": "application/json", "accept": "application/json", **(headers or {})}
    if who == "cli":
        headers["x-pe-context"] = service_context_path(svc["file"]).read_text().strip()
    elif who.startswith("ctx:"):
        headers["x-pe-context"] = who[4:]
    elif who == "service":
        headers["x-pe-service-token"] = svc["token"]
    request = urllib.request.Request(f"http://127.0.0.1:{svc['port']}{path}", data=body, method=method, headers=headers)
    try:
        with urllib.request.build_opener(NoRedirect()).open(request, timeout=timeout) as response:
            status, raw = response.status, response.read()
    except urllib.error.HTTPError as error:
        status, raw = error.code, error.read()
    text = raw.decode("utf8", "replace")
    try:
        return {"status": status, "body": json.loads(text)}
    except json.JSONDecodeError:
        return {"status": status, "body": text}


def require_setup_admission(kind: str, wait_minutes: float = 0) -> None:
    deadline = time.time() + wait_minutes * 60
    while True:
        refused = admission_refusal(kind)
        if not refused:
            return
        if time.time() >= deadline:
            sys.exit(refused)
        time.sleep(30)


def admission_refusal(kind: str) -> str | None:
    try:
        reading = subprocess.run(
            [sys.executable, str(CHECKOUT / ".agents/skills/execute/machine.py"),
             "admit", kind, "--json"],
            capture_output=True, text=True, timeout=8, creationflags=QUIET,
        )
        verdict = json.loads(reading.stdout)
    except (OSError, subprocess.SubprocessError, ValueError) as error:
        return f"HOLD setup: machine admission failed: {error}"
    if (reading.returncode != 0 or not isinstance(verdict, dict)
            or verdict.get("verdict") != "ADMIT" or verdict.get("kind") != kind
            or "error" in verdict):
        return f"HOLD setup: machine admission refused: {reading.stdout.strip()}"
    return None


def source_digest(*without: str) -> str:
    """The content of every file here that a build could read: what git tracks, local edits and new files, without
    `without`. A new commit that changes none of them keeps the digest."""
    paths = ["--", ".", *(f":!{path}" for path in without)]
    digest = hashlib.sha256()
    for part in (["ls-files", "-s"], ["diff", "HEAD"]):
        digest.update(git(*part, *paths).encode("utf-8") + b"\0")
    for rel in sorted(git("ls-files", "--others", "--exclude-standard", *paths).splitlines()):
        if (file := CHECKOUT / rel).is_file():
            digest.update(f"{rel}\0{sha256_file(file)}\0".encode("utf-8"))
    return digest.hexdigest()


# Everything in tools but workstation.py, which runs the builds.
NOT_BUILT = ("tools/[!w]*", "docs", "eval", ".agents", "dotnet/*Tests/*")


def build_receipt(kind: str) -> Path:
    return CHECKOUT / ".artifacts" / "accept" / f"{kind}-build.json"


def already_built(kind: str, made_from: dict, outputs: dict) -> bool:
    """Whether the last build of this kind here was made from this and nothing has touched its outputs since."""
    try:
        last = json.loads(build_receipt(kind).read_text(encoding="utf-8"))
        same = bool(outputs) and last["madeFrom"] == made_from and last["outputs"] == outputs
    except (OSError, ValueError, KeyError, TypeError):
        return False
    if same:
        print(f"Reusing the {kind} build of {last['commit'][:9]}: its sources and outputs are unchanged", flush=True)
    return same


def record_build(kind: str, made_from: dict, outputs: dict) -> None:
    receipt = build_receipt(kind)
    receipt.parent.mkdir(parents=True, exist_ok=True)
    pending = receipt.with_suffix(f".{os.getpid()}.tmp")
    pending.write_text(json.dumps({"commit": git("rev-parse", "HEAD"), "madeFrom": made_from, "outputs": outputs}), encoding="utf-8")
    pending.replace(receipt)


def addin_build(year: str, configuration: str | None = None) -> list[str]:
    """What tells one build of the add-in from another, as `dotnet build` arguments."""
    return ["-c", configuration or f"Debug.R{int(year) % 100:02d}", *revit_runtime(year)]


def build_host(web: bool, t3_dir, *, reuse: bool = False, forbid_fresh_web: str | None = None, addin: list[str] | None = None) -> None:
    """`addin` is the build this run needs next: the operation catalog then comes from the same compile."""
    def outputs(web: bool) -> dict[str, str]:
        paths = ["packages/ui/dist/pe-ui.css", "packages/ui/dist/pe-ui.js",
                 *(["apps/host/dist/pe-plugin.mjs", "apps/web/dist/client/pe-web-build.json"] if web else [])]
        found = {path: sha256_file(file) for path in paths if (file := CHECKOUT / "ts" / path).is_file()}
        return found if len(found) == len(paths) else {}

    def made_from(web: bool) -> dict:
        return {"source": source_digest(*NOT_BUILT), "web": web, "t3Dir": str(t3_dir or os.environ.get("T3CODE_PE_DIR") or "")}

    if reuse and (CHECKOUT / "ts" / "node_modules").is_dir() and any(
            already_built("host", made_from(kind), outputs(kind)) for kind in ([True] if web else [False, True])):
        return
    if web and forbid_fresh_web:
        sys.exit(forbid_fresh_web)
    build_receipt("host").unlink(missing_ok=True)
    code = run_command(sys.executable, str(CHECKOUT / "tools" / "workstation.py"), "stage-npm-client", cwd=CHECKOUT)
    if code:
        sys.exit(f"Staging the SDK client this checkout pins failed with exit {code}; setup did not acquire resources.")
    code = run_command(*WORKSPACE_INSTALL, cwd=CHECKOUT / "ts")
    if code:
        sys.exit(f"Frozen workspace install failed with exit {code}; setup did not acquire resources.")
    began = made_from(web)
    if run_command("node", "packages/host-contracts/scripts/ops-catalog-hash.ts", cwd=CHECKOUT / "ts",
                   env=os.environ | ({"PE_ADDIN_BUILD": " ".join(addin)} if addin else {})):
        sys.exit("Host operation catalog preparation failed before launch.")
    if run_command("pnpm", "--filter", "@pe/ui", "build", cwd=CHECKOUT / "ts"):
        sys.exit("Page UI build failed; setup did not acquire resources.")
    if not t3_dir and not os.environ.get("T3CODE_PE_DIR"):
        if run_command("node", "scripts/stage-t3-runtime.mjs", "--cache", cwd=CHECKOUT / "ts" / "apps" / "host"):
            sys.exit("Pinned T3 runtime preparation failed; setup did not acquire resources.")
    if web:
        if run_command("pnpm", "--filter", "@pe/host", "build:plugin", cwd=CHECKOUT / "ts"):
            sys.exit("Pe plugin build failed; setup did not acquire resources.")
        if run_command("pnpm", "--filter", "@pe/web", "build", cwd=CHECKOUT / "ts",
                       env=os.environ | {"PE_WEB_CHECKOUT_HOST": "1"}):
            sys.exit("Pe web build failed; setup did not acquire resources.")
    if (built := outputs(web)) and made_from(web) == began:
        record_build("host", began, built)


def revit_runtime(year: str) -> list[str]:
    """The build property for the .NET this machine's Revit runs on, which a Revit update can change within its year: 2026.5 runs on .NET 10.
    pe-revit loads the build of that .NET, however old, and not the one built last."""
    config = Path(os.environ.get("ProgramFiles", "")) / "Autodesk" / f"Revit {year}" / "RevitNET.runtimeconfig.json"
    if not config.is_file():
        return []
    return [f"-p:PeRevitClr={json.loads(config.read_text(encoding='utf-8-sig'))['runtimeOptions']['tfm']}"]


def build_addin(year: str, configuration: str | None) -> None:
    build = addin_build(year, configuration)
    configuration = build[1]
    folder = CHECKOUT / Path(ADDIN).parent / "bin" / configuration

    def outputs() -> dict[str, list[int]]:
        return {file.relative_to(folder).as_posix(): [file.stat().st_size, file.stat().st_mtime_ns]
                for file in sorted(folder.rglob("*")) if file.is_file()}

    def made_from() -> dict:
        return {"source": source_digest(*NOT_BUILT, "ts"), "build": build}

    began = made_from()
    if already_built("addin", began, outputs()):
        return
    build_receipt("addin").unlink(missing_ok=True)
    with_sdk = (sys.executable, str(CHECKOUT / "tools" / "workstation.py"), "with-sdk-source", "--", "dotnet")
    code = run_command(*with_sdk, "tool", "restore", cwd=CHECKOUT)
    if code:
        sys.exit(f"Restoring the pe-revit tool this checkout pins failed with exit {code}; setup did not acquire resources.")
    code = run_command(*with_sdk, "build", ADDIN, *build, cwd=CHECKOUT)
    if code:
        sys.exit(f"Building {ADDIN} for {configuration} failed with exit {code}; setup did not acquire resources.")
    if (built := outputs()) and made_from() == began:
        record_build("addin", began, built)


def host_command(state: dict) -> list[str]:
    return ["node", str(CHECKOUT / "ts" / "apps" / "host" / "scripts" / "run-t3-pe.ts"),
            *(["--t3-dir", state["t3Dir"]] if state.get("t3Dir") else []),
            "--base-dir", str(Path(state["home"]).parent / "t3"),
            *(["--port", str(state["t3Port"])] if state.get("t3Port") else ["--no-web"])]


def launch_host(run: str, state: dict) -> None:
    with (run_dir(run) / "host.log").open("ab") as host_log:
        process = subprocess.Popen(
            host_command(state), cwd=CHECKOUT / "ts" / "apps" / "host", env=env(state) | {"PE_LANE": "dev"},
            stdout=host_log, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
            creationflags=QUIET | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0),
        )
    state["host"] = {"launcher": process.pid}
    save(run, state)
    adopt_host(run, state, process.pid, lambda: process.poll() is None)


def stop_host(run: str, state: dict, svc: dict) -> None:
    result = http(state, "service", "POST", "/admin/shutdown", b"{}", svc=svc)
    log(run, f"host shutdown {result['status']}")
    deadline = time.time() + 30
    while pid_alive(svc["pid"]) and time.time() < deadline:
        time.sleep(1)


def free_port() -> int:
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        return listener.getsockname()[1]


def restart_host(run: str, web: bool = False, *, reuse_build: bool = False) -> None:
    """Replace this run's Host and keep its Revit, home and web port."""
    state = load(run)
    if state.get("lane") == "installed":
        sys.exit("Only a dev run can restart its Host")
    need_web = bool(web or state["web"])
    owned_revit = [pid for pid in state.get("revitPids", []) if pid_alive(pid)]
    forbid = (
        f"Refusing a fresh web build while owned Revit PID(s) {owned_revit} hold memory; "
        "build with `acceptance.py setup --web` before Revit launches."
        if need_web and owned_revit
        else None
    )
    build_host(need_web, state.get("t3Dir"), reuse=reuse_build or bool(owned_revit), forbid_fresh_web=forbid)
    old, svc = state["host"] or {}, service(state)
    if svc and svc["pid"] == old.get("pid") and pid_alive(svc["pid"]):
        stop_host(run, state, svc)
    deadline = time.time() + 30
    while left := [pid for pid in (old.get("pid"), old.get("launcher")) if pid and pid_alive(pid)]:
        if time.time() > deadline:
            sys.exit(f"The old Host did not stop: {left}")
        time.sleep(1)
    if (stale := service(state)) and stale["pid"] == old.get("pid"):
        Path(stale["file"]).unlink()
    state["host"] = None
    if web and not state.get("t3Port"):
        state["t3Port"] = free_port()
    launch_host(run, state)


def setup(run: str, args: list[str]) -> None:
    wait = value_list(args, "--wait-admission")
    kind = "browser" if "--host-only" in args else "revit-drive"
    require_setup_admission(kind, float(wait[0]) if wait else 0)
    installed = "--installed" in args
    host_only = "--host-only" in args
    web = "--web" in args
    years = value_list(args, "--year")
    if "--year" in args and (installed or host_only or args.count("--year") != 1
                             or years not in (["2025"], ["2026"])):
        sys.exit("--year requires one dev Revit year, 2025 or 2026")
    year = years[0] if years else DEV_REVIT_YEAR
    if year == "2025" and "--all-addins" not in args:
        sys.exit("Revit 2025 requires --all-addins because private startup is unproven")
    configs = value_list(args, "--configuration")
    if "--configuration" in args and (installed or host_only or args.count("--configuration") != 1
                                      or not configs or not configs[0].strip() or configs[0].startswith("-")):
        sys.exit("--configuration requires one non-empty dev build configuration (e.g. Release.R25)")
    configuration = configs[0].strip() if configs else None
    if "--snapshot" in args and "--hot-reload" in args:
        sys.exit("--snapshot and --hot-reload are mutually exclusive")
    if ("--snapshot" in args or "--hot-reload" in args) and (installed or host_only):
        sys.exit("--snapshot and --hot-reload require a dev Revit setup")
    if "--hot-reload" in args and configuration and not configuration.lower().startswith("debug"):
        sys.exit(f"--hot-reload cannot be combined with non-Debug configuration {configuration}")
    snapshot = "--hot-reload" not in args
    t3_dirs = value_list(args, "--t3-dir")
    if "--t3-dir" in args and (len(t3_dirs) != 1 or installed):
        sys.exit("--t3-dir requires one built T3 directory and a dev setup")
    t3_dir = Path(t3_dirs[0]).resolve() if t3_dirs else None
    if t3_dir and not (t3_dir / "apps/server/dist/bin.mjs").is_file():
        sys.exit("--t3-dir must contain apps/server/dist/bin.mjs")
    if host_only and (installed or "--model" in args):
        sys.exit("--host-only requires dev and takes no models")
    if not host_only and not (run_dir(run) / "run.json").exists():
        refuse_model_year(pick_models(args, "2025" if installed else year), "2025" if installed else year)
    owner = None if host_only else owner_home()
    if installed and web:
        sys.exit("--web is a checkout frontend option; installed serves its packaged frontend")
    installation = installed_identity() if installed else None
    root = run_dir(run)
    if root.exists() and any(p.name != "ev" for p in root.iterdir()):
        prior = load(run) if (root / "run.json").exists() else {}
        host = prior.get("host") or {}
        pending = "pid" not in host or prior.get("web") is True
        if "launcher" in host and pending and not prior["sessions"]:
            if prior.get("devYear", DEV_REVIT_YEAR) != year:
                sys.exit("Resume with the same Revit year as the original run")
            if (prior.get("configuration") or "").lower() != (configuration or "").lower():
                sys.exit("Resume with the same --configuration setting as the original run")
            if not host_only and prior.get("snapshot", True) != snapshot:
                sys.exit("Resume with the same --snapshot/--hot-reload setting as the original run")
            if prior.get("hostOnly", False) != host_only:
                sys.exit("Resume with the same --host-only setting as the original run")
            if bool(prior.get("t3Port")) != web:
                sys.exit("Resume with the same --web setting as the original run")
            if prior.get("t3Dir") != (str(t3_dir) if t3_dir else None):
                sys.exit("Resume with the same --t3-dir setting as the original run")
            log(run, f"resume: adopting the host of launcher {host['launcher']}")
            adopt_host(run, prior, host["launcher"], lambda: pid_alive(host["launcher"]))
            if not host_only:
                dev_session(run, prior, args)
            return
        sys.exit(f"{root} exists; pick a new run name or tear it down and delete it")
    if not installed:
        build_host(web, t3_dir, reuse=True, addin=None if host_only else addin_build(year, configuration))
        if not host_only and "--hot-reload" not in args:
            build_addin(year, configuration)
    models = [] if host_only else pick_models(args, "2025" if installed else year)
    prior_revit = revit_pids()
    (root / "ev").mkdir(parents=True, exist_ok=True)
    (root / "docs").mkdir()
    home = owner if installed else Path(tempfile.mkdtemp(prefix="pe-accept-")) / "Pe.Tools"
    if not installed:
        home.mkdir(parents=True)
    for name in ([] if installed or host_only else COPIED):
        source = owner / name
        destination = home / name
        if os.name == "nt":
            destination = Path("\\\\?\\" + str(destination))
        if source.is_dir():
            shutil.copytree(source, destination, symlinks=True,
                            ignore=pod_build_skip(source) if name == "Pods" else None)
        elif source.is_file():
            shutil.copy2(source, destination)
    docs = []
    model_copies = []
    for model in models:
        target = root / "docs" / (model[1] if len(model) > 1 else Path(model[0]).name)
        if installed and (not target.resolve().is_relative_to((root / "docs").resolve()) or target.exists()):
            sys.exit(f"Model destination must be a fresh file under {root / 'docs'}: {target}")
        source = Path(model[0]).resolve()
        source_hash = copy_hashed(source, target)
        target_hash = sha256_file(target)
        if source_hash != target_hash:
            sys.exit(f"Model copy bytes differ from source: {source} -> {target}")
        model_copies.append({"source": str(source), "copy": str(target),
                             "sourceSha256": source_hash, "copySha256": target_hash})
        docs.append(str(target))
    roots = [] if host_only else [str(owner), str(LOCAL)]
    before = root / "owner-before.json"
    before.write_text(json.dumps(owner_files(roots)), encoding="utf8")
    state = {
        "run": run, "checkout": str(CHECKOUT), "home": str(home), "docs": docs,
        "lane": "installed" if installed else "dev", "installation": installation,
        "productHomeIsolated": not installed, "modelCopies": model_copies,
        "ownerRoots": roots, "ownerBefore": str(before), "sessions": [], "host": None,
        "web": web, "hostOnly": host_only,
        "commit": git("rev-parse", "HEAD"), "revitBefore": prior_revit,
    }
    if installed:
        state["serviceBefore"] = service(state)
        state["unrelatedServicesBefore"] = owner_files([str(LOCAL / "services")])
    if web:
        state["t3Port"] = free_port()
    state["t3Dir"] = str(t3_dir) if t3_dir else None
    if not installed and not host_only:
        state["devYear"] = year
        state["snapshot"] = snapshot
        if "--reuse" in args or os.environ.get("PE_KEEP_WARM") == "1":
            state["reuse"] = True
        if configuration:
            state["configuration"] = configuration
    save(run, state)
    log(run, f"setup {run} at {state['commit']}: home {home}, docs {docs}, Revit before {state['revitBefore']}")

    if installed:
        setup_installed(run, state, args)
        return

    if host_only:
        launch_host(run, state)
        return

    dev_session(run, state, args, on_planned=lambda: launch_host(run, state))


def adopt_host(run: str, state: dict, launcher: int, launcher_alive, patience: int = 180) -> None:
    """Record the launcher, wait for the host's service file and the T3 frontend when requested."""
    root = run_dir(run)
    t3_port = state.get("t3Port")
    if not state["host"]:
        state["host"] = {"launcher": launcher}
    save(run, state)
    deadline = time.time() + patience
    while not (svc := service(state)) and time.time() < deadline and launcher_alive():
        time.sleep(1)
    if not svc:
        why = (f"is still booting after {patience}s; run `setup {run}` again to adopt it, never start a second host"
               if launcher_alive() else "exited without a service file")
        sys.exit(f"host launcher {launcher} {why}; see {root / 'host.log'}")
    refuse_owner(state, svc["pid"], svc["port"])
    state["host"] = {"launcher": launcher, "pid": svc["pid"], "port": svc["port"], "service": svc["file"]}
    save(run, state)
    if t3_port:
        if svc["port"] != t3_port:
            sys.exit("The single-server service receipt does not match the T3 listener port")
        status = None
        while time.time() < deadline and launcher_alive():
            try:
                status = http(state, "anon", "GET", "/_t3/", svc=svc, timeout=2)["status"]
            except (urllib.error.URLError, TimeoutError):
                status = None
            if status == 200:
                break
            if status not in (None, 503):
                sys.exit(f"T3 frontend returned HTTP {status}; see {root / 'host.log'}")
            time.sleep(1)
        if status != 200:
            resume = f"; run `setup {run}` again to resume" if launcher_alive() else ""
            sys.exit(f"T3 frontend did not become ready{resume}; see {root / 'host.log'}")
        state["web"] = f"http://127.0.0.1:{t3_port}"
        save(run, state)
    log(run, f"host pid {svc['pid']} port {svc['port']} ({'t3-pe' if t3_port else 'start'}), frontend {state['web']}")


def dev_session(run: str, state: dict, args: list[str], *, on_planned=None) -> None:
    """Start Revit once this run's Host serves: an add-in that finds no Host starts one of its own."""
    docs = state["docs"]
    session = f"acc-{run}"
    window = [] if "--foreground" in args else ["--background"]
    all_addins = "--all-addins" in args
    expected_shape = "userWithAddins" if all_addins else "isolated"
    reuse = "--reuse" in args or bool(state.get("reuse")) or os.environ.get("PE_KEEP_WARM") == "1"
    configs = value_list(args, "--configuration")
    configuration = configs[0].strip() if configs else state.get("configuration")
    if "--hot-reload" in args:
        snapshot = False
    elif "--snapshot" in args:
        snapshot = True
    else:
        snapshot = state.get("snapshot", True)
    start = ["session", "start", "--lane", "dev", "--launch-id", session,
             "--year", state.get("devYear", DEV_REVIT_YEAR),
             "--project", ADDIN,
             *(["--configuration", configuration] if configuration else []),
             *(["--snapshot"] if snapshot else []),
             *(["--all-addins"] if all_addins else []),
             *(["--reuse"] if reuse else []), *window]
    plan_code, plan = sdk_call(run, "session-start-plan", [*start, "--plan"])
    if plan_code != 0 or not isinstance(plan, dict) or str(plan.get("shape") or "") != expected_shape:
        sys.exit(f"The start plan must confirm launch shape {expected_shape!r} before launch")
    if bool(plan.get("snapshot")) != snapshot:
        sys.exit(f"The start plan must confirm snapshot={snapshot!r} before launch")
    if on_planned is not None:
        on_planned()
    state["sessions"].append(session)
    save(run, state)
    start_code, started = sdk_call(run, "session-start", start)
    session_row = (started.get("session") if isinstance(started, dict) else None) or {}
    if start_code != 0 or str(session_row.get("state") or "").lower() != "ready":
        sys.exit("Start did not establish a Ready session; inspect receipts and use acceptance teardown")
    if str(session_row.get("shape") or "") != expected_shape:
        sys.exit(f"The session did not start with shape {expected_shape!r}; use acceptance teardown")
    for i, doc in enumerate(docs):
        label = f"doc-open-{i}"
        open_code, opened = open_dev_model(run, label, state, doc, session,
                                           ["--window", "headless"] if window else [])
        if open_code != 0:
            why = open_failure(run, label, opened, session_pid((started.get("statuses") or [{}])[0]))
            sys.exit(f"Model open failed: {why}. Receipts are under {label}; use acceptance teardown")
    census(run, "setup")


def open_failure(run: str, label: str, receipt: Any, pid: int | None) -> str:
    error = (receipt.get("error") if isinstance(receipt, dict) else None) or {}
    said = f"{error.get('code')}: {error.get('message')}" if error else "the receipt holds no error"
    if pid is None:
        return said
    _, seen = sdk_call(run, f"{label}-dialogs", ["seat", "dialogs", "--pid", str(pid)])
    windows = [f"{w.get('title')!r} with buttons {[b.get('text') for b in w.get('buttons') or []]}"
               f" saying {str(w.get('bodyText') or '')[:400]!r}"
               for w in (seen.get("dialogs") if isinstance(seen, dict) else None) or []]
    return f"{said}; Revit {pid} shows {'; '.join(windows) or 'no window'}"


def open_dev_model(run, label, state, doc, session, extra=()):
    argv = ["docs", "open", "--launch", session, "--path", doc, "--links", "allow",
            *detach(doc), *extra]
    return sdk_call(run, label, argv)


def census(run: str, label: str = "census") -> None:
    state = load(run)
    for session in state["sessions"]:
        sdk_call(run, f"{label}-status-{session}", ["session", "status", "--launch", session])
        sdk_call(run, f"{label}-docs-{session}", ["docs", "list", "--launch", session])
    diff = owner_diff(state)
    (run_dir(run) / "ev" / f"{label}-owner-diff.json").write_text(json.dumps(diff, indent=2), encoding="utf8")
    svc = service(state)
    if state.get("lane") == "installed":
        before = state["unrelatedServicesBefore"]
        after = owner_files([str(LOCAL / "services")])
        own_service = str(LOCAL / "services" / "host")
        foreign = {p: {"before": before.get(p), "after": after.get(p)}
                   for p in set(before) | set(after)
                   if not (p == own_service or p.startswith(own_service + "."))
                   and before.get(p) != after.get(p)}
        observation = {"missingPriorRevit": sorted(set(state["revitBefore"]) - set(revit_pids())),
                       "unrelatedServiceChanges": foreign, "productHomeIsolated": False}
        (run_dir(run) / "ev" / f"{label}-custody.json").write_text(json.dumps(observation, indent=2), encoding="utf8")
    log(run, f"{label}: owner +{len(diff['added'])} -{len(diff['removed'])} ~{len(diff['changed'])}; "
             f"host {'pid ' + str(svc['pid']) if svc else 'absent'}; Revit {revit_pids()}")


def teardown(run: str) -> None:
    root = run_dir(run)
    terminal = root / "ev" / "teardown.json"
    if terminal.is_file():
        print(terminal.read_text(encoding="utf8"))
        return
    teardown_owned(run)


def teardown_owned(run: str) -> None:
    state = load(run)
    sessions_stopped: list[str] = []
    browser_pids: set[int] = set()
    browser_ports: set[int] = set()
    custody_clear = not state.get("sessions")
    try:
        if state.get("sessions"):
            list_code, rows = sdk_call(run, "before-stop-census", ["session", "list"])
            if list_code != 0 or not isinstance(rows, list):
                sys.exit("Could not verify acceptance sessions via pe-revit session list. The home is preserved.")
            owned_ids = {s.lower() for s in state["sessions"]}
            targets = [session_launch_id(row) for row in rows
                       if session_launch_id(row).lower() in owned_ids and session_active(row)]
            for session in targets:
                unsaved = ["keep"] if state.get("lane") == "installed" else ["discard", "--force"]
                stop_code, stopped = sdk_call(run, f"teardown-stop-{session}",
                                              ["session", "stop", "--launch", session, "--unsaved", *unsaved])
                confirmed = isinstance(stopped, dict) and (stopped.get("processStop") or {}).get("confirmedDead") is True
                if stop_code == 0 and confirmed:
                    sessions_stopped.append(session)
                elif state.get("lane") == "installed":
                    census(run, "teardown-refused")
                    sys.exit("Owned installed session did not stop; host preserved; inspect receipt")
            after_code, after_rows = sdk_call(run, "stop-census", ["session", "list"])
            still_alive = [
                session_launch_id(row)
                for row in (after_rows if after_code == 0 and isinstance(after_rows, list) else [])
                if session_launch_id(row).lower() in owned_ids and session_active(row)
            ]
            if after_code != 0 or still_alive:
                sys.exit("The SDK could not confirm all acceptance Revit sessions stopped. The home is preserved.")
            custody_clear = True
        browser_pids, browser_ports = browser_targets(state)
        svc = service(state)
        if (svc and state["host"] and state["host"].get("owned", True)
                and svc["pid"] == state["host"].get("pid")
                and (not state["host"].get("instanceId") or svc.get("instanceId") == state["host"]["instanceId"])
                and pid_alive(svc["pid"])):
            stop_host(run, state, svc)
        census(run, "teardown")
    finally:
        if custody_clear:
            try:
                post_pids, post_ports = browser_targets(state)
                browser_pids |= post_pids
                browser_ports |= post_ports
                checkout = Path(state.get("checkout", CHECKOUT))
                host_info = state.get("host") or {}
                tracked_pids = browser_pids | {host_info.get("launcher"), host_info.get("pid")} - {None}
                deadline = time.time() + 30
                while time.time() < deadline:
                    active = processes()
                    live = {p["ProcessId"] for p in active} | {pid for pid in tracked_pids if pid_alive(pid)}
                    has_tracked = bool(live & tracked_pids)
                    has_residue = bool(checkout_residue(active, checkout))
                    if not has_tracked and not has_residue:
                        break
                    time.sleep(0.5)
            finally:
                try:
                    clean_home(state)
                finally:
                    teardown_receipt(run, load(run), sessions_stopped, browser_pids, browser_ports)


def browser_targets(state: dict) -> tuple[set[int], set[int]]:
    browser = state.get("browser") or {}
    pids, ports = {browser.get("pid")}, {browser.get("port")}
    if state.get("lane") != "installed":
        folder = Path(state["home"]) / ".local-state" / "state" / "browser"
        for file in folder.glob("*/session.json"):
            receipt = json.loads(file.read_bytes())
            if receipt.get("custody") == "owned":
                pids.add(receipt.get("pid"))
                ports.update((receipt.get("port"), urlsplit(receipt.get("endpoint") or "").port))
    return pids - {None}, ports - {None, 0}


def teardown_receipt(run: str, state: dict, sessions_stopped: list[str],
                     browser_pids: set[int], browser_ports: set[int]) -> None:
    checkout = Path(state.get("checkout", CHECKOUT))
    host = state.get("host") or {}
    pids = (set(state.get("revitPids", [])) | browser_pids | {host.get("launcher"), host.get("pid")}) - {None}
    active = processes()
    live_pids = {p["ProcessId"] for p in active} | {pid for pid in pids if pid_alive(pid)}
    residue_rows = checkout_residue(active, checkout)
    if residue_rows:
        for row in residue_rows:
            log(run, f"teardown residue pid={row['ProcessId']} name={row.get('Name')} cmd={row.get('CommandLine')}")
    receipt = {"run": run, "lane": state.get("lane"), "commit": state.get("commit"),
               "sessionsStopped": sessions_stopped, "hostPid": host.get("pid"),
               "hostAlive": host.get("pid") in live_pids,
               "residue": [p["ProcessId"] for p in residue_rows],
               "livePids": sorted(live_pids & pids),
               "gitStatus": git("status", "--porcelain", cwd=checkout),
               "privateHomeExists": state.get("lane") != "installed" and Path(state["home"]).exists(),
               "sourceModelsUnchanged": all(sha256_file(Path(m["source"])) == m["sourceSha256"]
                                            for m in state.get("modelCopies", []))}
    (run_dir(run) / "ev").mkdir(parents=True, exist_ok=True)
    (run_dir(run) / "ev" / "teardown.json").write_text(json.dumps(receipt, indent=2), encoding="utf8")
    print(json.dumps(receipt))


def holders(path: str) -> str:
    """The processes that have a file open, as the Windows Restart Manager lists them."""
    if os.name != "nt":
        return "an unknown process"

    class Holder(ctypes.Structure):
        _fields_ = [("pid", ctypes.c_uint32), ("started", ctypes.c_uint32 * 2), ("name", ctypes.c_wchar * 256),
                    ("service", ctypes.c_wchar * 64), ("rest", ctypes.c_uint32 * 4)]

    manager, session = ctypes.WinDLL("rstrtmgr"), ctypes.c_uint32()
    if manager.RmStartSession(ctypes.byref(session), 0, ctypes.create_unicode_buffer(33)):
        return "an unknown process"
    try:
        rows, count = (Holder * 16)(), ctypes.c_uint32(16)
        files = (ctypes.c_wchar_p * 1)(path.removeprefix("\\\\?\\"))
        failed = (manager.RmRegisterResources(session, 1, files, 0, None, 0, None)
                  or manager.RmGetList(session, ctypes.byref(ctypes.c_uint32()), ctypes.byref(count), rows,
                                       ctypes.byref(ctypes.c_uint32())))
        found = [] if failed else [f"{row.name} (pid {row.pid})" for row in rows[:count.value]]
        return ", ".join(found) or "an unknown process"
    finally:
        manager.RmEndSession(session)


def clean_home(state: dict) -> None:
    if state.get("lane") != "installed" and os.environ.get("PE_ACCEPT_KEEP_HOME") != "1":
        home = Path(state["home"]).resolve()
        container = home.parent
        if (home.name == "Pe.Tools" and container.name.startswith("pe-accept-")
                and container.parent == Path(tempfile.gettempdir()).resolve()):
            target = str(container)
            if os.name == "nt" and not target.startswith("\\\\?\\"):
                target = "\\\\?\\UNC\\" + target[2:] if target.startswith("\\\\") else "\\\\?\\" + target
            for attempt in range(5):
                try:
                    return shutil.rmtree(target, onexc=writable)
                except OSError as error:
                    if not container.exists():
                        return
                    if attempt == 4:
                        held = error.filename or target
                        raise RuntimeError(f"No Revit of this run is left open, but its home stays on disk: {held} "
                                           f"({error.strerror}), open in {holders(held)}") from error
                    time.sleep(2)


def ancestor_pids(rows: list[dict], pid: int | None = None) -> set[int]:
    parents = {p["ProcessId"]: p.get("ParentProcessId") for p in rows if "ProcessId" in p}
    seen, current = set(), os.getpid() if pid is None else pid
    while current and current not in seen:
        seen.add(current)
        parent = parents.get(current)
        if parent is None and current == os.getpid():
            parent = os.getppid()
        current = parent if isinstance(parent, int) and parent > 0 else None
    return seen


def checkout_residue(active: list[dict], checkout: Path) -> list[dict]:
    key = str(checkout).lower()
    ancestors = ancestor_pids(active)
    return [p for p in active
            if p.get("ProcessId") not in ancestors and key in (p.get("CommandLine") or "").lower()]


def processes() -> list[dict]:
    if os.name == "nt":
        listed = subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-Command",
             "[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-CimInstance Win32_Process"
             " | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress"],
            capture_output=True, encoding="utf-8", errors="replace", creationflags=QUIET).stdout
        return json.loads(listed or "[]", strict=False)
    listed = subprocess.run(["ps", "-eo", "pid=,ppid=,comm=,args="], capture_output=True, encoding="utf-8", errors="replace").stdout
    return [{"ProcessId": int(pid), "ParentProcessId": int(parent), "Name": name, "CommandLine": " ".join(rest)}
            for pid, parent, name, *rest in (line.split() for line in listed.splitlines() if line.strip())]


def revit_pids(state_root: Path | None = None) -> list[int]:
    argv = ["dotnet", "tool", "run", "pe-revit", "--", "session", "list", "--json"]
    if state_root is not None:
        argv.extend(["--state-root", str(state_root)])
    try:
        result = subprocess.run(argv, cwd=CHECKOUT, capture_output=True, encoding="utf-8",
                                errors="replace", timeout=15, creationflags=QUIET)
        if result.returncode != 0:
            return []
        rows = json.loads(result.stdout)
        if not isinstance(rows, list):
            return []
        return sorted({pid for row in rows if isinstance(row, dict) and session_active(row)
                       and (pid := session_pid(row))})
    except (OSError, subprocess.SubprocessError, ValueError):
        return []


def pid_alive(pid: int) -> bool:
    if not isinstance(pid, int) or pid <= 0:
        return False
    if os.name == "nt":
        handle = ctypes.windll.kernel32.OpenProcess(0x1000, False, pid)
        if not handle:
            return False
        try:
            code = ctypes.c_ulong()
            return bool(ctypes.windll.kernel32.GetExitCodeProcess(handle, ctypes.byref(code))) and code.value == 259
        finally:
            ctypes.windll.kernel32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def git(*args: str, cwd: Path | None = None) -> str:
    return subprocess.run(["git", *args], cwd=cwd or CHECKOUT, capture_output=True,
                          encoding="utf-8", errors="replace", check=True, creationflags=QUIET).stdout.rstrip("\r\n")


def value_list(args: list[str], flag: str) -> list[str]:
    return [args[i + 1] for i, a in enumerate(args[:-1]) if a == flag]


def main(argv: list[str]) -> None:
    if any(arg in ("-h", "--help") for arg in argv[:2]):
        print(__doc__)
        return
    if argv == ["models"]:
        list_models()
        return
    if len(argv) < 2:
        sys.exit(__doc__)
    if os.name != "nt":
        sys.exit("Native acceptance requires Windows. To run t3-pe on this platform, use "
                 "node ts/apps/host/scripts/run-t3-pe.ts --t3-dir <built p3 checkout>.")
    verb, run, rest = argv[0], argv[1], argv[2:]
    if verb == "sdk":
        sdk(run, rest[0], rest[1:])
        return
    if verb == "run":
        if len(rest) < 2 or rest[0] != "--":
            sys.exit("Usage: acceptance.py run <run> -- <command...>")
        state = load(run)
        cwd = Path.cwd()
        with command_record(run, rest[1:], cwd):
            sys.exit(subprocess.run(rest[1:], cwd=cwd, env=env(state)).returncode)
    if verb not in ("setup", "host", "call", "census", "teardown"):
        sys.exit(__doc__)
    root = run_dir(run)
    name = value_list(rest, "--out") if verb == "call" else []
    output = {"setup": root / "host.log", "host": root / "host.log", "teardown": root / "ev" / "teardown.json"}.get(verb)
    if name:
        output = root / "ev" / f"{name[0]}.json"
    with command_record(run, [sys.executable, str(Path(__file__).resolve()), *argv], Path.cwd(), output):
        if verb == "setup":
            setup(run, rest)
        elif verb == "host":
            if set(rest) - {"--web", "--reuse-build"}:
                sys.exit("Usage: acceptance.py host <run> [--web] [--reuse-build]")
            restart_host(run, "--web" in rest, reuse_build="--reuse-build" in rest)
        elif verb == "call":
            who, method, path = rest[:3]
            body = Path(rest[3]).read_bytes() if len(rest) > 3 and rest[3] != "--out" else None
            result = http(load(run), who, method, path, body)
            if output:
                output.write_text(json.dumps(result, indent=2), encoding="utf8")
            print(json.dumps(result, indent=2)[:4000])
        elif verb == "census":
            census(run, rest[0] if rest else "census")
        else:
            teardown(run)


if __name__ == "__main__":
    main(sys.argv[1:])

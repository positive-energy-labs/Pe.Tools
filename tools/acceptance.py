"""Native acceptance harness: dev or installed runtime, one controlled Revit on model copies.

    python tools/acceptance.py setup <run> [--installed] [--web] [--t3-dir PATH] [--host-only] [--foreground] [--year 2025|2026] [--all-addins] [--configuration CONFIG] [--snapshot | --hot-reload] [--model ALIAS|PATH[=NAME]]... [--wait-admission MINUTES]
    python tools/acceptance.py models                                   the models this machine has, by alias
    python tools/acceptance.py sdk <run> <name> <pe-revit args...>      envelope -> ev/<name>.json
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
Setup snapshots existing processes and TCP listeners. SDK actions and host calls refuse
protected targets. Use explicit SDK targets when another Revit was present at setup.
Commands append to ev/commands.jsonl with argv, cwd, local start/end, exitCode and output.
Run streams a trusted driver command in the caller's cwd with the run environment
and returns its exit code.
Use machine.py run for reservations, and the sdk and call verbs for guarded dispatch.
SDK launches that may use Revit 2026 reserve the shared desktop until teardown verifies the stop.
--wait-admission re-reads the machine every 30 s until it admits or the minutes run out, so a
drive starts when memory frees. Teardown stops only the sessions and host it already owns.
It prints and writes ev/teardown.json with observed stops, surviving recorded PIDs and
listeners, checkout status, and private home existence after cleanup. Owned browser receipts
in the isolated home supply PIDs and ports. A browser started outside that home can be
recorded in run.json under "browser" with its pid and optional port.
"""

import hashlib, json, mmap, os, re, shutil, socket, stat, subprocess, sys, tempfile, time, urllib.error, urllib.request
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path
from urllib.parse import urlsplit
import acceptance_custody as custody
from clean import writable
from workstation import WORKSPACE_INSTALL, run_command

CHECKOUT = Path(__file__).resolve().parents[1]
QUIET = getattr(subprocess, "CREATE_NO_WINDOW", 0)
# Real models, by alias: names and paths stay out of this public repo. See .private/README.md.
MODEL_CATALOG = Path("models/catalog.json")
ADDIN = "dotnet/Pe.App/Pe.App.csproj"
DEV_REVIT_YEAR = "2026"
COPIED = ["Pods", "Pages", ".agents", ".claude", ".codex", ".pea", "settings", "preferences.json", "AGENTS.md"]
LOCAL = Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData" / "Local") / "Positive Energy" / "Pe.Tools"


def run_dir(run: str) -> Path:
    return CHECKOUT / ".artifacts" / "accept" / run


def load(run: str) -> dict:
    return json.loads((run_dir(run) / "run.json").read_text(encoding="utf8"))


def save(run: str, state: dict) -> None:
    (run_dir(run) / "run.json").write_text(json.dumps(state, indent=2), encoding="utf8")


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
                # Windows CRT append seeks then writes. Serialize the append on this file.
                file.seek(0)
                msvcrt.locking(file.fileno(), msvcrt.LK_LOCK, 1)
            file.write((json.dumps(record) + "\n").encode("utf8"))


def owner_home() -> Path:
    # The user root (ADR 0035 rule 11): the Documents known folder's Pe.Tools, OneDrive when it redirects.
    docs = subprocess.run(
        ["powershell", "-NoProfile", "-Command", "[Environment]::GetFolderPath('MyDocuments')"],
        capture_output=True, text=True, check=True, creationflags=QUIET,
    ).stdout.strip()
    return Path(docs) / "Pe.Tools"


def pod_build_skip(pods: Path):
    # Old Pod build output is 1.5 GB of the 1.9 GB home and is rebuilt by the run: skip Pods/<pod>/output, obj, bin.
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
    target.chmod(target.stat().st_mode | stat.S_IWRITE)  # a read-only source is common; a later clean copy overwrites this one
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
        # A real file name would reach logs and evidence, so the copy is named by its alias.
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
    # Real project files keep them megabytes in, so search the file, not its start.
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
                        # A fresh stat: the directory's own copy of size and time lags for files still open.
                        stat = os.stat(entry.path)
                        found.append((entry.path, [stat.st_size, stat.st_mtime_ns]))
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


def env(state: dict) -> dict:
    result = dict(os.environ)
    if state.get("lane") == "installed":
        for key in ("PE_TOOLS_PRODUCT_HOME", "PE_TOOLS_SOURCE_ROOT", "PE_TOOLS_HOST_SERVICE_NAME",
                    "PE_TOOLS_FRONTEND_BASE_URL", "PE_TOOLS_HOST_BASE_URL", "PE_TOOLS_HOST_EXECUTABLE_PATH"):
            result.pop(key, None)
        result["PE_LANE"] = "installed"
    else:
        result["PE_TOOLS_PRODUCT_HOME"] = state["home"]
        # Match the host's home-owned SDK directories so controlled sessions survive the handoff.
        sdk_root = Path(state["home"]) / ".local-state" / "sdk"
        if ";" in str(sdk_root):
            raise ValueError("The isolated home path cannot contain the SDK session-root separator (;).")
        result["PE_SESSION_FILES_ROOT"] = str(sdk_root / "files")
        result["PE_SESSION_REGISTRY_ROOT"] = str(sdk_root / "registry")
    return result


def home_sdk_request(home: str, args: list[str]) -> dict:
    # Only requests carrying recent-file syntax need the shared host resolver.
    if not any(arg == "--recent" or arg.lower().startswith("recent:") for arg in args):
        return {"kind": "sdk", "args": args}
    resolver = CHECKOUT / "ts" / "apps" / "host" / "scripts" / "home-sdk-request.ts"
    result = subprocess.run(["node", str(resolver)], cwd=resolver.parent,
                            input=json.dumps({"home": home, "args": args}),
                            encoding="utf-8", capture_output=True)
    if result.returncode != 0:
        raise ValueError(result.stderr.strip() or "The isolated home could not resolve the SDK request.")
    return json.loads(result.stdout)


def sdk_verb(args: list[str]) -> tuple[str, str]:
    words = [arg for arg in args if arg not in ("--installed", "--json", "--plan", "--help", "-h")]
    family, action = (words + ["", ""])[:2]
    if family.startswith("-") or family in ("session", "doc", "update") and action.startswith("-"):
        sys.exit("Put the SDK verb and subcommand before their options so acceptance can classify custody.")
    return family, action


def may_launch(args: list[str]) -> bool:
    family, action = sdk_verb(args)
    if any(flag in args for flag in ("--plan", "--help", "-h")):
        return False
    if (family == "open" or (family, action) == ("doc", "open") and "--start" in args) and not (
            value_list(args, "--id") or value_list(args, "--pid")):
        sys.exit("Acceptance needs an explicit session start before open can launch Revit. "
                 "Start the session, then open the model with --id.")
    return (family in ("start", "hr")
            or (family, action) in (("session", "start"), ("session", "hr"), ("session", "reset"), ("update", "apply"))
            or family == "test" and "--attach" not in args)


def process_key(process: dict) -> tuple[int, str] | None:
    pid, start = process.get("pid"), process.get("processStartUtc")
    if isinstance(pid, int) and pid > 0 and isinstance(start, str) and start:
        # Both SDK and Windows use seven fractional digits. Preserve the full creation time.
        return pid, start.removesuffix("+00:00").removesuffix("Z")
    return None


def revit_identities(pids: set[int] | None = None) -> list[dict]:
    return [identity for pid in (revit_pids() if pids is None else pids)
            if (identity := custody.identity(pid)) and Path(identity["image"]).name.lower() == "revit.exe"]


def launch_record(run: str) -> Path:
    return run_dir(run) / "ev" / "launch.json"


@contextmanager
def launch_custody(run: str, name: str, args: list[str]):
    if os.name != "nt" or not may_launch(args):
        yield None
        return
    root = run_dir(run)
    path = launch_record(run)
    with custody.transition(root):
        if (root / "ev" / "teardown.json").exists():
            sys.exit("This acceptance run has ended. Set up a new run before launching Revit.")
        if not path.exists():
            path.parent.mkdir(parents=True, exist_ok=True)
            custody.publish(path, {"owned": []})
        journal = custody.read(path)
        if journal.get("pending"):
            sys.exit("An acceptance launch is unresolved. Verify its outcome through teardown before launching again.")
        journal["pending"] = {
            "answer": name,
            "requestId": next(iter(value_list(args, "--request-id")), None),
            "session": next(iter(value_list(args, "--id")), None),
            "before": revit_identities(),
            "detachable": sdk_verb(args) == ("update", "apply") or bool(value_list(args, "--deadline")),
        }
        custody.publish(path, journal)
        yield journal


def record_launch(run: str, args: list[str], journal: dict, envelope: dict, exit_code: int) -> None:
    pending = journal["pending"]
    pending["returned"] = True
    result = envelope.get("result") or {}
    pending["requestId"] = result.get("requestId") or pending["requestId"]
    session = result.get("session") or {}
    family, action = sdk_verb(args)
    effect = envelope.get("effect") or {}
    key = process_key(session_process(session))
    name = session.get("id")
    descriptor = (session.get("receipt") or {}).get("receiptPath")
    before = {process_key(row) for row in pending["before"]}
    answered = envelope.get("exitCode") == exit_code
    no_launch = answered and (exit_code == 2 or effect.get("state") == "not-sent")
    # The resolved status can describe a foreign process. Only this invocation's observed
    # SDK start and returned controlled session authorize custody of a new generation.
    observed_start = result.get("phase") == "ready" and effect.get("state") == "effect-observed" and (
        (family == "start" or (family, action) == ("session", "start")) and effect.get("name") == "session.start"
        or (family == "hr" or (family, action) in (("session", "hr"), ("session", "reset")))
        and effect.get("name") in ("session.hr", "session.reset", "reopen")
    )
    if no_launch:
        journal.pop("pending")
    elif (answered and observed_start and session.get("case") == "controlled-active"
            and name and descriptor and key and key not in before):
        journal["owned"].append({"id": name, "pid": key[0], "processStartUtc": key[1],
                                 "receiptPath": descriptor})
        journal.pop("pending")
    elif answered and (exit_code == 0 and (family == "test" or key in before)
                       # A refused hot reload launched nothing: the SDK names the Revit that was already there.
                       or result.get("phase") == "restart-required" and key in before):
        journal.pop("pending")
    custody.publish(launch_record(run), journal)


def launch_census(run: str, journal: dict, name: str) -> tuple[list[dict], set[tuple[int, str]]] | None:
    envelope = sdk(run, name, ["session", "list", "--all"])
    result = envelope.get("result") or {}
    rows = result.get("sessions")
    if not sdk_ok(envelope) or not isinstance(rows, list):
        return None
    owned_pids = {row["pid"] for row in journal["owned"]}
    pending = journal.get("pending")
    try:
        live = {key for row in revit_identities(None if pending else owned_pids) if (key := process_key(row))}
    except (OSError, subprocess.CalledProcessError):
        return None
    live_owned = [row for row in journal["owned"] if process_key(row) in live]
    live_ids = {row["id"].lower() for row in live_owned}
    live_pids = {row["pid"] for row in live_owned}
    if any(pending or row.get("id", "").lower() in live_ids for row in result.get("unreadableReceipts") or []):
        return None
    if any(pending or row.get("candidatePid") in live_pids for row in result.get("processReadErrors") or []):
        return None
    return rows, live


def launches_are_clear(run: str, journal: dict) -> bool:
    census = launch_census(run, journal, "stop-census")
    if census is None:
        return False
    rows, live = census
    if live & {process_key(row) for row in journal["owned"]}:
        return False
    pending = journal.get("pending")
    if not pending:
        return True
    if pending["detachable"] or not pending.get("returned"):
        return False
    before = {process_key(row) for row in pending["before"]}
    # Another run may start its own Revit meanwhile. The SDK names that session, so it is not this launch.
    others = [row for row in rows if pending.get("session") and row.get("id")
              and row["id"].lower() != pending["session"].lower()]
    before |= {key for row in others if (key := process_key(session_process(row)))}
    return not live - before and not any(
        row.get("case") == "controlled-pending" and process_key(session_process(row)) not in before
        for row in rows if row not in others
    )


def sdk_argv(command: list[str], args: list[str]) -> list[str]:
    return [*command, *args, *([] if "--json" in args else ["--json"])]


def sdk(run: str, name: str, args: list[str]) -> dict:
    state = load(run)
    out = run_dir(run) / "ev"
    installed = state.get("lane") == "installed"
    # The shim consumes its leading lane flag; a later --installed belongs to the SDK verb.
    command = ([state["installation"]["sdk"], "--installed"] if installed
               else ["dotnet", "tool", "run", "pe-revit", "--"])
    argv = sdk_argv(command, args)
    cwd = Path(state["installation"]["root"] if installed else state.get("checkout", CHECKOUT))
    with command_record(run, argv, cwd) as record:
        if not installed:
            request = home_sdk_request(state["home"], args)
            if request["kind"] == "local":
                output = out / f"{name}.json"
                output.write_text(json.dumps(request["value"]), encoding="utf-8")
                record.update(output=str(output), source="isolated-home")
                return request["value"]
            args = request["args"]
            argv = sdk_argv(command, args)
            record["argv"] = argv
        guard_sdk(run, name, state, args)
        with launch_custody(run, name, args) as launch:
            result = subprocess.run(argv, cwd=cwd, env=env(state), capture_output=True)
            record["exitCode"] = result.returncode
            stdout = out / f"{name}.json"
            stdout.write_bytes(result.stdout)
            record["output"] = str(stdout)
            (out / f"{name}.stderr").write_bytes(result.stderr)
            try:
                envelope = json.loads(result.stdout)
            except json.JSONDecodeError:
                log(run, f"sdk {name}: exit {result.returncode}, no envelope (see ev/{name}.stderr)")
                if launch is not None:
                    record_launch(run, args, launch, {}, result.returncode)
                return {}
            if installed and result.returncode == 0:
                context = envelope.get("command") or {}
                if (context.get("commandRule") != "installed-executable"
                        or not same_path(context.get("commandRoot"), state["installation"]["root"])
                        or (envelope.get("binary") or {}).get("origin") != "installed-global"):
                    raise RuntimeError(f"SDK {name} did not answer from the installed resolver; see its saved envelope")
            codes = [d.get("code") for d in envelope.get("diagnostics") or []]
            log(run, f"sdk {name}: exit {result.returncode} state={(envelope.get('result') or {}).get('state')} {codes}")
            if launch is not None:
                record_launch(run, args, launch, envelope, result.returncode)
            record_revit(run, state, envelope)
            return envelope


def refuse_owner(state: dict, pid: int | None = None, port: int | None = None) -> None:
    sockets = state.get("listenersBefore", [])
    if pid is not None and (pid in state.get("revitBefore", [])
                            or any(pid == p["ProcessId"] for p in state.get("processesBefore", []))
                            or any(pid == row["pid"] for row in sockets)):
        sys.exit(f"Refusing to target owner process {pid} present before setup")
    if port is not None and any(port == row["port"] for row in sockets):
        sys.exit(f"Refusing to target owner port {port} listening before setup")


def session_process(row: dict) -> dict:
    # Active, launched-pending, and journal-failed observations carry the process in different arms.
    return (row.get("process") or (row.get("attempt") or {}).get("process")
            or (row.get("failure") or {}).get("process") or {})


def session_pid(row: dict) -> int | None:
    return session_process(row).get("pid")


def guard_sdk(run: str, name: str, state: dict, args: list[str]) -> None:
    # The SDK owns target resolution and process identity. Use its census for a named target.
    family, action = sdk_verb(args)
    if "update" in args and "apply" in args and "--plan" not in args:
        if state.get("processesBefore") or state.get("revitBefore"):
            sys.exit("Refusing SDK update apply while this run protects pre-existing owner processes")
    if "-h" in args or "--help" in args:
        return
    if ((family, action) in (("session", "list"), ("session", "logs"), ("op", "list"))
            or family == "test" and "--attach" not in args
            or "--plan" in args and (family == "start" or (family, action) == ("session", "start"))):
        return
    if family not in ("session", "doc", "op", "test", "start", "stop", "hr", "open") and not family.startswith("-"):
        return
    pids = value_list(args, "--pid")
    for pid in pids:
        if pid.isdecimal():
            refuse_owner(state, pid=int(pid))
    if not state.get("revitBefore"):
        return
    if (family, action) in (("op", "cancel"), ("op", "wait")):
        sys.exit(f"Refusing SDK op {action}: its request ID may target the owner's Revit")
    if pids and pids[-1].isdecimal():
        return
    ids = value_list(args, "--id")
    if not ids or (family, action) == ("op", "result"):
        sys.exit(f"Refusing SDK {family} {action}: select a target away from the owner's Revit")
    observed = sdk(run, f"{name}-guard", ["session", "list", "--id", ids[-1]])
    census = observed.get("result") or {}
    for row in census.get("sessions", []):
        refuse_owner(state, pid=session_pid(row))
    missing = any(d.get("code") == "session.no-match" for d in observed.get("diagnostics") or [])
    if (not (sdk_ok(observed) or missing) or census.get("unreadableReceipts") or census.get("processReadErrors")):
        sys.exit(f"Refusing SDK {family} {action}: cannot verify session {ids[-1]} against the owner snapshot")


def record_revit(run: str, state: dict, envelope: dict) -> None:
    result = envelope.get("result") or {}
    resolved = envelope.get("resolved") or {}
    rows = result.get("sessions") or ([result["session"]] if result.get("session") else [])
    targets = [(resolved.get("id"), resolved.get("pid")),
               *((row.get("id"), session_pid(row)) for row in rows)]
    owned = {name.lower() for name in state.get("sessions", [])}
    found = {pid for name, pid in targets if pid and name and name.lower() in owned} - set(state.get("revitBefore", []))
    if found - set(state.get("revitPids", [])):
        current = load(run)
        current["revitPids"] = sorted(found | set(current.get("revitPids", [])))
        save(run, current)


def service(state: dict) -> dict | None:
    installed = state.get("lane") == "installed"
    folder = (Path(state["installation"]["root"]) if installed
              else Path(state["home"]) / ".local-state") / "state" / "service"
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


def installed_identity() -> dict:
    manifest = LOCAL / "product.payloads.json"
    data = json.loads(manifest.read_text(encoding="utf8"))
    if data.get("product") != "Pe.Tools" or data.get("vendor") != "Positive Energy":
        raise RuntimeError(f"Unexpected installed manifest: {manifest}")
    payloads = data["payloads"]
    cli = next(p for p in payloads if p["type"] == "Cli" and p["name"] == "pe-revit")
    host = next(p for p in payloads if p["type"] == "VersionedApp" and p["name"] == "host")
    pea = next(p for p in payloads if p["type"] == "VersionedApp" and p["name"] == "pea")
    paths = {"manifest": manifest, "sdk": LOCAL / "shims" / (cli["name"] + ".exe"),
             "host": LOCAL / "bin" / host["name"] / host["entry"],
             "pea": LOCAL / "bin" / pea["name"] / pea["entry"]}
    for path in paths.values():
        if not path.is_file() or not path.resolve().is_relative_to(LOCAL.resolve()):
            raise RuntimeError(f"Missing or noncanonical installed payload: {path}")
    return {"root": str(LOCAL), "version": data.get("version"),
            **{name: str(path) for name, path in paths.items()},
            "sha256": {name: hashlib.sha256(path.read_bytes()).hexdigest() for name, path in paths.items()}}


def sdk_ok(envelope: dict) -> bool:
    return envelope.get("exitCode") == 0


def setup_installed(run: str, state: dict, args: list[str]) -> None:
    # Installed machine state belongs to the canonical MSI root; content uses the user root.
    # PE_TOOLS_PRODUCT_HOME would move that root and is deliberately absent in this lane.
    log(run, f"installed {state['installation']['version']}: actual home {state['home']}; writes will be recorded")
    prior_host = state["serviceBefore"] or {}
    refuse_owner(state, prior_host.get("pid"), prior_host.get("port"))
    before = sdk(run, "sessions-before", ["session", "list", "--all"])
    if not sdk_ok(before):
        sys.exit("Installed SDK census failed; no session was started")
    session = f"acc-{run}"
    prior = before.get("result") or {}
    if prior.get("processReadErrors"):
        sys.exit("Installed process census is incomplete; no session was started")
    if any(row.get("id", "").lower() == session.lower()
           for row in [*prior.get("sessions", []), *prior.get("unreadableReceipts", [])]):
        sys.exit(f"Session {session} already exists; choose a new run name")
    window = [] if "--foreground" in args else ["--background"]
    start = ["session", "start", "--installed", "--id", session, "--year", "2025", *window]
    plan = sdk(run, "session-start-plan", [*start, "--plan"])
    result = plan.get("result") or {}
    if (not sdk_ok(plan) or result.get("phase") != "planned"
            or (result.get("shape") or {}).get("payload") != "installed"):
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
        host.terminate()  # Only our launcher handle, never a PID discovered from a competing service.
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
    save(run, state)  # Retain custody even if startup times out after acquiring the session.
    started = sdk(run, "session-start", start)
    if not sdk_ok(started):
        sys.exit("Installed start failed; inspect session-start receipt and run census/teardown")
    resolved = started.get("resolved") or {}
    if resolved.get("payload") != "installed" or not same_path(resolved.get("installedRoot"), state["installation"]["root"]):
        sys.exit("SDK start identity differs from installed root; inspect receipt before further work")
    for i, doc in enumerate(state["docs"]):
        opened = sdk(run, f"doc-open-{i}", ["doc", "open", doc, "--id", session, "--links", "allow",
                                           *detach(doc),
                                           *(["--window", "headless"] if window else [])])
        if not sdk_ok(opened):
            sys.exit(f"Opening model copy {i} failed; inspect its receipt before continuing")
    census(run, "setup")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None  # The service file only authorizes requests to its own endpoint.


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
        headers["x-pe-context"] = Path(svc["file"]).with_suffix(".context").read_text().strip()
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
    # Point-in-time check only, not a reservation or memory cap over persistent SDK services.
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


def build_source_digest() -> str:
    paths = ("ts", "dotnet", "Directory.Build.props", "global.json", ":!dotnet/*Tests/*")
    digest = hashlib.sha256()
    digest.update(git("rev-parse", "HEAD").encode("utf-8"))
    digest.update(b"\0diff\0")
    digest.update(git("diff", "HEAD", "--", *paths).encode("utf-8"))
    digest.update(b"\0untracked\0")
    for rel in sorted(git("ls-files", "--others", "--exclude-standard", "--", *paths).splitlines()):
        file = CHECKOUT / rel
        if file.is_file():
            digest.update(rel.encode("utf-8"))
            digest.update(b"\0")
            digest.update(sha256_file(file).encode("utf-8"))
            digest.update(b"\0")
    return digest.hexdigest()


def build_host(web: bool, t3_dir, *, reuse: bool = False, forbid_fresh_web: str | None = None) -> None:
    receipt = CHECKOUT / ".artifacts" / "accept" / "host-build.json"
    t3_dir_key = str(t3_dir or os.environ.get("T3CODE_PE_DIR") or "")
    paths = ["packages/ui/dist/pe-ui.css", "packages/ui/dist/pe-ui.js"]
    if web:
        paths.extend(["apps/host/dist/pe-plugin.mjs", "apps/web/dist/client/pe-web-build.json"])

    def fingerprints() -> dict[str, str]:
        return {path: sha256_file(file) for path in paths if (file := CHECKOUT / "ts" / path).is_file()}

    if reuse and receipt.is_file() and (CHECKOUT / "ts" / "node_modules").is_dir():
        commit = git("rev-parse", "HEAD")
        source_digest = build_source_digest()
        try:
            cached = json.loads(receipt.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            cached = {}
        built = fingerprints()
        cached_assets = cached.get("assets") if isinstance(cached, dict) else None
        if (isinstance(cached, dict) and isinstance(cached_assets, dict)
                and cached.get("commit") == commit
                and cached.get("sourceDigest") == source_digest
                and cached.get("t3Dir") == t3_dir_key
                and (not web or bool(cached.get("web")))
                and len(built) == len(paths)
                and all(cached_assets.get(path) == digest for path, digest in built.items())):
            print(f"Reusing the acceptance Host build at {commit[:9]}", flush=True)
            return
    if web and forbid_fresh_web:
        sys.exit(forbid_fresh_web)
    # A pinned checkout can still have workspace links from the previous tip.
    code = run_command(*WORKSPACE_INSTALL, cwd=CHECKOUT / "ts")
    if code:
        sys.exit(f"Frozen workspace install failed with exit {code}; setup did not acquire resources.")
    commit = git("rev-parse", "HEAD")
    source_digest = build_source_digest()
    identity = {"commit": commit, "sourceDigest": source_digest, "web": web, "t3Dir": t3_dir_key}
    receipt.unlink(missing_ok=True)
    # Source launches bypass the package build that normally refreshes these ignored projections.
    if run_command("node", "packages/host-contracts/scripts/ops-catalog-hash.ts", cwd=CHECKOUT / "ts"):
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
    built = fingerprints()
    if len(built) == len(paths) and build_source_digest() == source_digest:
        receipt.parent.mkdir(parents=True, exist_ok=True)
        pending = receipt.with_suffix(f".{os.getpid()}.tmp")
        pending.write_text(json.dumps(identity | {"assets": built}), encoding="utf-8")
        pending.replace(receipt)


def host_command(state: dict) -> list[str]:
    # Two Hosts of one checkout can run at once, so T3's own state stays with the run too.
    return ["node", str(CHECKOUT / "ts" / "apps" / "host" / "scripts" / "run-t3-pe.ts"),
            *(["--t3-dir", state["t3Dir"]] if state.get("t3Dir") else []),
            "--base-dir", str(Path(state["home"]).parent / "t3"),
            *(["--port", str(state["t3Port"])] if state.get("t3Port") else ["--no-web"])]


def start_host_process(run: str, state: dict) -> subprocess.Popen:
    with (run_dir(run) / "host.log").open("ab") as host_log:
        process = subprocess.Popen(
            host_command(state), cwd=CHECKOUT / "ts" / "apps" / "host", env=env(state) | {"PE_LANE": "dev"},
            stdout=host_log, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
            # CREATE_NO_WINDOW, never DETACHED_PROCESS: a detached vp has no console, so every console
            # child it starts gets a new visible window that steals the user's focus. A hidden console
            # is inherited by the whole tree, and Popen takes no job, so the host still outlives us.
            creationflags=QUIET | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0),
        )
    state["host"] = {"launcher": process.pid}
    save(run, state)
    return process


def launch_host(run: str, state: dict) -> None:
    process = start_host_process(run, state)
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
    """Replace this run's Host and keep its Revit, home and web port. `web` makes a Host that served no pages serve them. Revit and the Host find each other again
    through that home: Revit reads the service file on every call, and the Host reads the SDK's session registry."""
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
        Path(stale["file"]).unlink()  # or the wait for the new Host would adopt the old one's file
    state["host"] = None
    if web and not state.get("t3Port"):
        state["t3Port"] = free_port()
    launch_host(run, state)


def setup(run: str, args: list[str]) -> None:
    wait = value_list(args, "--wait-admission")
    # A host-only drive starts no Revit, so it takes the host+web+Chrome floor (owner, 2026-11-20: "more like 8, maybe 6"), not the cold-drive floor.
    kind = "browser" if "--host-only" in args else "revit-drive"
    require_setup_admission(kind, float(wait[0]) if wait else 0)  # Includes the host-timeout resume path, before discovery or acquisition.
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
    if not host_only and not (run_dir(run) / "run.json").exists():  # a resumed setup copied its models already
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
        build_host(web, t3_dir, reuse="--reuse-build" in args)
    models = [] if host_only else pick_models(args, "2025" if installed else year)
    existing_listeners = listeners()
    listener_pids = {row["pid"] for row in existing_listeners}
    owner_processes = [{"ProcessId": p["ProcessId"], "Name": p["Name"]} for p in processes()
                       if p["ProcessId"] in listener_pids or is_revit(p) or (p.get("Name") or "").lower() == "pe.host.exe"]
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
        target_hash = sha256_file(target)  # the written bytes, read back: the copy proof stays independent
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
        "commit": git("rev-parse", "HEAD"), "revitBefore": [p["ProcessId"] for p in owner_processes if is_revit(p)],
        "processesBefore": owner_processes, "listenersBefore": existing_listeners,
    }
    if installed:
        state["serviceBefore"] = service(state)
        state["unrelatedServicesBefore"] = owner_files([str(LOCAL / "state" / "service")])
    if web:
        state["t3Port"] = free_port()
    state["t3Dir"] = str(t3_dir) if t3_dir else None
    if not installed and not host_only:
        state["devYear"] = year
        state["snapshot"] = snapshot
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

    host_process: list[subprocess.Popen] = []
    host_adopted = False

    def start_host_after_plan(current_state: dict) -> None:
        host_process.append(start_host_process(run, current_state))

    def adopt_started_host(patience: int = 180) -> None:
        nonlocal host_adopted
        if host_process:
            host_adopted = True
            process = host_process[0]
            adopt_host(run, load(run), process.pid, lambda: process.poll() is None, patience=patience)

    try:
        dev_session(run, state, args, on_planned=start_host_after_plan, before_census=adopt_started_host)
    except BaseException:
        if host_process and not host_adopted:
            try:
                adopt_started_host(patience=60)
            except BaseException:
                pass
        raise


def adopt_host(run: str, state: dict, launcher: int, launcher_alive, patience: int = 180) -> None:
    """Record the launcher, wait for the host's service file and the T3 frontend when requested.
    On timeout with the launcher alive, exit leaving run.json resumable: `setup <run>` again adopts it."""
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
    save(run, state)  # teardown owns the host even if T3 is still starting
    if t3_port:
        if svc["port"] != t3_port:
            sys.exit("The single-server service receipt does not match the T3 listener port")
        # The Pe service receipt can arrive before T3 finishes startup and starts serving its SPA.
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


def dev_session(run: str, state: dict, args: list[str], *, on_planned=None, before_census=None) -> None:
    docs = state["docs"]
    session = f"acc-{run}"
    window = [] if "--foreground" in args else ["--background"]
    all_addins = "--all-addins" in args
    private_addins = not all_addins
    configs = value_list(args, "--configuration")
    configuration = configs[0].strip() if configs else state.get("configuration")
    if "--hot-reload" in args:
        snapshot = False
    elif "--snapshot" in args:
        snapshot = True
    else:
        snapshot = state.get("snapshot", True)
    expected_reload = "none" if (snapshot or (configuration and not configuration.lower().startswith("debug"))) else "hot"
    # Revit 2026 is the SDK's proven year for private startup.
    start = ["session", "start", "--id", session, "--year", state.get("devYear", DEV_REVIT_YEAR),
             "--project", ADDIN,  # without it the SDK reads every project in the checkout, twice
             *(["--configuration", configuration] if configuration else []),
             *(["--snapshot"] if snapshot else []),
             *(["--all-addins"] if all_addins else []), *window]
    plan = sdk(run, "session-start-plan", [*start, "--plan"])
    result = plan.get("result") or {}
    if not sdk_ok(plan) or result.get("phase") != "planned" or (result.get("shape") or {}).get("quarantine") is not private_addins:
        detail = "; ".join(
            f"{d.get('code')}: {d.get('detail')}" if d.get("code") else str(d.get("detail"))
            for d in (plan.get("diagnostics") or []) if d.get("detail")
        )
        suffix = f": {detail}" if detail else ""
        sys.exit(f"The start plan must confirm the requested add-ins policy before launch{suffix}")
    planned_reload = (result.get("shape") or {}).get("reload")
    if planned_reload is not None and planned_reload != expected_reload:
        sys.exit(f"The start plan must confirm reload mode {expected_reload!r} before launch (got {planned_reload!r})")
    if configuration:
        planned_config = result.get("configuration")
        if not isinstance(planned_config, str) or planned_config.lower() != configuration.lower():
            sys.exit(f"The start plan must confirm requested configuration {configuration} before launch")
    if on_planned is not None:
        on_planned(state)
    state["sessions"].append(session)
    save(run, state)
    started = sdk(run, "session-start", start)
    result = started.get("result") or {}
    session_row = result.get("session") or {}
    if not sdk_ok(started) or session_row.get("case") != "controlled-active":
        sys.exit("Start did not establish a controlled-active session; inspect receipts and use acceptance teardown")
    if (session_row.get("shape") or {}).get("quarantine") is not private_addins:
        sys.exit("The session did not start with the requested add-ins policy; use acceptance teardown")
    actual_reload = (session_row.get("shape") or {}).get("reload")
    if actual_reload is not None and actual_reload != expected_reload:
        sys.exit(f"The session did not start with reload mode {expected_reload!r} (got {actual_reload!r}); use acceptance teardown")
    if configuration:
        actual_config = (session_row.get("receipt") or {}).get("configuration")
        if not isinstance(actual_config, str) or actual_config.lower() != configuration.lower():
            sys.exit(f"The session did not start with requested configuration {configuration}; use acceptance teardown")
    for i, doc in enumerate(docs):
        # Copied models keep their link paths; a link that did not travel stays unloaded.
        label = f"doc-open-{i}"
        opened = open_dev_model(run, label, state, doc, session,
                                ["--window", "headless"] if window else [])
        if not sdk_ok(opened):
            sys.exit(f"Model open failed; inspect {label} receipts and use acceptance teardown")
    if before_census is not None:
        before_census()
    census(run, "setup")


def open_dev_model(run, label, state, doc, session, extra=()):
    year = state.get("devYear", DEV_REVIT_YEAR)
    argv = ["doc", "open", doc, "--id", session, "--year", year, "--links", "allow",
            *detach(doc), *extra]
    return sdk(run, label, argv)


def census(run: str, label: str = "census") -> None:
    state = load(run)
    for session in state["sessions"]:
        sdk(run, f"{label}-session-{session}", ["session", "list", "--id", session])
        sdk(run, f"{label}-docs-{session}", ["doc", "list", "--id", session])
        sdk(run, f"{label}-dialogs-{session}", ["session", "dialogs", "--id", session])
    diff = owner_diff(state)
    (run_dir(run) / "ev" / f"{label}-owner-diff.json").write_text(json.dumps(diff, indent=2), encoding="utf8")
    svc = service(state)
    if state.get("lane") == "installed":
        before = state["unrelatedServicesBefore"]
        after = owner_files([str(LOCAL / "state" / "service")])
        own_service = str(LOCAL / "state" / "service" / "host")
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
    with custody.transition(root):
        terminal = root / "ev" / "teardown.json"
        if terminal.is_file():
            print(json.dumps(custody.read(terminal)))
            return
        teardown_owned(run)


def teardown_owned(run: str) -> None:
    state = load(run)
    root = run_dir(run)
    path = launch_record(run)
    if not path.is_file() and state["sessions"]:
        sys.exit("This run has no launch identity record. Use the original acceptance checkout to finish teardown.")
    journal = custody.read(path) if path.is_file() else {"owned": []}
    custody_clear = not (journal["owned"] or journal.get("pending"))
    sessions_stopped = []
    browser_pids, browser_ports = set(), set()
    try:
        if not custody_clear:
            census_before = launch_census(run, journal, "before-stop-census")
            if census_before is None:
                sys.exit("Could not verify acceptance launch identities. The home is preserved.")
            rows, live = census_before
            owned = {(row["id"].lower(), process_key(row), row["receiptPath"]) for row in journal["owned"]}
            targets = [
                (row["id"], descriptor)
                for row in rows
                if (key := process_key(session_process(row))) in live
                and (descriptor := (row.get("receipt") or {}).get("receiptPath"))
                and (row.get("id", "").lower(), key, descriptor) in owned
            ]
        else:
            targets = []
        for session, descriptor in targets:
            stopped = sdk(run, f"teardown-stop-{session}", ["session", "stop", "--id", session, "--unsaved",
                                                          *(["keep"] if state.get("lane") == "installed"
                                                            # On model copies, a Revit that will not close is ended.
                                                            else ["discard", "--force"]),
                                                          "--expect-session", descriptor])
            result = stopped.get("result") or {}
            if (sdk_ok(stopped) and result.get("phase") == "stopped"
                    and result.get("id", "").lower() == session.lower()):
                sessions_stopped.append(session)
            elif state.get("lane") == "installed":
                census(run, "teardown-refused")
                sys.exit("Owned installed session did not stop; host preserved; inspect receipt")
        if not custody_clear:
            custody_clear = launches_are_clear(run, journal)
            if not custody_clear:
                sys.exit("The SDK could not confirm all acceptance Revit sessions stopped. The home is preserved.")
        browser_pids, browser_ports = browser_targets(state)
        svc = service(state)
        # A Host that already died (its driver dropped mid-run) leaves its service file behind; there is nothing to shut
        # down, and posting to its closed port used to crash teardown after a clean receipt (DRV-3).
        if (svc and state["host"] and state["host"].get("owned", True)
                and svc["pid"] == state["host"].get("pid")  # absent while a timed-out launcher is unadopted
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
                # Owned browsers and --web Vite children close asynchronously after
                # browser.close() / host shutdown; wait up to 30 s (matching host
                # shutdown) so fast runs do not race teardown_receipt while genuinely leaked
                # processes still fail past the bound.
                checkout = Path(state.get("checkout", CHECKOUT))
                host_info = state.get("host") or {}
                tracked_pids = browser_pids | {host_info.get("launcher"), host_info.get("pid")} - {None}
                deadline = time.time() + 30
                while time.time() < deadline:
                    active = processes()
                    live = {p["ProcessId"] for p in active}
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
    pids = set(state.get("revitPids", [])) | browser_pids | {host.get("launcher"), host.get("pid")}
    web_port = urlsplit(state["web"]).port if isinstance(state.get("web"), str) else None
    ports = browser_ports | {host.get("port"), web_port}
    active = processes()
    live_pids = {p["ProcessId"] for p in active}
    residue_rows = checkout_residue(active, checkout)
    if residue_rows:
        for row in residue_rows:
            log(run, f"teardown residue pid={row['ProcessId']} name={row.get('Name')} cmd={row.get('CommandLine')}")
    receipt = {"run": run, "lane": state.get("lane"), "commit": state.get("commit"),
               "sessionsStopped": sessions_stopped, "hostPid": host.get("pid"),
               "hostAlive": host.get("pid") in live_pids,
               "residue": [p["ProcessId"] for p in residue_rows],
               "livePids": sorted(live_pids & pids),
               "listeners": [row for row in listeners() if row["pid"] in pids or row["port"] in ports],
               "gitStatus": git("status", "--porcelain", cwd=checkout),
               "privateHomeExists": state.get("lane") != "installed" and Path(state["home"]).exists(),
               "sourceModelsUnchanged": all(sha256_file(Path(m["source"])) == m["sourceSha256"]
                                            for m in state.get("modelCopies", []))}
    (run_dir(run) / "ev").mkdir(parents=True, exist_ok=True)
    (run_dir(run) / "ev" / "teardown.json").write_text(json.dumps(receipt, indent=2), encoding="utf8")
    print(json.dumps(receipt))


def clean_home(state: dict) -> None:
    if state.get("lane") != "installed" and os.environ.get("PE_ACCEPT_KEEP_HOME") != "1":
        # Only remove the system-temp container created by setup, never an arbitrary saved home.
        home = Path(state["home"]).resolve()
        container = home.parent
        if (home.name == "Pe.Tools" and container.name.startswith("pe-accept-")
                and container.parent == Path(tempfile.gettempdir()).resolve()):
            target = str(container)
            if os.name == "nt" and not target.startswith("\\\\?\\"):
                # Recording history can exceed MAX_PATH; container is already resolved and guarded.
                target = "\\\\?\\UNC\\" + target[2:] if target.startswith("\\\\") else "\\\\?\\" + target
            for attempt in range(5):
                try:
                    return shutil.rmtree(target, onexc=writable)
                except OSError:
                    # Windows can hold a stopped Revit's journal folder for a few seconds.
                    if not container.exists():
                        return
                    if attempt == 4:
                        raise
                    time.sleep(2)


def powershell_rows(query: str) -> list[dict]:
    out = subprocess.run(
        ["powershell", "-NoProfile", "-Command",
         "[Console]::OutputEncoding = [Text.Encoding]::UTF8; $ErrorActionPreference = 'Stop'; "
         f"ConvertTo-Json -Compress -InputObject @({query})"],
        capture_output=True, encoding="utf8", check=True, creationflags=QUIET,
    ).stdout
    return json.loads(out)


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
    rows = powershell_rows("Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine")
    return [p for p in rows if p["ProcessId"] != os.getpid()]


def listeners() -> list[dict]:
    rows = powershell_rows("Get-NetTCPConnection | Where-Object State -eq Listen | "
                           "Select-Object LocalAddress,LocalPort,OwningProcess")
    return [{"pid": row["OwningProcess"], "address": row["LocalAddress"], "port": row["LocalPort"]} for row in rows]


def is_revit(p: dict) -> bool:
    return (p.get("Name") or "").lower() == "revit.exe"


def revit_pids() -> list[int]:
    return [p["ProcessId"] for p in processes() if is_revit(p)]


def pid_alive(pid: int) -> bool:
    return any(p["ProcessId"] == pid for p in processes())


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

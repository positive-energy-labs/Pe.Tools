"""Shared custody and contract checks for the SDK unwind journeys."""

import argparse
import json
import os
import subprocess
import sys
import uuid
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from time import monotonic_ns
from urllib.request import ProxyHandler, build_opener, urlopen

CHECKOUT = Path(__file__).resolve().parents[3]
EFFECTS = {"not-sent", "sent-effect-unknown", "effect-observed"}


def read_json(path):
    return json.loads(Path(path).read_text(encoding="utf-8-sig"))


def require(condition, message):
    if not condition:
        raise AssertionError(message)


def effect(body, expected=None):
    # K1 fixes the vocabulary. W1 will confirm the envelope field layout.
    observed = body["effect"]
    kind = observed["kind"]
    require(kind in EFFECTS, f"Unknown effect {observed}")
    require(expected is None or kind == expected, f"Expected {expected}, received {observed}")
    require(kind != "effect-observed" or observed.get("name"), "An observed effect must be named")
    return kind


def matching_docs(envelope, path):
    require(envelope["exitCode"] == 0 and envelope["result"]["state"] == "ok", "Document census failed")
    expected = Path(path).as_posix().casefold()
    return [
        row for row in envelope["result"]["documents"]
        if row.get("path") and Path(row["path"]).as_posix().casefold() == expected
    ]


@contextmanager
def fixture_host(responses):
    """Replay documented contract examples over loopback for writer feedback."""
    unused = dict(responses)

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            key = self.path.removeprefix("/")
            if key not in unused:
                self.send_error(404)
                return
            payload = json.dumps(unused.pop(key)).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, *_):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as host:
        thread = Thread(target=host.serve_forever, daemon=True)
        thread.start()
        try:
            def observe(name):
                with urlopen(f"http://127.0.0.1:{host.server_port}/{name}", timeout=5) as reply:
                    return json.load(reply)

            yield observe
            require(not unused, f"Fixture observations were not checked: {sorted(unused)}")
        finally:
            host.shutdown()
            thread.join()


def journey(check, fixture, native, configure):
    parser = argparse.ArgumentParser(description=sys.modules["__main__"].__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--fixture", action="store_true", help="Check loopback contract examples")
    mode.add_argument("--evidence", type=Path, help="Check saved observations without running effects")
    configure(parser)
    args = parser.parse_args()
    if args.fixture:
        with fixture_host(fixture) as observe:
            check(observe)
        print("FIXTURE: assertions passed")
    elif args.evidence:
        check(lambda name: read_json(args.evidence / f"{name}.json"))
        print("EVIDENCE: assertions passed")
    else:
        native(args, check)


def load_acceptance():
    sys.path.insert(0, str(CHECKOUT / "tools"))
    import acceptance

    return acceptance


def acceptance_state(accept, run):
    require(run and Path(run).name == run, "Supply one acceptance run name")
    state = accept.load(run)
    require(Path(state["checkout"]).resolve() == CHECKOUT, "Custody belongs to another checkout")
    require(state["commit"] == accept.git("rev-parse", "HEAD"), "Checkout moved")
    require(not accept.git("status", "--porcelain"), "Checkout is dirty")
    require(state["lane"] == "dev" and state["productHomeIsolated"], "Use isolated dev custody")
    return state


class OwnedDrive:
    """Use a named acceptance run and let the harness enforce SDK and process custody."""

    def __init__(self, run, label, *, pea=False, quarantine=False):
        self.accept = load_acceptance()
        self.run = run
        self.state = acceptance_state(self.accept, run)
        self.ev = self.accept.run_dir(run) / "ev"
        (self.session,) = self.state["sessions"]
        require(self.session == f"acc-{run}", "Use the session created for this run")
        self.host = self.state["host"]
        self.token = os.environ.get("PE_SDK_UNWIND_PEA_CONTEXT") if pea else None
        require(not pea or self.token, "Supply the isolated host's Pea context for this journey")
        census = self.sdk(f"{label}-custody", "session", "list")
        (row,) = census["result"]["sessions"]
        require(census["exitCode"] == 0 and row["id"] == self.session
                and row["case"] == "controlled-active", "Session is outside controlled custody")
        plan = read_json(self.ev / "session-start-plan.json")
        require(plan["exitCode"] == 0 and plan["result"]["phase"] == "planned"
                and plan["result"]["shape"]["quarantine"] is quarantine
                and row["shape"]["quarantine"] is quarantine,
                "The acceptance plan and controlled session must match the witness add-in policy")
        require(not quarantine or row["year"] == 2026, "Use the admitted private Revit 2026 session")
        self.process = row["process"]
        self.accept.refuse_owner(self.state, self.process["pid"])

    def sdk(self, name, *args):
        return self.accept.sdk(self.run, name, [*args, "--id", self.session])

    def stage_model(self, seed, name):
        source = next(Path(row["copy"]) for row in self.state["modelCopies"] if Path(row["copy"]).name == seed)
        require(source.is_file() and source.resolve().is_relative_to((self.ev.parent / "docs").resolve()),
                "Use one of the acceptance harness's copies as the seed")
        target = source.with_name(name)
        require(not target.exists() and not target.is_symlink(), f"Use a fresh run; {target} already exists")
        before = self.accept.copy_hashed(source, target)
        after = self.accept.sha256_file(target)
        require(before == after, "Staged copy does not match the seed")
        state = self.accept.load(self.run)
        state["modelCopies"].append({"source": str(source), "copy": str(target),
                                     "sourceSha256": before, "copySha256": after})
        self.accept.save(self.run, state)
        self.state = state
        return str(target)

    def save(self, name, value):
        (self.ev / f"{name}.json").write_text(json.dumps(value, indent=2), encoding="utf8")
        return value

    def verify(self, check):
        check(lambda name: read_json(self.ev / f"{name}.json"))
        print(f"OBSERVED: assertions passed at {self.state['commit']}")

    def health(self):
        pid, port = self.host["pid"], self.host["port"]
        require(type(port) is int and 0 < port <= 65535, "Invalid acceptance host port")
        self.accept.refuse_owner(self.state, pid, port)
        url = f"http://127.0.0.1:{port}"
        opener = build_opener(ProxyHandler({}), self.accept.NoRedirect())
        with opener.open(url + "/host/status", timeout=5) as reply:
            require(reply.status == 200, "Pea host did not answer its health route")
            status = json.load(reply)
        require(status["processId"] == pid and status["lane"] == "dev"
                and Path(status["sourceRoot"]).resolve() == CHECKOUT and status["runtimeIdentity"],
                "Public health does not identify the owned dev host")
        return status

    def pea(self, name, key, body, *, watchdog_ms=None):
        self.health()
        self.save(f"{name}-request", body)
        argv = ["node", "--import", "jiti/register", "apps/pea/src/main.ts", "host", "call", "--json",
                "--host", f"http://127.0.0.1:{self.host['port']}", "--key", key, "--action-id",
                str(uuid.uuid4()), "--request-file", str(self.ev / f"{name}-request.json")]
        env = self.accept.env(self.state)
        env.pop("PE_CONTEXT", None)
        env.pop("PE_TOOLS_HOST_BASE_URL", None)
        if self.token:
            env["PE_CONTEXT"] = self.token
        output = self.ev / f"{name}.json"
        with self.accept.command_record(self.run, argv, CHECKOUT / "ts", output) as record:
            started = monotonic_ns()
            expired = False
            try:
                reply = subprocess.run(argv, env=env, cwd=CHECKOUT / "ts", capture_output=True,
                                       timeout=None if watchdog_ms is None else watchdog_ms / 1000)
            except subprocess.TimeoutExpired as error:
                expired = True
                output.write_bytes(error.stdout or b"")
                (self.ev / f"{name}.stderr").write_bytes(error.stderr or b"")
                raise AssertionError(f"{name}: Pea did not answer within {watchdog_ms} ms") from error
            finally:
                if watchdog_ms is not None:
                    self.save(f"{name}-elapsed", {"elapsedMs": (monotonic_ns() - started) / 1_000_000,
                                                  "watchdogExpired": expired})
            record["exitCode"] = reply.returncode
            output.write_bytes(reply.stdout)
            (self.ev / f"{name}.stderr").write_bytes(reply.stderr)
        return read_json(output)

    def open(self, name, path, *, watchdog_ms=None, **options):
        return self.pea(name, "instances.open", {
            "source": path, "links": "allow", "into": {"session": {"id": self.session}}, **options,
        }, watchdog_ms=watchdog_ms)

    def close(self, name, row):
        process = {key: self.process[key] for key in ("pid", "processStartUtc", "executable")}
        return self.pea(name, "instances.close", {
            "session": {"selection": {"id": self.session}, "process": process},
            "document": {"key": row["key"], "fence": row["fence"]}, "unsaved": "keep",
        })


def pea_result(reply, key, *, caller=None):
    receipt = reply["result"]["receipt"]
    require(reply["kind"] == "executed" and receipt["key"] == key, "Wrong Pea action receipt")
    require(caller is None or receipt["caller"]["kind"] == caller, "Unexpected Pea caller")
    if receipt["state"] == "succeeded":
        body = receipt["result"]
        return body["document"] if key == "instances.open" else body
    require(receipt["state"] == "failed", "The Pea action did not settle")
    return receipt["evidence"]["result"]


def envelope(documents):
    return {"exitCode": 0, "result": {"state": "ok", "documents": documents}}


def pea_reply(key, state, effect_kind):
    value = {"state": state, "effect": {"kind": effect_kind}}
    if effect_kind == "effect-observed":
        value["effect"]["name"] = key
    if state == "ok":
        receipt = {"state": "succeeded", "result": {"document": value} if key == "instances.open" else value}
    else:
        receipt = {"state": "failed", "evidence": {"result": value}}
    return {"kind": "executed", "result": {"receipt": {"key": key, "caller": {"kind": "pea"}, **receipt}}}

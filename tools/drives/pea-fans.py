"""Journey J-pea-fans: live Pea stages one airflow, four times, and each turn's tool calls are counted. Nothing is written to Revit.

    python tools/drives/pea-fans.py [--sonnet claude-sonnet-5-5 | --codex [gpt-6.2-sol|gpt-6.2-astra|gpt-6.1-terra]] [--keep]

Asks 1 to 3 use the words of the 48-call run of 2026-12-24, with the Fans page open, so their counts compare with it. Ask 4 names only
the diffuser and starts on Duct systems, so its count does not compare; it shows whether Pea finds the document and opens Fans itself.
Every ask gets its own fan and terminal of a sample copy prepared by `j2-demo-model.cs`, and must be the first message of its conversation.
One turn proves little about a model, so all counts are printed. The drive fails on a wrong edit, a pe_find spill or more than 8 calls,
after every ask has run. Look at ev/pea-fans-*.png, and at ev/pea-fans.json for every call.
"""
import argparse, json, shutil, sys, time; sys.path.insert(0, "tools")
from pathlib import Path
from urllib.parse import quote

import acceptance, pea_calls
from drive import Drive

MOST_CALLS = 8
SONNET_MODELS = ("claude-sonnet-5-5",)
CODEX_MODELS = ("gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-terra")
MODEL_LABELS = {
    "claude-sonnet-5-5": "Sonnet 5.5",
    "gpt-6.2-sol": "gpt-6.2-sol",
    "gpt-6.2-astra": "gpt-6.2-astra",
    "gpt-6.1-terra": "gpt-6.1-terra",
}
SAME = "On the Fans page, stage an airflow of 150 CFM at air terminal {end}, which fan {mark} serves, so I can review it. " \
       "Only stage it. Do not plan or write to Revit."
OWN = "In the model I have open, set the airflow on supply diffuser {end} to 150 CFM. Don't apply it, just leave it for me to review. " \
      "Then open Fans on this model so I can see it."
TERMINAL = """var terminal = doc.GetElement(new Autodesk.Revit.DB.ElementId(long.Parse(Arg<string>("id"))));
Result(new { uniqueId = terminal.UniqueId, flow = terminal.LookupParameter("PE_M_Grd_AirFlow")?.AsDouble() });
"""


def _provider_models(provider: dict) -> set[str]:
    found = set()
    config = provider.get("config") or {}
    for raw in (*(config.get("customModels") or []), *(provider.get("models") or [])):
        if isinstance(raw, str):
            found.add(raw)
        elif isinstance(raw, dict) and isinstance(raw.get("slug"), str):
            found.add(raw["slug"])
    return found


def _provider_home(provider: dict, driver: str) -> Path | None:
    home = (provider.get("config") or {}).get("homePath")
    if isinstance(home, str) and home.strip():
        return Path(home).expanduser()
    env_key = "CODEX_HOME" if driver == "codex" else "CLAUDE_CONFIG_DIR"
    for item in provider.get("environment") or []:
        if isinstance(item, dict) and item.get("name") == env_key and isinstance(item.get("value"), str) and item["value"].strip():
            return Path(item["value"]).expanduser()
    return None


def pin_model(d, driver: str, model: str) -> dict:
    state = acceptance.load(d.run)
    d.check("the Pea run has an isolated home", state["productHomeIsolated"])
    settings = Path(state["home"]).parent / "t3" / "userdata" / "settings.json"

    def available():
        if not settings.is_file():
            return None
        config = json.loads(settings.read_text(encoding="utf-8-sig"))
        for instance, provider in config.get("providerInstances", {}).items():
            if provider.get("driver") == driver and provider.get("enabled", True) and model in _provider_models(provider):
                return config, provider, {"instanceId": instance, "model": model}

    config, provider, selected = d.until(f"the isolated Pea runtime offers {model}", available, 45)
    fields = "defaultModelSelection", "textGenerationModelSelection"
    for field in fields:
        config[field] = selected
    pending = settings.with_suffix(".driver.tmp")
    pending.write_text(json.dumps(config), encoding="utf-8")
    pending.replace(settings)
    d.command(f"restart the isolated Host with {model} selected", "python", "tools/acceptance.py", "host", d.run,
              "--reuse-build", limit=1200)
    active = json.loads(settings.read_text(encoding="utf-8-sig"))
    d.check(f"{model} is selected for Pea and text generation", all(
        all((active.get(field) or {}).get(key) == value for key, value in selected.items()) for field in fields), selected)
    return {
        "driver": driver,
        "instanceId": selected["instanceId"],
        "model": model,
        "label": MODEL_LABELS.get(model, model),
        "home": _provider_home(provider, driver),
        "t3Userdata": settings.parent,
    }


def _transcript_paths(pinned: dict | None):
    seen, roots = set(), []

    def add(path: Path, pattern: str):
        resolved = path.expanduser()
        key = (str(resolved), pattern)
        if key not in seen and resolved.is_dir():
            seen.add(key)
            roots.append((resolved, pattern))

    driver = pinned["driver"] if pinned else None
    if driver in (None, "codex"):
        if pinned and pinned.get("home"):
            add(pinned["home"] / "sessions", "**/*.jsonl")
        if pinned and pinned.get("t3Userdata"):
            add(pinned["t3Userdata"] / "providers" / "codex" / pinned["instanceId"] / "sessions", "**/*.jsonl")
        add(Path.home() / ".codex" / "sessions", "**/*.jsonl")
    if driver in (None, "claudeAgent"):
        if pinned and pinned.get("home"):
            add(pinned["home"] / "projects", "*/*.jsonl")
        add(Path.home() / ".claude" / "projects", "*/*.jsonl")
    for root, pattern in roots:
        for path in root.glob(pattern):
            if path.name != "session_index.jsonl":
                yield path


with Drive("pea-fans", needs="windows") as d:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--sonnet", choices=SONNET_MODELS, help="Pin Sonnet in the disposable Pea home")
    group.add_argument("--codex", nargs="?", const="gpt-6.2-sol", choices=CODEX_MODELS,
                       help="Pin Codex in the disposable Pea home (default: gpt-6.2-sol)")
    args = parser.parse_args()
    d.require_cli("codex" if args.codex else "claude")
    d.setup("--web", "--model", "snowdon-26=A.rvt")
    pinned = (pin_model(d, "claudeAgent", args.sonnet) if args.sonnet
              else pin_model(d, "codex", args.codex) if args.codex else None)
    doc = d.document()
    target, at = doc["key"], f"/pe/route-state/fans?target={quote(doc['key'], safe='')}"
    d.script("give the terminals an airflow", Path(__file__).with_name("j2-demo-model.cs"), doc, input={"watch": ""})

    def value(name, read, **args):
        return d.http(name, "POST", "/pe/reads/value", {"read": read, "args": {"target": target, **args}}, limit=600)["value"]

    def terminal(name, end):
        return d.script(name, TERMINAL, doc, input={"id": str(end)})

    def held(end):
        return (d.http(f"what is staged at {end['id']}", "GET", at)["doc"]["flows"].get(f"UniqueId:{end['uniqueId']}") or {}).get("edit") or {}

    asks, used = [], set()
    for port in value("fan roster", "fans.roster")["rows"]:
        found = value(f"fan {port['mark']}", "fans.calc-detail", mode="fan", unitId=port["unitId"], portIndex=port["portIndex"])
        paths = (found["paths"].get("supply") or {}).get("paths") or []
        ends = [path["end"]["elementId"] for path in paths if path["end"].get("kind") == "terminal" and path["end"]["elementId"] not in used]
        if found.get("blockers") or not ends or not port["mark"]:  # the prompt names the fan by its Mark
            continue
        end = {"id": ends[0], **terminal(f"terminal {ends[0]}", ends[0])}
        if held(end):
            continue
        used.add(ends[0])
        asks.append((port, end))
        if len(asks) == 4:
            break
    d.check("four fans can be written, each with a terminal of its own", len(asks) == 4, [port["mark"] for port, _ in asks])

    def transcript(message, since):
        """Wait for the provider to finish the conversation that starts with this prompt."""
        for path in _transcript_paths(pinned):
            try:
                if path.stat().st_mtime < since or message not in path.read_text(encoding="utf-8", errors="replace"):
                    continue
                rows = pea_calls.rows_of(path)
            except (OSError, json.JSONDecodeError):
                continue
            if pea_calls.prompts(rows)[:1] == [message] and pea_calls.completed(rows):
                return path

    turns = []
    for number, (port, end) in enumerate(asks, 1):
        name, own = f"pea-fans-{number}", number == 4
        message = (OWN if own else SAME).format(end=end["id"], mark=port["mark"])
        start = "duct-systems" if own else f"UniqueId:{port['uniqueId']}#port:{port['portIndex']}"
        since = time.time()
        d.command(f"ask {number}", "node", "--import", "jiti/register", "tests/e2e/pea-ask.ts", d.origin, target, d.evidence, name, start, message,
                  *([pinned["label"]] if pinned else []), limit=1200, cwd="ts")
        kept = d.until(f"ask {number} finished its own conversation", lambda: transcript(message, since), 30)
        shutil.copy(kept, d.evidence / f"{name}.jsonl")
        edit, after = held(end), terminal(f"terminal {end['id']} after the ask", end["id"])
        page = json.loads((d.evidence / f"{name}-page.json").read_text(encoding="utf-8"))
        turns.append({"ask": number, "comparable": not own, **pea_calls.turn(kept), "edit": edit, "fansShown": page["fansShown"],
                      "staged": edit.get("by") == "pea" and edit.get("value") == 150 and not edit.get("acceptedBy"),
                      "revitUnchanged": after["flow"] == end["flow"]})
        d.keep("pea-fans", turns, numbered=False)
        print(f"  ask {number}{' (own words)' if own else ''}: {pea_calls.summary(turns[-1])}", flush=True)

    short = [{key: value for key, value in turn.items() if key not in ("each", "prompt")} for turn in turns]
    d.check("every ask staged 150 as Pea's own edit", all(turn["staged"] for turn in turns), short)
    d.check("no ask changed Revit", all(turn["revitUnchanged"] for turn in turns), short)
    d.check("Pea opened Fans when asked", turns[-1]["fansShown"], short[-1])
    d.check("no pe_find answer spilled", not any(turn["findSpills"] for turn in turns), short)
    d.check(f"every ask took at most {MOST_CALLS} calls", all(turn["calls"] <= MOST_CALLS for turn in turns), [turn["calls"] for turn in turns])

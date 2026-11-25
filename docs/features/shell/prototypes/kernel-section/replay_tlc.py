"""Run a bounded, checked replay of an existing kernel model."""

from hashlib import sha256
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
from tempfile import TemporaryDirectory


HERE = Path(__file__).resolve().parent
REPO = next(parent for parent in HERE.parents if (parent / "ts/tools/kernel-tla/LocalTlc.java").is_file())
SUITE = REPO / "ts/tools/kernel-tla"


def run_tlc(model, model_files, actions, projection, marker):
    cache = Path(os.getenv("PE_TLA_TOOLCHAIN") or Path(os.environ["LOCALAPPDATA"]) / "Pe.Tools/tla-toolchain")
    java, = cache.glob("jdk-21.0.10+7-*/bin/java.exe")
    jar = cache / "tla2tools-1.7.4.jar"
    steps = [
        f"Step{i} == /\\ tick = {i - 1} /\\ tick' = {i} /\\ ({action})"
        for i, (action, *_rest) in enumerate(actions[1:], 1)
    ]
    final_tick = len(steps)
    next_action = " \\/ ".join(f"Step{i}" for i in range(1, final_tick + 1))
    module = (
        f"---- MODULE ReplaySection ----\nEXTENDS {model}, TLC\nVARIABLE tick\n"
        f"Start == ({actions[0][0]}) /\\ tick = 0\n"
        + "\n".join(steps)
        + f"\nNextStep == (Next /\\ ({next_action})) \\/ (tick = {final_tick} /\\ UNCHANGED <<vars, tick>>)\n"
        + projection
        + f"\nWitnessEnd == tick = {final_tick} => Reached\n"
        + "ReplaySpec == Start /\\ [][NextStep]_<<vars, tick>> /\\ WF_<<vars, tick>>(NextStep)\n====\n"
    )
    with TemporaryDirectory(prefix="pe-kernel-replay-") as folder:
        scratch = Path(folder)
        for path in model_files:
            shutil.copyfile(SUITE / path, scratch / Path(path).name)
        config = (scratch / f"{model}.cfg").read_text(encoding="utf-8")
        config = config.replace("SPECIFICATION Spec", "SPECIFICATION ReplaySpec")
        (scratch / "ReplaySection.tla").write_text(module, encoding="utf-8")
        config = config.replace("INVARIANTS\n", "INVARIANTS\n    WitnessEnd\n    PrintProjection\n", 1)
        (scratch / "ReplaySection.cfg").write_text(config, encoding="utf-8")
        result = subprocess.run(
            [java, "-XX:+UseParallelGC", "--class-path", jar, SUITE / "LocalTlc.java",
             "-workers", "1", "ReplaySection"],
            cwd=scratch, capture_output=True, text=True, timeout=45,
        )
    output = result.stdout + result.stderr
    if result.returncode or not re.search(rf"\b{len(actions)} distinct states found\b", output):
        raise RuntimeError(output)
    states = {}
    for match in re.finditer(rf'<<\s*"{re.escape(marker)}"\s*,(.*?)>>', output, re.S):
        tick, *fields = json.loads(
            "[" + match.group(1).replace("TRUE", "true").replace("FALSE", "false") + "]"
        )
        states[tick] = fields
    if sorted(states) != list(range(len(actions))):
        raise RuntimeError(output)
    print(f"TLC checked {len(actions)} {model} states and the final witness, with zero errors.")
    fingerprints = {path: sha256((SUITE / path).read_bytes()).hexdigest()
                    for path in [*model_files, "LocalTlc.java"]}
    fingerprints[jar.name] = sha256(jar.read_bytes()).hexdigest()
    return states, fingerprints


def build_model(model, title, actions, fields, projection, marker):
    source = f"ts/tools/kernel-tla/models/{model}.tla"
    model_files = [f"models/{model}.tla", f"models/{model}.cfg"]
    states, fingerprints = run_tlc(model, model_files, actions, projection, marker)
    source_lines = (REPO / source).read_text(encoding="utf-8").splitlines()
    steps = []
    for i, (call, label, note) in enumerate(actions):
        action = re.match(r"\w+", call).group()
        line = next(index for index, text in enumerate(source_lines, 1)
                    if text.startswith(action + " ==") or text.startswith(action + "("))
        steps.append(dict(action=action, call=call, label=label, note=note, line=line,
                          raw=dict(zip(fields, states[i], strict=True))))
    return dict(title=title, source=source, steps=steps, fingerprints=fingerprints)


def write_model(model, title, actions, fields, projection, marker, filename, global_name):
    data = build_model(model, title, actions, fields, projection, marker)
    (HERE / filename).write_text(
        f"window.{global_name} = " + json.dumps(data, ensure_ascii=False, indent=2) + ";\n",
        encoding="utf-8",
    )

"""What one Pea turn cost, read from the transcript Claude Code keeps of it (~/.claude/projects/*/*.jsonl).

    python tools/pea_calls.py <transcript.jsonl>...

Counts every tool call, the answers that were too long and went to a file ("spills"), the later calls that only reopen such a file,
the calls that read our source or used curl, and the two refusals that once hid Pea's own commands. Seconds run from the message being
queued to the end of the turn. A transcript with more than one message from the person is refused: its count would not be one turn's.
"""
import json, sys
from collections import Counter
from datetime import datetime
from pathlib import Path, PureWindowsPath

REFUSALS = ("Unknown capability", "Target overrides")


def text_of(content) -> str:
    return content if isinstance(content, str) else "\n".join(part.get("text", "") for part in content or [] if isinstance(part, dict))


def spill_of(text: str) -> str | None:
    """The name of the file a too-long answer was written to."""
    if not text.startswith('{"spilled":true'):
        return None
    return PureWindowsPath(json.loads(text)["path"]).name


def rows_of(path: Path) -> list[dict]:
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def prompts(rows: list[dict]) -> list[str]:
    return [row["message"]["content"] for row in rows if row.get("type") == "user" and not row.get("isMeta")
            and isinstance(row["message"].get("content"), str)]


def turn(path: Path) -> dict:
    rows = rows_of(path)
    asked = prompts(rows)
    if len(asked) != 1:
        raise ValueError(f"{path.name} holds {len(asked)} messages from the person, not 1")
    calls, answers = {}, {}
    for row in rows:
        content = row["message"].get("content") if row.get("type") in ("assistant", "user") else None
        for part in content if isinstance(content, list) else []:
            if part.get("type") == "tool_use":
                calls[part["id"]] = part
            elif part.get("type") == "tool_result":
                answers[part["tool_use_id"]] = text_of(part.get("content"))
    spilled, listed = [], []
    for number, (key, call) in enumerate(calls.items(), 1):
        name, given, answer = call["name"].removeprefix("mcp__pea__"), json.dumps(call["input"]), answers.get(key, "")
        kind = "reopen" if any(file in given for file in spilled) else "curl" if "curl" in given else (
            "source" if name in ("Grep", "Glob", "Read") else None)
        file = spill_of(answer)
        if file:
            spilled.append(file)
        listed.append({"call": number, "tool": name, "input": call["input"], "kind": kind, "spill": bool(file),
                       "refusal": next((words for words in REFUSALS if name.startswith("pe_") and words in answer[:2000]), None)})
    times = [datetime.fromisoformat(row["timestamp"]) for row in rows
             if row.get("timestamp") and row.get("type") in ("queue-operation", "user", "assistant", "system")]
    count = lambda test: sum(1 for row in listed if test(row))
    return {"prompt": asked[0], "calls": len(listed), "seconds": round((max(times) - min(times)).total_seconds(), 1),
            "tools": dict(Counter(row["tool"] for row in listed)),
            "findSpills": count(lambda row: row["spill"] and row["tool"] == "pe_find"),
            "routeFansSpills": count(lambda row: row["spill"] and row["input"].get("key") == "route:fans"),
            "spills": count(lambda row: row["spill"]), "reopens": count(lambda row: row["kind"] == "reopen"),
            "source": count(lambda row: row["kind"] == "source"), "curl": count(lambda row: row["kind"] == "curl"),
            "refusals": count(lambda row: row["refusal"]), "unanswered": len(calls.keys() - answers.keys()), "each": listed}


def summary(found: dict) -> str:
    return (f"{found['calls']} calls in {found['seconds']} s; {found['findSpills']} pe_find spills, {found['routeFansSpills']} route:fans spills, "
            f"{found['spills']} in all, {found['reopens']} calls only reopened one; {found['source']} read source, {found['curl']} used curl, "
            f"{found['refusals']} refused")


if __name__ == "__main__":
    for name in sys.argv[1:]:
        found = turn(Path(name))
        print(f"{Path(name).name}: {summary(found)}")
        for row in found["each"]:
            print(f"  {row['call']:>3} {row['tool']:<11} {row['kind'] or '':<7}{'SPILL ' if row['spill'] else ''}{row['refusal'] or ''} "
                  f"{json.dumps(row['input'])[:110]}")

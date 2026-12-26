"""What one Pea turn cost, read from a Claude Code (~/.claude/projects/*/*.jsonl) or Codex (~/.codex/sessions/**/*.jsonl) transcript.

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
SOURCE_TOOLS = frozenset({"Grep", "Glob", "Read", "read_file", "grep_files", "list_dir", "find_files"})
CODEX_ROW_TYPES = frozenset({"session_meta", "response_item", "event_msg", "turn_context"})
CODEX_HARNESS_PREFIXES = (
    "# AGENTS.md",
    "<environment_context>",
    "<permissions instructions>",
    "<INSTRUCTIONS>",
    "<turn_aborted>",
    "<collaboration_mode>",
    "<skills_instructions>",
    "<user_instructions>",
)


def text_of(content) -> str:
    return content if isinstance(content, str) else "\n".join(part.get("text", "") for part in content or [] if isinstance(part, dict))


def is_codex(rows: list[dict]) -> bool:
    return any(row.get("type") in CODEX_ROW_TYPES for row in rows)


def completed(rows: list[dict]) -> bool:
    if is_codex(rows):
        return any(
            row.get("type") == "event_msg"
            and isinstance(row.get("payload"), dict)
            and row["payload"].get("type") == "task_complete"
            for row in rows
        )
    return any(
        row.get("type") == "assistant"
        and isinstance(row.get("message"), dict)
        and row["message"].get("stop_reason") == "end_turn"
        for row in rows
    )


def spill_of(text: str) -> str | None:
    """The name of the file a too-long answer was written to."""
    body = text.lstrip()
    if (body.startswith("Wall time:") or body.startswith("Script completed")) and "\nOutput:\n" in body:
        body = body.split("\nOutput:\n", 1)[1].lstrip()
    if not body.startswith("{"):
        return None
    try:
        obj = json.loads(body)
    except ValueError:
        return None
    if not isinstance(obj, dict):
        return None
    if obj.get("spilled") is True and isinstance(obj.get("path"), str):
        return PureWindowsPath(obj["path"]).name
    structured = obj.get("structuredContent")
    if isinstance(structured, dict) and structured.get("spilled") is True and isinstance(structured.get("path"), str):
        return PureWindowsPath(structured["path"]).name
    if isinstance(obj.get("content"), list):
        return spill_of(text_of(obj["content"]))
    return None


def rows_of(path: Path) -> list[dict]:
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def prompts(rows: list[dict]) -> list[str]:
    if not is_codex(rows):
        return [row["message"]["content"] for row in rows if row.get("type") == "user" and not row.get("isMeta")
                and isinstance(row["message"].get("content"), str)]
    direct = [row["payload"]["message"] for row in rows
              if row.get("type") == "event_msg" and isinstance(row.get("payload"), dict)
              and row["payload"].get("type") == "user_message"
              and isinstance(row["payload"].get("message"), str) and row["payload"]["message"]]
    if direct:
        return direct
    completed_items = [text_of(row["payload"]["item"].get("content")) for row in rows
                       if row.get("type") == "event_msg" and isinstance(row.get("payload"), dict)
                       and row["payload"].get("type") == "item_completed"
                       and isinstance(row["payload"].get("item"), dict)
                       and row["payload"]["item"].get("type") == "UserMessage"]
    completed_items = [text for text in completed_items if text]
    if completed_items:
        return completed_items
    fallback = []
    for row in rows:
        if row.get("type") == "response_item" and isinstance(row.get("payload"), dict):
            payload = row["payload"]
            if payload.get("type") == "message" and payload.get("role") == "user":
                text = text_of(payload.get("content"))
                if text and not text.lstrip().startswith(CODEX_HARNESS_PREFIXES):
                    fallback.append(text)
    return fallback


def _tool_name(name: str, namespace: str | None = None) -> str:
    if namespace in ("mcp__pea", "pea"):
        return name
    for prefix in ("mcp__pea__", "pea:", "pea/"):
        if name.startswith(prefix):
            return name.removeprefix(prefix)
    return name


def _parse_input(raw):
    if isinstance(raw, dict):
        return raw
    if isinstance(raw, str):
        stripped = raw.lstrip()
        if stripped.startswith("{"):
            try:
                parsed = json.loads(stripped)
            except ValueError:
                return raw
            if isinstance(parsed, dict):
                return parsed
        return raw
    return {} if raw is None else raw


def turn(path: Path) -> dict:
    rows = rows_of(path)
    asked = prompts(rows)
    if len(asked) != 1:
        raise ValueError(f"{path.name} holds {len(asked)} messages from the person, not 1")
    codex = is_codex(rows)
    calls, answers = {}, {}
    if codex:
        for row in rows:
            if row.get("type") != "response_item" or not isinstance(row.get("payload"), dict):
                continue
            payload = row["payload"]
            item_type = payload.get("type")
            call_id = payload.get("call_id") or payload.get("id")
            if item_type == "function_call" and call_id:
                calls[call_id] = {"name": _tool_name(payload.get("name", ""), payload.get("namespace")),
                                  "input": _parse_input(payload.get("arguments"))}
            elif item_type == "custom_tool_call" and call_id:
                calls[call_id] = {"name": _tool_name(payload.get("name", ""), payload.get("namespace")),
                                  "input": _parse_input(payload.get("input"))}
            elif item_type in ("function_call_output", "custom_tool_call_output") and call_id:
                answers[call_id] = text_of(payload.get("output"))
    else:
        for row in rows:
            content = row["message"].get("content") if row.get("type") in ("assistant", "user") else None
            for part in content if isinstance(content, list) else []:
                if part.get("type") == "tool_use":
                    calls[part["id"]] = part
                elif part.get("type") == "tool_result":
                    answers[part["tool_use_id"]] = text_of(part.get("content"))
    spilled, listed = [], []
    for number, (key, call) in enumerate(calls.items(), 1):
        name = _tool_name(call["name"])
        call_input = call["input"]
        given = call_input if isinstance(call_input, str) else json.dumps(call_input)
        answer = answers.get(key, "")
        kind = "reopen" if any(file in given for file in spilled) else "curl" if "curl" in given else (
            "source" if name in SOURCE_TOOLS else None)
        file = spill_of(answer)
        if file:
            spilled.append(file)
        is_pea = name.startswith("pe_") or (name == "exec" and any(tool in given for tool in ("pe_find", "pe_read", "pe_do")))
        listed.append({"call": number, "tool": name, "input": call_input, "kind": kind, "spill": bool(file),
                       "refusal": next((words for words in REFUSALS if is_pea and words in answer[:2000]), None)})
    time_types = CODEX_ROW_TYPES if codex else ("queue-operation", "user", "assistant", "system")
    times = [datetime.fromisoformat(row["timestamp"]) for row in rows
             if row.get("timestamp") and row.get("type") in time_types]
    seconds = round((max(times) - min(times)).total_seconds(), 1) if times else 0.0
    count = lambda test: sum(1 for row in listed if test(row))
    return {"prompt": asked[0], "calls": len(listed), "seconds": seconds,
            "tools": dict(Counter(row["tool"] for row in listed)),
            "findSpills": count(lambda row: row["spill"] and (
                row["tool"] == "pe_find" or (row["tool"] == "exec" and "pe_find" in json.dumps(row["input"])))),
            "routeFansSpills": count(lambda row: row["spill"] and (
                (isinstance(row["input"], dict) and row["input"].get("key") == "route:fans")
                or (row["tool"] == "exec" and "route:fans" in json.dumps(row["input"])))),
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

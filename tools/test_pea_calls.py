"""Unit tests for pea_calls.py on both Claude Code and Codex JSONL transcripts."""
import json, tempfile, unittest
from pathlib import Path

import pea_calls


def _write_jsonl(root: Path, name: str, rows: list[dict]) -> Path:
    path = root / name
    path.write_text("\n".join(json.dumps(row) for row in rows) + "\n", encoding="utf-8")
    return path


class PeaCallsTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)

    def test_claude_turn_counts_spills_reopen_source_curl_refusal_and_completion(self):
        rows = [
            {"type": "queue-operation", "timestamp": "2026-12-25T10:00:00.000Z"},
            {"type": "user", "isMeta": True, "timestamp": "2026-12-25T10:00:00.100Z",
             "message": {"content": "system meta note"}},
            {"type": "user", "timestamp": "2026-12-25T10:00:00.500Z",
             "message": {"content": "Stage 150 CFM on terminal 123"}},
            {"type": "assistant", "timestamp": "2026-12-25T10:00:02.000Z",
             "message": {"stop_reason": "tool_use", "content": [
                 {"type": "tool_use", "id": "c1", "name": "mcp__pea__pe_find", "input": {"query": "fans"}},
                 {"type": "tool_use", "id": "c2", "name": "mcp__pea__pe_read", "input": {"key": "route:fans"}},
             ]}},
            {"type": "user", "timestamp": "2026-12-25T10:00:03.000Z",
             "message": {"content": [
                 {"type": "tool_result", "tool_use_id": "c1",
                  "content": json.dumps({"spilled": True, "path": r"C:\tmp\find-spill.json"})},
                 {"type": "tool_result", "tool_use_id": "c2",
                  "content": json.dumps({"spilled": True, "path": r"C:\tmp\route-fans-spill.json"})},
             ]}},
            {"type": "assistant", "timestamp": "2026-12-25T10:00:05.000Z",
             "message": {"stop_reason": "tool_use", "content": [
                 {"type": "tool_use", "id": "c3", "name": "Read", "input": {"file_path": r"C:\tmp\find-spill.json"}},
                 {"type": "tool_use", "id": "c4", "name": "Grep", "input": {"pattern": "fans", "path": "ts/products"}},
                 {"type": "tool_use", "id": "c5", "name": "Bash", "input": {"command": "curl http://127.0.0.1/pe/status"}},
                 {"type": "tool_use", "id": "c6", "name": "mcp__pea__pe_do", "input": {"key": "bad.key"}},
                 {"type": "tool_use", "id": "c7", "name": "mcp__pea__pe_do", "input": {"key": "work.stage"}},
             ]}},
            {"type": "user", "timestamp": "2026-12-25T10:00:06.000Z",
             "message": {"content": [
                 {"type": "tool_result", "tool_use_id": "c3", "content": "ok"},
                 {"type": "tool_result", "tool_use_id": "c4", "content": "Unknown capability in source"},
                 {"type": "tool_result", "tool_use_id": "c5", "content": "{}"},
                 {"type": "tool_result", "tool_use_id": "c6", "content": "Error: Unknown capability bad.key"},
             ]}},
            {"type": "assistant", "timestamp": "2026-12-25T10:00:10.000Z",
             "message": {"stop_reason": "end_turn", "content": [{"type": "text", "text": "Staged."}]}},
        ]
        path = _write_jsonl(self.root, "claude.jsonl", rows)
        self.assertFalse(pea_calls.is_codex(rows))
        self.assertTrue(pea_calls.completed(rows))
        self.assertFalse(pea_calls.completed(rows[:-1]))

        found = pea_calls.turn(path)
        self.assertEqual(found["prompt"], "Stage 150 CFM on terminal 123")
        self.assertEqual(found["calls"], 7)
        self.assertEqual(found["seconds"], 10.0)
        self.assertEqual(found["findSpills"], 1)
        self.assertEqual(found["routeFansSpills"], 1)
        self.assertEqual(found["spills"], 2)
        self.assertEqual(found["reopens"], 1)
        self.assertEqual(found["source"], 1)
        self.assertEqual(found["curl"], 1)
        self.assertEqual(found["refusals"], 1)
        self.assertEqual(found["unanswered"], 1)

    def test_claude_refuses_multi_prompt(self):
        rows = [
            {"type": "user", "timestamp": "2026-12-25T10:00:00.000Z", "message": {"content": "First"}},
            {"type": "user", "timestamp": "2026-12-25T10:00:05.000Z", "message": {"content": "Second"}},
        ]
        path = _write_jsonl(self.root, "claude-multi.jsonl", rows)
        with self.assertRaisesRegex(ValueError, "2 messages"):
            pea_calls.turn(path)

    def test_codex_turn_function_calls_and_custom_tools(self):
        rows = [
            {"type": "session_meta", "timestamp": "2026-12-25T12:00:00.000Z", "payload": {"id": "sess-1"}},
            {"type": "event_msg", "timestamp": "2026-12-25T12:00:00.200Z", "payload": {"type": "task_started"}},
            {"type": "response_item", "timestamp": "2026-12-25T12:00:00.400Z",
             "payload": {"type": "message", "role": "user",
                         "content": [{"type": "input_text", "text": "# AGENTS.md instructions for /repo\n<INSTRUCTIONS>"}]}},
            {"type": "response_item", "timestamp": "2026-12-25T12:00:00.500Z",
             "payload": {"type": "message", "role": "user",
                         "content": [{"type": "input_text", "text": "Stage 150 CFM on terminal 456"}]}},
            {"type": "event_msg", "timestamp": "2026-12-25T12:00:00.600Z",
             "payload": {"type": "item_completed", "item": {
                 "type": "UserMessage", "id": "u1",
                 "content": [{"type": "text", "text": "Stage 150 CFM on terminal 456"}],
             }}},
            {"type": "response_item", "timestamp": "2026-12-25T12:00:01.000Z",
             "payload": {"type": "function_call", "call_id": "call_1", "name": "mcp__pea__pe_find",
                         "arguments": json.dumps({"query": "fans"})}},
            {"type": "response_item", "timestamp": "2026-12-25T12:00:01.500Z",
             "payload": {"type": "function_call_output", "call_id": "call_1",
                         "output": "Wall time: 0.2 seconds\nOutput:\n" + json.dumps(
                             {"spilled": True, "path": r"C:\Users\pe\AppData\Local\Temp\pe-find-1.json"}
                         )}},
            {"type": "response_item", "timestamp": "2026-12-25T12:00:02.000Z",
             "payload": {"type": "function_call", "call_id": "call_2", "namespace": "mcp__pea", "name": "pe_read",
                         "arguments": json.dumps({"key": "route:fans"})}},
            {"type": "response_item", "timestamp": "2026-12-25T12:00:02.500Z",
             "payload": {"type": "function_call_output", "call_id": "call_2",
                         "output": [{"type": "input_text", "text": json.dumps({
                             "content": [{"type": "text", "text": json.dumps(
                                 {"spilled": True, "path": "/tmp/route-fans-2.json"}
                             )}]
                         })}]}},
            {"type": "response_item", "timestamp": "2026-12-25T12:00:03.000Z",
             "payload": {"type": "custom_tool_call", "call_id": "call_3", "name": "exec",
                         "input": 'text(await tools.exec_command({cmd:"cat pe-find-1.json"}))'}},
            {"type": "response_item", "timestamp": "2026-12-25T12:00:03.500Z",
             "payload": {"type": "custom_tool_call_output", "call_id": "call_3",
                         "output": [{"type": "input_text", "text": "Script completed\nWall time 0.1 seconds\nOutput:\n"},
                                    {"type": "input_text", "text": "{}"}]}},
            {"type": "response_item", "timestamp": "2026-12-25T12:00:04.000Z",
             "payload": {"type": "function_call", "call_id": "call_4", "name": "read_file",
                         "arguments": json.dumps({"path": "ts/products/fans/web/src/calc/view.tsx"})}},
            {"type": "response_item", "timestamp": "2026-12-25T12:00:04.500Z",
             "payload": {"type": "function_call_output", "call_id": "call_4",
                         "output": "Target overrides comment in source"}},
            {"type": "response_item", "timestamp": "2026-12-25T12:00:05.000Z",
             "payload": {"type": "custom_tool_call", "call_id": "call_5", "name": "exec",
                         "input": 'text(await tools.exec_command({cmd:"curl -s http://127.0.0.1/pe/status"}))'}},
            {"type": "response_item", "timestamp": "2026-12-25T12:00:05.500Z",
             "payload": {"type": "custom_tool_call_output", "call_id": "call_5", "output": "ok"}},
            {"type": "response_item", "timestamp": "2026-12-25T12:00:06.000Z",
             "payload": {"type": "function_call", "call_id": "call_6", "name": "pea:pe_do",
                         "arguments": json.dumps({"key": "fans.stage", "documentKey": "doc-1"})}},
            {"type": "response_item", "timestamp": "2026-12-25T12:00:06.500Z",
             "payload": {"type": "function_call_output", "call_id": "call_6",
                         "output": "Wall time: 0.1 seconds\nOutput:\nTarget overrides are not allowed"}},
            {"type": "event_msg", "timestamp": "2026-12-25T12:00:08.500Z",
             "payload": {"type": "task_complete", "last_agent_message": "Done."}},
        ]
        path = _write_jsonl(self.root, "codex.jsonl", rows)
        self.assertTrue(pea_calls.is_codex(rows))
        self.assertTrue(pea_calls.completed(rows))
        self.assertFalse(pea_calls.completed(rows[:-1]))

        found = pea_calls.turn(path)
        self.assertEqual(found["prompt"], "Stage 150 CFM on terminal 456")
        self.assertEqual(found["calls"], 6)
        self.assertEqual(found["seconds"], 8.5)
        self.assertEqual(found["tools"], {"pe_find": 1, "pe_read": 1, "exec": 2, "read_file": 1, "pe_do": 1})
        self.assertEqual(found["findSpills"], 1)
        self.assertEqual(found["routeFansSpills"], 1)
        self.assertEqual(found["spills"], 2)
        self.assertEqual(found["reopens"], 1)
        self.assertEqual(found["source"], 1)
        self.assertEqual(found["curl"], 1)
        self.assertEqual(found["refusals"], 1)
        self.assertEqual(found["unanswered"], 0)

    def test_codex_exec_wrapped_pea_spill_and_refusal(self):
        rows = [
            {"type": "session_meta", "timestamp": "2026-12-25T13:00:00.000Z", "payload": {"id": "sess-2"}},
            {"type": "event_msg", "timestamp": "2026-12-25T13:00:00.100Z",
             "payload": {"type": "user_message", "message": "Stage 150 CFM via exec"}},
            {"type": "response_item", "timestamp": "2026-12-25T13:00:01.000Z",
             "payload": {"type": "custom_tool_call", "call_id": "e1", "name": "exec",
                         "input": "text(await tools.mcp__pea__pe_find({query:'fans'}))"}},
            {"type": "response_item", "timestamp": "2026-12-25T13:00:01.500Z",
             "payload": {"type": "custom_tool_call_output", "call_id": "e1",
                         "output": [
                             {"type": "input_text", "text": "Script completed\nWall time 0.1 seconds\nOutput:\n"},
                             {"type": "input_text", "text": json.dumps({"spilled": True, "path": r"C:\tmp\exec-find.json"})},
                         ]}},
            {"type": "response_item", "timestamp": "2026-12-25T13:00:02.000Z",
             "payload": {"type": "custom_tool_call", "call_id": "e2", "name": "exec",
                         "input": "text(await tools.mcp__pea__pe_read({key:'route:fans'}))"}},
            {"type": "response_item", "timestamp": "2026-12-25T13:00:02.500Z",
             "payload": {"type": "custom_tool_call_output", "call_id": "e2",
                         "output": [
                             {"type": "input_text", "text": "Script completed\nWall time 0.1 seconds\nOutput:\n"},
                             {"type": "input_text", "text": json.dumps({"structuredContent": {"spilled": True, "path": "/tmp/exec-fans.json"}})},
                         ]}},
            {"type": "response_item", "timestamp": "2026-12-25T13:00:03.000Z",
             "payload": {"type": "custom_tool_call", "call_id": "e3", "name": "exec",
                         "input": "text(await tools.mcp__pea__pe_do({key:'missing.cap'}))"}},
            {"type": "response_item", "timestamp": "2026-12-25T13:00:03.500Z",
             "payload": {"type": "custom_tool_call_output", "call_id": "e3",
                         "output": "Script completed\nWall time 0.1 seconds\nOutput:\nUnknown capability missing.cap"}},
            {"type": "event_msg", "timestamp": "2026-12-25T13:00:04.000Z",
             "payload": {"type": "task_complete"}},
        ]
        path = _write_jsonl(self.root, "codex-exec.jsonl", rows)
        found = pea_calls.turn(path)
        self.assertEqual(found["calls"], 3)
        self.assertEqual(found["findSpills"], 1)
        self.assertEqual(found["routeFansSpills"], 1)
        self.assertEqual(found["spills"], 2)
        self.assertEqual(found["refusals"], 1)

    def test_codex_refuses_multi_prompt(self):
        for label, rows in {
            "user_message": [
                {"type": "session_meta", "timestamp": "2026-12-25T12:00:00.000Z", "payload": {}},
                {"type": "event_msg", "timestamp": "2026-12-25T12:00:01.000Z",
                 "payload": {"type": "user_message", "message": "First"}},
                {"type": "event_msg", "timestamp": "2026-12-25T12:00:02.000Z",
                 "payload": {"type": "user_message", "message": "Second"}},
            ],
            "item_completed": [
                {"type": "session_meta", "timestamp": "2026-12-25T12:00:00.000Z", "payload": {}},
                {"type": "event_msg", "timestamp": "2026-12-25T12:00:01.000Z",
                 "payload": {"type": "item_completed", "item": {"type": "UserMessage", "content": [{"type": "text", "text": "First"}]}}},
                {"type": "event_msg", "timestamp": "2026-12-25T12:00:02.000Z",
                 "payload": {"type": "item_completed", "item": {"type": "UserMessage", "content": [{"type": "text", "text": "Second"}]}}},
            ],
            "fallback_response_item": [
                {"type": "session_meta", "timestamp": "2026-12-25T12:00:00.000Z", "payload": {}},
                {"type": "response_item", "timestamp": "2026-12-25T12:00:00.100Z",
                 "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "<environment_context>"}]}},
                {"type": "response_item", "timestamp": "2026-12-25T12:00:01.000Z",
                 "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "First"}]}},
                {"type": "response_item", "timestamp": "2026-12-25T12:00:02.000Z",
                 "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "Second"}]}},
            ],
        }.items():
            with self.subTest(label):
                path = _write_jsonl(self.root, f"codex-multi-{label}.jsonl", rows)
                with self.assertRaisesRegex(ValueError, "2 messages"):
                    pea_calls.turn(path)


if __name__ == "__main__":
    unittest.main()

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
BOT_DIR = ROOT / "bot"
if str(BOT_DIR) not in sys.path:
    sys.path.insert(0, str(BOT_DIR))

for _name in ("requests", "websocket"):
    if _name in sys.modules:
        continue
    try:
        __import__(_name)
    except ModuleNotFoundError:
        sys.modules[_name] = types.ModuleType(_name)

import code_access  # noqa: E402
import superagent_bot  # noqa: E402


class CodeAccessTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls._tmp = tempfile.TemporaryDirectory()
        root = Path(cls._tmp.name)
        repo = root / "srv-profilometer-measurement"
        (repo / "src").mkdir(parents=True)
        (repo / "src" / "needle.py").write_text(
            "# 示例源码\n\ndef needle(value: int) -> int:\n    \"\"\"return the needle.\"\"\"\n    return value + 41\n",
            encoding="utf-8",
        )
        (repo / "docs").mkdir()
        (repo / "docs" / "guide.md").write_text("# 指南\n\n说明文字。\n", encoding="utf-8")
        (repo / ".env").write_text("SECRET_TOKEN=do-not-leak\n", encoding="utf-8")
        subprocess.run(["git", "init", "-q", str(repo)], check=True)
        subprocess.run(["git", "-C", str(repo), "add", "-A"], check=True)
        subprocess.run(["git", "-C", str(repo), "add", "-f", ".env"], check=True)
        subprocess.run(
            ["git", "-C", str(repo), "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
             "commit", "-q", "-m", "fixture: code access"],
            check=True,
        )
        cls.root = root
        cls.repo = repo
        cls.access = code_access.CodeAccess(root)

    @classmethod
    def tearDownClass(cls):
        cls._tmp.cleanup()

    def test_search_returns_path_line_text_and_skips_sensitive_file(self):
        hits = self.access.search("needle", repo="srv-profilometer-measurement")
        self.assertTrue(any(hit.path == "src/needle.py" and hit.line == 3 for hit in hits))
        self.assertTrue(any("def needle" in hit.text for hit in hits))
        self.assertFalse(any(hit.path == ".env" for hit in self.access.search("do-not-leak")))

    def test_read_file_returns_numbered_lines_and_blocks_escape(self):
        result = self.access.read_file(
            "srv-profilometer-measurement", "src/needle.py", start_line=3, end_line=5
        )
        self.assertIn("3: def needle", result["text"])
        self.assertIn("4:     \"\"\"return the needle.\"\"\"", result["text"])
        self.assertEqual(result["total_lines"], 5)
        for bad in ("../.env", "/etc/passwd", ".env"):
            with self.assertRaises(code_access.CodeAccessError):
                self.access.read_file("srv-profilometer-measurement", bad)

    def test_repo_allowlist_and_list_files(self):
        with self.assertRaises(code_access.CodeAccessError):
            self.access.search("x", repo="../outside")
        listed = self.access.list_files("srv-profilometer-measurement", prefix="src/")
        self.assertEqual(listed["files"], ["src/needle.py"])
        self.assertNotIn(".env", listed["files"])

    def test_repo_info_contains_head(self):
        info = self.access.repo_info("srv-profilometer-measurement")
        self.assertEqual(info[0]["repo"], "srv-profilometer-measurement")
        self.assertEqual(len(info[0]["commit"]), 40)

    def test_execute_code_tool_returns_json_error_for_bad_input(self):
        result = json.loads(
            superagent_bot.execute_code_tool(self.access, "read_code", '{"repo": "nope", "path": "x"}')
        )
        self.assertFalse(result["ok"])
        self.assertIn("repo", result["error"].lower())


class FakeStreamResponse:
    status_code = 200
    text = ""

    def __init__(self, events):
        self.events = events

    def iter_lines(self):
        for event in self.events:
            yield b"data: " + json.dumps(event, ensure_ascii=False).encode("utf-8")
        yield b"data: [DONE]"


class CodeToolLoopTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        CodeAccessTests.setUpClass()
        cls.root = CodeAccessTests.root
        cls.access = CodeAccessTests.access

    @classmethod
    def tearDownClass(cls):
        CodeAccessTests.tearDownClass()

    def test_streaming_tool_loop_executes_search_then_answers(self):
        posted = []
        responses = [
            FakeStreamResponse([
                {"choices": [{"delta": {"role": "assistant", "reasoning_content": "内部思考"}}]},
                {"choices": [{"delta": {"tool_calls": [{
                    "index": 0, "id": "call_1", "type": "function",
                    "function": {"name": "search_code", "arguments": ""},
                }]}}]},
                {"choices": [{"delta": {"tool_calls": [{
                    "index": 0, "function": {"arguments": "{\"query\": \"needle\"}"},
                }]}}]},
            ]),
            FakeStreamResponse([
                {"choices": [{"delta": {"content": "结论见"}}]},
                {"choices": [{"delta": {"content": " src/needle.py:3"}}]},
            ]),
        ]

        def fake_post(url, json=None, **kwargs):
            posted.append(json)
            return responses.pop(0)

        env = {"LLM_BASE_URL": "http://example.invalid/v1", "LLM_MODEL": "m", "LLM_API_KEY": "k"}
        streamed = []
        activities = []
        with patch.dict(os.environ, env), patch.object(
            superagent_bot.requests, "post", side_effect=fake_post, create=True
        ):
            result = superagent_bot.llm_answer(
                "needle 在哪里",
                [],
                on_text=streamed.append,
                code_access=self.access,
                on_activity=activities.append,
            )

        self.assertIn("src/needle.py:3", result)
        self.assertEqual(len(posted), 2)
        self.assertEqual(posted[0]["tools"][0]["function"]["name"], "search_code")
        assistant = posted[1]["messages"][-2]
        self.assertEqual(assistant["role"], "assistant")
        self.assertEqual(assistant["tool_calls"][0]["id"], "call_1")
        self.assertEqual(assistant["tool_calls"][0]["function"]["name"], "search_code")
        self.assertEqual(assistant["tool_calls"][0]["function"]["arguments"], '{"query": "needle"}')
        tool_message = posted[1]["messages"][-1]
        self.assertEqual(tool_message["role"], "tool")
        self.assertEqual(tool_message["tool_call_id"], "call_1")
        self.assertIn("src/needle.py", tool_message["content"])
        self.assertFalse(any("内部思考" in text for text in streamed))
        self.assertTrue(any("search_code" in activity for activity in activities))

    def test_answer_question_uses_code_when_kb_has_no_hits(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        kb = Path(tmp.name)
        (kb / ".dept-kb-root.json").write_text(
            json.dumps({"schema_version": 1, "kind": "department-kb", "name": "test"}),
            encoding="utf-8",
        )
        seen = {}

        def fake_llm(query, hits, identity_context=None, on_text=None, code_access=None, on_activity=None, attachments=None, device_access=None, code_runner=None, allow_device_write=None):
            seen["code_access"] = code_access
            seen["hits"] = hits
            return "代码回答"

        with patch.dict(os.environ, {"DEPT_CODE_DIR": str(self.root)}), patch.object(
            superagent_bot, "llm_answer", side_effect=fake_llm
        ):
            result = superagent_bot.answer_question(
                "一个知识库没有、代码里有的问题", kb
            )
        self.assertEqual(seen["hits"], [])
        self.assertIsNotNone(seen["code_access"])
        self.assertIn("代码回答", result)
        self.assertIn("只读代码镜像 HEAD", result)

    def test_raw_dsml_tool_markup_is_hidden_and_retried_as_plain_answer(self):
        posted = []
        responses = [
            FakeStreamResponse([
                {"choices": [{"delta": {"content": "<"}}]},
                {"choices": [{"delta": {"content": "|DSML| calls>\n<|DSML| invoke name=\"search_code\">"}}]},
            ]),
            FakeStreamResponse([
                {"choices": [{"delta": {"content": "正常的"}}]},
                {"choices": [{"delta": {"content": "最终回答"}}]},
            ]),
        ]

        def fake_post(url, json=None, **kwargs):
            posted.append(json)
            return responses.pop(0)

        env = {"LLM_BASE_URL": "http://example.invalid/v1", "LLM_MODEL": "m", "LLM_API_KEY": "k"}
        streamed = []
        with patch.dict(os.environ, env), patch.object(
            superagent_bot.requests, "post", side_effect=fake_post, create=True
        ):
            result = superagent_bot.llm_answer(
                "一个会触发 DSML 泄露的问题",
                [],
                on_text=streamed.append,
                code_access=self.access,
            )

        self.assertEqual(result, "正常的最终回答")
        self.assertEqual(posted[1]["tool_choice"], "none")
        self.assertIn("不要再输出任何工具调用标记", posted[1]["messages"][-1]["content"])
        self.assertFalse(any("DSML" in text for text in streamed))

    def test_fullwidth_pipe_dsml_markup_is_also_detected(self):
        self.assertTrue(superagent_bot._has_dsml_markup("<｜DSML｜ calls>\n<｜DSML｜ invoke>"))
        self.assertFalse(superagent_bot._has_dsml_markup("正常的中文回答，mention DSML 这个词不算标记"))


if __name__ == "__main__":
    unittest.main()

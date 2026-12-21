from __future__ import annotations

import json
import os
import sys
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

import superagent_bot  # noqa: E402


class FakeStreamResponse:
    status_code = 200
    text = ""

    def __init__(self, events):
        self.events = events

    def iter_lines(self):
        for event in self.events:
            yield b"data: " + json.dumps(event, ensure_ascii=False).encode("utf-8")
        yield b"data: [DONE]"


def content_event(text: str) -> dict:
    return {"choices": [{"delta": {"content": text}}]}


def reasoning_event(text: str) -> dict:
    return {"choices": [{"delta": {"reasoning_content": text}}]}


class StreamingTests(unittest.TestCase):
    def test_plain_text_keeps_negative_numbers_and_dates(self):
        text = "# 转台\n\n- 位置范围 `[-180, 180]`，记录日期 2026-12-18。"
        cleaned = superagent_bot.plain_text(text)
        self.assertIn("[-180, 180]", cleaned)
        self.assertIn("2026-12-18", cleaned)

    def test_stream_ignores_reasoning_content_and_emits_only_answer_text(self):
        events = [
            {"choices": [{"delta": {"role": "assistant"}}]},
            reasoning_event("这是不应展示的原始思考"),
            content_event("结"),
            reasoning_event("继续内部推理"),
            content_event("论"),
        ]
        progress = []
        posted = {}

        def fake_post(url, **kwargs):
            posted.update(kwargs)
            return FakeStreamResponse(events)

        env = {
            "LLM_BASE_URL": "http://example.invalid/v1",
            "LLM_MODEL": "test-model",
            "LLM_API_KEY": "test-only",
        }
        doc = superagent_bot.Document(
            path="wiki/示例.md", title="示例", text="# 示例\n\n正文", tokens=["示例", "正文"]
        )
        with patch.dict(os.environ, env), patch.object(
            superagent_bot.requests, "post", side_effect=fake_post, create=True
        ):
            answer = superagent_bot.llm_answer("问题", [(1.0, doc)], on_text=progress.append)

        self.assertEqual(answer, "结论")
        self.assertEqual(progress, ["结", "结论"])
        self.assertTrue(posted["stream"])
        self.assertTrue(posted["json"]["stream"])
        self.assertNotIn("这是不应展示的原始思考", "".join(progress))

    def test_image_attachment_is_sent_as_vision_content(self):
        posted = {}

        def fake_post(url, **kwargs):
            posted.update(kwargs)
            return FakeStreamResponse([content_event("图片里是模板窗口报错")])

        attachment = superagent_bot.ChatAttachment(
            file_id="f-1",
            name="image.png",
            extension="png",
            mime_type="image/png",
            size=100,
            uploader_id="u-1",
            uploader="tester",
            post_id="p-1",
            channel_id="c-1",
            create_at=0,
            text="",
            image_data_url="data:image/jpeg;base64,AAAA",
        )
        env = {
            "LLM_BASE_URL": "http://example.invalid/v1",
            "LLM_MODEL": "test-model",
            "LLM_API_KEY": "test-only",
        }
        with patch.dict(os.environ, env), patch.object(
            superagent_bot.requests, "post", side_effect=fake_post, create=True
        ):
            answer = superagent_bot.llm_answer(
                "这个错误是什么原因？",
                [],
                on_text=lambda _: None,
                attachments=[attachment],
            )

        self.assertEqual(answer, "图片里是模板窗口报错")
        content = posted["json"]["messages"][1]["content"]
        self.assertIsInstance(content, list)
        self.assertTrue(
            any(block.get("type") == "image_url" for block in content)
        )

    def test_answer_question_calls_retrieval_and_text_callbacks(self):
        import tempfile

        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        kb = Path(tmp.name)
        (kb / "wiki").mkdir()
        (kb / ".dept-kb-root.json").write_text(
            json.dumps({"schema_version": 1, "kind": "department-kb", "name": "test"}),
            encoding="utf-8",
        )
        (kb / "wiki" / "a.md").write_text("# 示例文章\n\n轮廓仪光路标定说明。", encoding="utf-8")

        retrieved = []
        streamed = []

        def fake_llm(query, hits, identity_context=None, on_text=None, code_access=None, on_activity=None, attachments=None, device_access=None, code_runner=None, allow_device_write=None):
            if on_text is not None:
                on_text("生成的")
                on_text("生成的回答")
            return "生成的回答"

        with patch.object(superagent_bot, "llm_answer", side_effect=fake_llm):
            result = superagent_bot.answer_question(
                "光路标定",
                kb,
                on_retrieved=retrieved.append,
                on_text=streamed.append,
            )
        self.assertEqual([doc.title for doc in retrieved[0]], ["示例文章"])
        self.assertEqual(streamed, ["生成的", "生成的回答"])
        self.assertIn("生成的回答", result)
        self.assertIn("**来源**", result)

    def test_handle_post_edits_one_progress_message_then_final_answer(self):
        calls = []

        def fake_api(method, path, **kwargs):
            calls.append((method, path, kwargs.get("json")))
            if method == "POST" and path == "/api/v4/posts":
                return {"id": "status-1"}
            return {}

        def fake_answer(question, kb_root, user_id=None, directory=None, on_retrieved=None, on_text=None, on_activity=None, attachments=None, device_access=None, code_runner=None, allow_device_write=None):
            doc = superagent_bot.Document(
                path="wiki/示例.md", title="示例文章", text="# 示例文章\n\n正文", tokens=[]
            )
            on_retrieved([doc])
            on_text("正在写")
            on_text("正在写的回答")
            return "最终回答"

        bot = superagent_bot.MattermostBot.__new__(superagent_bot.MattermostBot)
        bot.username = "super-agent"
        bot.user_id = "bot-1"
        bot.allowed_channels = set()
        bot.seen_posts = set()
        bot.kb_root = Path("/tmp/unused-dept-kb")
        bot._api = fake_api
        bot.collect_chat_attachments = lambda post, query: []

        post = {
            "id": "question-1",
            "user_id": "user-1",
            "channel_id": "channel-1",
            "message": "@super-agent 一个测试问题",
        }
        with patch.object(superagent_bot, "answer_question", side_effect=fake_answer), patch.object(
            superagent_bot, "STREAM_UPDATE_INTERVAL_SECONDS", 0.0
        ):
            bot.handle_post(post)

        post_calls = [
            call for call in calls if call[0] == "POST" and call[1] == "/api/v4/posts"
        ]
        typing_calls = [
            call for call in calls if call[0] == "POST" and call[1].endswith("/typing")
        ]
        patch_calls = [call for call in calls if call[0] == "PUT"]
        self.assertEqual(len(post_calls), 1)
        self.assertEqual(post_calls[0][1], "/api/v4/posts")
        self.assertIn("super-agent 正在输入", post_calls[0][2]["message"])
        self.assertIn("正在检索部门知识库", post_calls[0][2]["message"])
        self.assertEqual(post_calls[0][2]["channel_id"], "channel-1")
        self.assertEqual(len(typing_calls), 1)
        self.assertEqual(typing_calls[0][1], "/api/v4/users/bot-1/typing")
        self.assertEqual(typing_calls[0][2], {"channel_id": "channel-1"})
        self.assertTrue(all(call[1] == "/api/v4/posts/status-1/patch" for call in patch_calls))
        messages = [call[2]["message"] for call in patch_calls]
        self.assertTrue(any("检索到 1 条候选资料" in message and "示例文章" in message for message in messages))
        self.assertTrue(any("super-agent 正在输入" in message and "正在生成回答" in message for message in messages))
        self.assertTrue(any("正在写" in message for message in messages))
        self.assertEqual(messages[-1], "最终回答")

    def test_thread_mentions_keep_progress_and_answer_in_same_thread(self):
        calls = []

        def fake_api(method, path, **kwargs):
            calls.append((method, path, kwargs.get("json")))
            if method == "POST":
                return {"id": "status-1"}
            return {}

        def fake_answer(question, kb_root, user_id=None, directory=None, on_retrieved=None, on_text=None, on_activity=None, attachments=None, device_access=None, code_runner=None, allow_device_write=None):
            return "最终回答"

        bot = superagent_bot.MattermostBot.__new__(superagent_bot.MattermostBot)
        bot.username = "super-agent"
        bot.user_id = "bot-1"
        bot.allowed_channels = set()
        bot.seen_posts = set()
        bot.kb_root = Path("/tmp/unused-dept-kb")
        bot._api = fake_api
        bot.collect_chat_attachments = lambda post, query: []
        post = {
            "id": "question-2",
            "user_id": "user-2",
            "channel_id": "channel-1",
            "root_id": "thread-root-1",
            "message": "@super-agent 线程里的问题",
        }
        with patch.object(superagent_bot, "answer_question", side_effect=fake_answer):
            bot.handle_post(post)
        post_calls = [call for call in calls if call[1] == "/api/v4/posts"]
        typing_calls = [call for call in calls if call[1].endswith("/typing")]
        self.assertEqual(post_calls[0][2]["root_id"], "thread-root-1")
        self.assertEqual(post_calls[0][2]["channel_id"], "channel-1")
        self.assertEqual(typing_calls[0][2]["parent_id"], "thread-root-1")

    def test_typing_payload_is_channel_scoped_for_root_and_thread_mentions(self):
        self.assertEqual(
            superagent_bot.build_typing_payload({"channel_id": "chan-1"}),
            {"channel_id": "chan-1"},
        )
        self.assertEqual(
            superagent_bot.build_typing_payload(
                {"channel_id": "chan-1", "root_id": "root-1"}
            ),
            {"channel_id": "chan-1", "parent_id": "root-1"},
        )


if __name__ == "__main__":
    unittest.main()

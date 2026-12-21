from __future__ import annotations

import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import patch

from PIL import Image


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

import code_runner  # noqa: E402
import superagent_bot  # noqa: E402


class FakeMattermostBot:
    def __init__(self) -> None:
        self.calls: list[tuple[str, str, dict]] = []
        self.kb_root = Path("/tmp")

    def collect_chat_attachments(self, post, question):
        return []

    def _api(self, method, path, **kwargs):
        self.calls.append((method, path, kwargs))
        if path == "/api/v4/posts":
            return {"id": "progress-post"}
        return {"id": "progress-post"}

    def _upload_images(self, channel_id, images):
        self.calls.append(("UPLOAD", channel_id, {"images": images}))
        return ["file-1"]


class ImageReplyTests(unittest.TestCase):
    def test_generated_images_are_attached_to_final_answer(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            workdir = Path(tmpdir) / "work"
            workdir.mkdir()
            image_path = workdir / "diagram.png"
            Image.new("RGB", (32, 24)).save(image_path)
            generated = code_runner.GeneratedImage(
                path=image_path,
                name="diagram.png",
                mime_type="image/png",
                width=32,
                height=24,
                workdir=workdir,
            )

            def fake_answer(*args, **kwargs):
                code_runner.code_artifacts.get().append(generated)
                return "示意图见下。"

            bot = FakeMattermostBot()
            post = {"id": "post-1", "channel_id": "channel-1", "user_id": "u-1"}
            with patch.object(superagent_bot, "answer_question", fake_answer), patch.object(
                superagent_bot, "load_directory", return_value=None
            ):
                superagent_bot.MattermostBot._answer_with_progress(
                    bot, post, "画一张示意图"
                )

            patches = [
                call
                for call in bot.calls
                if call[0] == "PUT" and call[1].endswith("/patch")
            ]
            self.assertEqual(len(patches), 1)
            self.assertEqual(patches[0][2]["json"]["file_ids"], ["file-1"])
            self.assertIn("示意图", patches[0][2]["json"]["message"])
            self.assertFalse(workdir.exists())
            self.assertIsNone(code_runner.code_artifacts.get())


if __name__ == "__main__":
    unittest.main()

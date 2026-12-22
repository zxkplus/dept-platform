from __future__ import annotations

import json
import subprocess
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


class CodeRunnerTests(unittest.TestCase):
    def test_run_returns_and_collects_generated_image(self) -> None:
        def fake_run(command, **kwargs):
            workdir = Path(command[command.index("-v") + 1].split(":/work", 1)[0])
            Image.new("RGB", (64, 48), (255, 255, 255)).save(
                workdir / "diagram.png"
            )
            return subprocess.CompletedProcess(command, 0, "saved", "")

        token = code_runner.code_artifacts.set([])
        try:
            with patch.object(
                code_runner.shutil, "which", return_value="/usr/bin/docker"
            ), patch.object(code_runner.subprocess, "run", side_effect=fake_run):
                result = code_runner.PythonSandbox().run(
                    "print('diagram')", timeout=5
                )
            self.assertTrue(result["ok"])
            self.assertEqual(
                result["images"],
                [
                    {
                        "name": "diagram.png",
                        "mime_type": "image/png",
                        "width": 64,
                        "height": 48,
                    }
                ],
            )
            artifacts = code_runner.code_artifacts.get() or []
            self.assertEqual(len(artifacts), 1)
            self.assertTrue(artifacts[0].path.exists())
            workdir = artifacts[0].workdir
            code_runner.cleanup_artifacts(artifacts)
            self.assertFalse(workdir.exists())
        finally:
            code_runner.code_artifacts.reset(token)

    def test_run_without_collector_discards_generated_images(self) -> None:
        def fake_run(command, **kwargs):
            workdir = Path(command[command.index("-v") + 1].split(":/work", 1)[0])
            Image.new("RGB", (12, 12)).save(workdir / "diagram.png")
            return subprocess.CompletedProcess(command, 0, "saved", "")

        token = code_runner.code_artifacts.set(None)
        try:
            with patch.object(
                code_runner.shutil, "which", return_value="/usr/bin/docker"
            ), patch.object(code_runner.subprocess, "run", side_effect=fake_run):
                result = code_runner.PythonSandbox().run("print('x')")
            self.assertEqual(result["images"], [])
            self.assertIsNone(code_runner.code_artifacts.get())
        finally:
            code_runner.code_artifacts.reset(token)

    def test_run_collects_generated_html(self) -> None:
        def fake_run(command, **kwargs):
            workdir = Path(command[command.index("-v") + 1].split(":/work", 1)[0])
            (workdir / "gantt.html").write_text("<html>ok</html>", encoding="utf-8")
            return subprocess.CompletedProcess(command, 0, "saved", "")

        token = code_runner.code_html_artifacts.set([])
        try:
            with patch.object(
                code_runner.shutil, "which", return_value="/usr/bin/docker"
            ), patch.object(code_runner.subprocess, "run", side_effect=fake_run):
                result = code_runner.PythonSandbox().run("print('html')", timeout=5)
            self.assertEqual(
                result["html"],
                [{"name": "gantt.html", "mime_type": "text/html"}],
            )
            artifacts = code_runner.code_html_artifacts.get() or []
            self.assertEqual(len(artifacts), 1)
            workdir = artifacts[0].workdir
            code_runner.cleanup_artifacts(artifacts)
            self.assertFalse(workdir.exists())
        finally:
            code_runner.code_html_artifacts.reset(token)

    def test_invalid_image_is_ignored(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            workdir = Path(tmpdir)
            Image.new("RGB", (10, 20)).save(workdir / "good.png")
            (workdir / "bad.png").write_bytes(b"not an image")
            images = code_runner.PythonSandbox._collect_images(workdir)
            self.assertEqual([image.name for image in images], ["good.png"])

    def test_execute_python_tool_returns_json_error_for_bad_arguments(self) -> None:
        runner = code_runner.PythonSandbox()
        response = json.loads(superagent_bot.execute_python_tool(runner, "not-json"))
        self.assertFalse(response["ok"])
        self.assertIn("invalid JSON", response["error"])

    def test_execute_tool_rejects_missing_runner(self) -> None:
        response = json.loads(
            superagent_bot.execute_tool(
                None, None, None, "execute_python", '{"code": "print(1)"}'
            )
        )
        self.assertFalse(response["ok"])
        self.assertIn("not configured", response["error"])


if __name__ == "__main__":
    unittest.main()

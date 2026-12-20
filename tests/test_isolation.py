from __future__ import annotations

import contextlib
import io
import importlib
import json
import os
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


def _stub_network_deps() -> None:
    for name in ("requests", "websocket"):
        if name in sys.modules:
            continue
        try:
            importlib.import_module(name)
        except ModuleNotFoundError:
            sys.modules[name] = types.ModuleType(name)


_stub_network_deps()

import isolation  # noqa: E402
import roster_admin  # noqa: E402
import superagent_bot  # noqa: E402


def write_marker(root: Path, kind: str = "department-kb", schema: int = 1) -> None:
    (root / ".dept-kb-root.json").write_text(
        json.dumps({"schema_version": schema, "kind": kind, "name": "test"}),
        encoding="utf-8",
    )


class IsolationTests(unittest.TestCase):
    def make_temp_dir(self) -> Path:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        return Path(tmp.name)

    def test_valid_department_root_is_returned_resolved(self):
        root = self.make_temp_dir()
        write_marker(root)
        self.assertEqual(isolation.ensure_department_kb(root), root.resolve())

    def test_missing_or_wrong_marker_is_rejected(self):
        root = self.make_temp_dir()
        with self.assertRaises(isolation.IsolationError):
            isolation.ensure_department_kb(root)

        write_marker(root, kind="personal-kb")
        with self.assertRaises(isolation.IsolationError):
            isolation.ensure_department_kb(root)

        write_marker(root, schema=99)
        with self.assertRaises(isolation.IsolationError):
            isolation.ensure_department_kb(root)

        (root / ".dept-kb-root.json").write_text("{bad", encoding="utf-8")
        with self.assertRaises(isolation.IsolationError):
            isolation.ensure_department_kb(root)

        with self.assertRaises(isolation.IsolationError):
            isolation.ensure_department_kb(root / "does-not-exist")

    def test_personal_kb_is_rejected_even_with_marker(self):
        personal = self.make_temp_dir()
        write_marker(personal)
        with patch.dict(os.environ, {"PERSONAL_KB_DIR": str(personal)}):
            with self.assertRaises(isolation.IsolationError) as ctx:
                isolation.ensure_department_kb(personal)
        self.assertIn("个人知识库", str(ctx.exception))

    def test_is_inside_root_handles_escape_and_normal_paths(self):
        root = self.make_temp_dir()
        child = root / "wiki" / "a.md"
        child.parent.mkdir(parents=True)
        child.write_text("x", encoding="utf-8")
        outside = self.make_temp_dir() / "outside.md"
        outside.write_text("x", encoding="utf-8")
        self.assertTrue(isolation.is_inside_root(child, root))
        self.assertFalse(isolation.is_inside_root(outside, root))
        self.assertFalse(isolation.is_inside_root(root / ".." / outside.name, root))

    def test_symlinked_document_outside_root_is_not_loaded(self):
        root = self.make_temp_dir() / "dept-kb"
        root.mkdir()
        write_marker(root)
        (root / "wiki").mkdir()
        (root / "wiki" / "real.md").write_text("# 真文章\n\n正文", encoding="utf-8")
        outside = self.make_temp_dir() / "secret.md"
        outside.write_text("# SECRET 外部文档\n\n不应被加载", encoding="utf-8")
        try:
            (root / "wiki" / "leak.md").symlink_to(outside)
        except OSError:
            self.skipTest("symlinks unavailable")
        docs = superagent_bot.load_documents(root)
        titles = [doc.title for doc in docs]
        self.assertIn("真文章", titles)
        self.assertFalse(any("SECRET" in title for title in titles))

    def test_answer_question_rejects_non_department_root(self):
        root = self.make_temp_dir()
        with self.assertRaises(isolation.IsolationError):
            superagent_bot.answer_question("测试问题", root)

    def test_roster_admin_refuses_personal_kb(self):
        personal = self.make_temp_dir()
        write_marker(personal)
        out, err = io.StringIO(), io.StringIO()
        env = {"DEPT_KB_DIR": str(personal), "PERSONAL_KB_DIR": str(personal)}
        with patch.dict(os.environ, env), contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = roster_admin.main(["list"])
        self.assertEqual(code, 1)
        self.assertIn("个人知识库", err.getvalue())

    def test_reply_payload_stays_in_channel_for_root_mentions(self):
        payload = superagent_bot.build_reply_payload(
            {"channel_id": "chan-1", "root_id": ""}, "hello"
        )
        self.assertEqual(payload, {"channel_id": "chan-1", "message": "hello"})
        self.assertNotIn("root_id", payload)

    def test_reply_payload_stays_in_thread_for_thread_mentions(self):
        payload = superagent_bot.build_reply_payload(
            {"channel_id": "chan-1", "root_id": "root-1"}, "hello"
        )
        self.assertEqual(
            payload, {"channel_id": "chan-1", "message": "hello", "root_id": "root-1"}
        )


if __name__ == "__main__":
    unittest.main()

from __future__ import annotations

import contextlib
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
TOOLS_DIR = ROOT / "tools"
BOT_DIR = ROOT / "bot"
for entry in (TOOLS_DIR, BOT_DIR):
    if str(entry) not in sys.path:
        sys.path.insert(0, str(entry))


import dept_lint  # noqa: E402


ARTICLE_TEXT = """# 示例方法

> Scope: 部门公共 | 产品线：轮廓仪二代
> Type: 方法
> Owner: zengxinke
> Status: 有效
> Sensitivity: 内部
> Sources: 示例来源, 2026-12-18
> Raw: [原始资料](../../raw/test/2026-12-18-sample.md)
> Updated: 2026-12-18

## 一句话结论

这是一个用于测试的例子。
"""

RAW_TEXT = """# 原始资料

> Source: 示例来源
> Collected: 2026-12-18
> Published: 2026-12-18
> Scope: 部门公共
> Source owner: 匿名
> Sensitivity: 内部
> Revision: 1

原始内容。
"""


def git(kb: Path, *args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", "-C", str(kb), *args], check=True, capture_output=True, text=True
    )


class DeptLintTests(unittest.TestCase):
    def make_kb(self) -> Path:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        kb = Path(tmp.name) / "dept-kb"
        kb.mkdir()
        (kb / ".dept-kb-root.json").write_text(
            json.dumps({"schema_version": 1, "kind": "department-kb", "name": "test"}),
            encoding="utf-8",
        )
        (kb / "README.md").write_text("# test kb\n", encoding="utf-8")
        for path, text in {
            "wiki/index.md": "# 工业事业部知识库 Index\n",
            "wiki/log.md": "# Wiki Log\n",
            "wiki/治理日志.md": "# 治理日志\n",
            "wiki/methods/.gitkeep": "",
            "spaces/轮廓仪二代/wiki/index.md": "# 轮廓仪二代知识库 Index\n",
            "spaces/轮廓仪二代/wiki/log.md": "# Wiki Log\n",
            "drafts/.gitkeep": "",
        }.items():
            (kb / path).parent.mkdir(parents=True, exist_ok=True)
            (kb / path).write_text(text, encoding="utf-8")
        return kb

    def add_valid_article(self, kb: Path) -> None:
        article = kb / "wiki/methods/示例方法.md"
        article.write_text(ARTICLE_TEXT, encoding="utf-8")
        raw = kb / "raw/test/2026-12-18-sample.md"
        raw.parent.mkdir(parents=True, exist_ok=True)
        raw.write_text(RAW_TEXT, encoding="utf-8")
        (kb / "wiki/index.md").write_text(
            "# 工业事业部知识库 Index\n\n- [示例方法](./methods/示例方法.md) — 示例摘要 · Updated: 2026-12-18\n",
            encoding="utf-8",
        )

    def init_git(self, kb: Path) -> None:
        git(kb, "init", "-q")
        git(kb, "config", "user.name", "linter-test")
        git(kb, "config", "user.email", "linter-test@example.invalid")
        git(kb, "add", ".")
        git(kb, "commit", "-q", "-m", "fixture")

    def codes(self, findings) -> set[str]:
        return {item.code for item in findings}

    def error_codes(self, findings) -> set[str]:
        return {item.code for item in findings if item.level == "error"}

    def test_empty_skeleton_is_clean(self):
        kb = self.make_kb()
        self.init_git(kb)
        self.assertEqual(dept_lint.lint_kb(kb), [])

    def test_valid_article_with_raw_and_index_is_clean(self):
        kb = self.make_kb()
        self.add_valid_article(kb)
        self.init_git(kb)
        self.assertEqual(dept_lint.lint_kb(kb), [])

    def test_missing_marker_is_an_isolation_error(self):
        kb = self.make_kb()
        (kb / ".dept-kb-root.json").unlink()
        findings = dept_lint.lint_kb(kb)
        self.assertIn("ISOLATION_ROOT", self.error_codes(findings))

    def test_escaping_symlink_is_reported_and_skipped_from_articles(self):
        kb = self.make_kb()
        outside = Path(tempfile.mkdtemp()) / "secret.md"
        self.addCleanup(shutil.rmtree, str(outside.parent), True)
        outside.write_text("# SECRET\n", encoding="utf-8")
        try:
            (kb / "wiki/leak.md").symlink_to(outside)
        except OSError:
            self.skipTest("symlinks unavailable")
        findings = dept_lint.lint_kb(kb)
        self.assertIn("ISOLATION_SYMLINK_ESCAPE", self.error_codes(findings))
        self.assertNotIn(kb / "wiki/leak.md", dept_lint.iter_articles(kb))

    def test_personal_kb_path_reference_is_reported(self):
        kb = self.make_kb()
        self.add_valid_article(kb)
        article = kb / "wiki/methods/示例方法.md"
        article.write_text(
            article.read_text(encoding="utf-8") + "\n另见 ~/workspace/kb 的同名页。\n",
            encoding="utf-8",
        )
        self.assertIn(
            "ISOLATION_PERSONAL_PATH", self.error_codes(dept_lint.lint_kb(kb))
        )

    def test_modified_raw_is_reported_but_untracked_raw_is_allowed(self):
        kb = self.make_kb()
        self.add_valid_article(kb)
        self.init_git(kb)
        raw = kb / "raw/test/2026-12-18-sample.md"
        raw.write_text(raw.read_text(encoding="utf-8") + "\n偷偷修改。\n", encoding="utf-8")
        findings = dept_lint.lint_kb(kb)
        self.assertIn("RAW_MODIFIED", self.error_codes(findings))

        kb2 = self.make_kb()
        self.add_valid_article(kb2)
        self.init_git(kb2)
        new_raw = kb2 / "raw/test/new-untracked.md"
        new_raw.write_text(RAW_TEXT, encoding="utf-8")
        findings2 = dept_lint.lint_kb(kb2)
        self.assertNotIn("RAW_MODIFIED", self.codes(findings2))
        self.assertIn("RAW_UNREFERENCED", self.codes(findings2))

    def test_article_metadata_and_draft_sensitivity_rules(self):
        kb = self.make_kb()
        self.add_valid_article(kb)
        article = kb / "wiki/methods/示例方法.md"
        text = article.read_text(encoding="utf-8")
        text = text.replace("> Owner: zengxinke\n", "")
        text = text.replace("> Status: 有效", "> Status: 草稿")
        text = text.replace("> Sensitivity: 内部", "> Sensitivity: 受限")
        text = text.replace("> Updated: 2026-12-18", "> Updated: 2026/12/18")
        article.write_text(text, encoding="utf-8")
        codes = self.error_codes(dept_lint.lint_kb(kb))
        self.assertIn("META_MISSING", codes)
        self.assertIn("STATUS_DRAFT_IN_WIKI", codes)
        self.assertIn("SENSITIVITY_NOT_TEAM", codes)
        self.assertIn("UPDATED_INVALID", codes)

    def test_placeholder_metadata_is_reported(self):
        kb = self.make_kb()
        self.add_valid_article(kb)
        article = kb / "wiki/methods/示例方法.md"
        text = article.read_text(encoding="utf-8").replace(
            "> Owner: zengxinke", "> Owner: {待补}"
        )
        article.write_text(text, encoding="utf-8")
        self.assertIn("META_PLACEHOLDER", self.error_codes(dept_lint.lint_kb(kb)))

    def test_raw_link_must_exist_and_stay_under_raw(self):
        kb = self.make_kb()
        self.add_valid_article(kb)
        article = kb / "wiki/methods/示例方法.md"
        text = article.read_text(encoding="utf-8")
        (kb / "raw/test/2026-12-18-sample.md").unlink()
        self.assertIn("RAW_LINK_MISSING", self.error_codes(dept_lint.lint_kb(kb)))
        article.write_text(
            text.replace("../../raw/test/2026-12-18-sample.md", "../../../README.md"),
            encoding="utf-8",
        )
        self.assertIn("RAW_LINK_OUTSIDE", self.error_codes(dept_lint.lint_kb(kb)))

    def test_index_must_list_articles_and_links_must_exist(self):
        kb = self.make_kb()
        self.add_valid_article(kb)
        index = kb / "wiki/index.md"
        index.write_text(
            "# Index\n\n- [幽灵](./methods/不存在.md)\n", encoding="utf-8"
        )
        codes = self.error_codes(dept_lint.lint_kb(kb))
        self.assertIn("INDEX_MISSING_ENTRY", codes)
        self.assertIn("INDEX_DEAD_LINK", codes)

    def test_drafts_are_not_published_articles_and_do_not_need_index(self):
        kb = self.make_kb()
        draft = kb / "drafts/轮廓仪二代/草稿.md"
        draft.parent.mkdir(parents=True)
        draft.write_text(ARTICLE_TEXT.replace("> Status: 有效", "> Status: 草稿"), encoding="utf-8")
        self.assertNotIn(draft, dept_lint.iter_articles(kb))
        self.assertEqual(self.error_codes(dept_lint.lint_kb(kb)), set())

    def test_cli_json_output(self):
        kb = self.make_kb()
        self.init_git(kb)
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = dept_lint.main(["--kb-dir", str(kb), "--json"])
        self.assertEqual(code, 0)
        payload = json.loads(out.getvalue())
        self.assertEqual((payload["errors"], payload["warnings"]), (0, 0))

    def test_cli_refuses_personal_root(self):
        personal = self.make_kb()
        out, err = io.StringIO(), io.StringIO()
        env = {"PERSONAL_KB_DIR": str(personal), "DEPT_KB_DIR": str(personal)}
        with patch.dict(os.environ, env), contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = dept_lint.main([])
        self.assertEqual(code, 1)
        self.assertIn("ISOLATION_ROOT", out.getvalue())


if __name__ == "__main__":
    unittest.main()

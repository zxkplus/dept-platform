from __future__ import annotations

import contextlib
import io
import json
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

import identity  # noqa: E402
import roster_admin  # noqa: E402


TAGS = {
    "optics": {
        "label": "光",
        "aliases": ["光学"],
        "keywords": ["光路", "镜头"],
        "guidance": "关注光路与成像。",
        "enabled": True,
    },
    "electrical": {
        "label": "电",
        "aliases": ["电气"],
        "keywords": ["电源"],
        "guidance": "关注电源与接线。",
        "enabled": True,
    },
    "software": {
        "label": "软",
        "aliases": ["软件"],
        "keywords": ["软件"],
        "guidance": "关注软件接口。",
        "enabled": True,
    },
    "testing": {
        "label": "测试",
        "aliases": [],
        "keywords": ["测试"],
        "guidance": "关注验收。",
        "enabled": False,
    },
}


PEOPLE = {
    "u-alice": {
        "username": "alice",
        "display_name": "Alice",
        "kb_role": "owner",
        "primary_tag": "optics",
        "additional_tags": ["electrical"],
        "active": True,
    },
    "u-bob": {
        "username": "bob",
        "display_name": "",
        "kb_role": "member",
        "primary_tag": "optics",
        "additional_tags": [],
        "active": True,
    },
    "u-carol": {
        "username": "carol",
        "display_name": "Carol",
        "kb_role": "member",
        "primary_tag": "optics",
        "additional_tags": [],
        "active": False,
    },
    "u-dave": {
        "username": "dave",
        "display_name": "Dave",
        "kb_role": "member",
        "primary_tag": "electrical",
        "additional_tags": [],
        "active": True,
    },
    "u-eve": {
        "username": "eve",
        "display_name": "Eve",
        "kb_role": "member",
        "primary_tag": "software",
        "additional_tags": ["electrical"],
        "active": True,
    },
    "u-frank": {
        "username": "frank",
        "display_name": "Frank",
        "kb_role": "member",
        "primary_tag": "testing",
        "additional_tags": [],
        "active": True,
    },
}


class FixtureMixin:
    def make_kb(self, tags=None, people=None) -> Path:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        kb = Path(tmp.name)
        (kb / "people").mkdir(parents=True)
        (kb / "wiki").mkdir()
        (kb / ".dept-kb-root.json").write_text(
            json.dumps({"schema_version": 1, "kind": "department-kb", "name": "test"}),
            encoding="utf-8",
        )
        (kb / "README.md").write_text("# test kb\n", encoding="utf-8")
        (kb / "wiki" / "sample.md").write_text("# Sample\n\n正文", encoding="utf-8")
        (kb / "people" / "tags.json").write_text(
            json.dumps({"schema_version": 1, "tags": tags if tags is not None else TAGS}, ensure_ascii=False),
            encoding="utf-8",
        )
        (kb / "people" / "roster.json").write_text(
            json.dumps(
                {"schema_version": 1, "people": people if people is not None else PEOPLE},
                ensure_ascii=False,
                indent=2,
            ),
            encoding="utf-8",
        )
        return kb


class IdentityDirectoryTests(FixtureMixin, unittest.TestCase):
    def test_load_valid_directory_and_resolve_tags(self):
        directory = identity.load_directory(self.make_kb())
        self.assertIn("optics", directory.tags)
        self.assertEqual(directory.tags["optics"].label, "光")
        self.assertEqual(directory.by_username("alice").user_id, "u-alice")
        self.assertEqual(identity.resolve_tag(directory, "光学").id, "optics")
        self.assertEqual(identity.resolve_tag(directory, "光").id, "optics")
        self.assertEqual(identity.resolve_tag(directory, "software").id, "software")
        self.assertIsNone(identity.resolve_tag(directory, "不存在"))

    def test_missing_or_broken_files_degrade_to_empty(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        directory = identity.load_directory(Path(tmp.name))
        self.assertEqual(dict(directory.tags), {})
        self.assertEqual(dict(directory.people), {})

        kb = self.make_kb()
        (kb / "people" / "roster.json").write_text("{not-json", encoding="utf-8")
        directory = identity.load_directory(kb)
        self.assertIn("optics", directory.tags)
        self.assertEqual(dict(directory.people), {})

    def test_invalid_entries_are_skipped_not_fatal(self):
        kb = self.make_kb(
            tags={
                "bad": {"label": "", "enabled": True},
                "optics": TAGS["optics"],
                "not-a-dict": "x",
            },
            people={
                "u-1": {"username": "hasbadrole", "kb_role": "root", "primary_tag": "optics"},
                "u-2": {"primary_tag": "optics"},
            },
        )
        directory = identity.load_directory(kb)
        self.assertEqual(set(directory.tags), {"optics"})
        self.assertEqual(set(directory.people), {"u-1"})
        self.assertEqual(directory.people["u-1"].kb_role, "member")

    def test_identity_context_primary_and_additional(self):
        directory = identity.load_directory(self.make_kb())
        ctx = identity.identity_context_for(directory, "u-alice")
        self.assertIsNotNone(ctx)
        self.assertEqual(ctx.summary, "光（主）、电（附）")
        self.assertIn("主标签：光", ctx.prompt)
        self.assertIn("附标签：电", ctx.prompt)
        self.assertIn("关注光路与成像。", ctx.prompt)
        self.assertIn("证据标准", ctx.prompt)
        self.assertIn("光（主）、电（附）", ctx.fallback_note)
        self.assertEqual(ctx.tag_labels, ("光", "电"))

    def test_identity_context_missing_inactive_or_disabled(self):
        directory = identity.load_directory(self.make_kb())
        self.assertIsNone(identity.identity_context_for(directory, "u-carol"))
        self.assertIsNone(identity.identity_context_for(directory, "no-such-user"))
        self.assertIsNone(identity.identity_context_for(directory, None))
        # Primary tag "testing" is disabled, so it must not shape answers.
        self.assertIsNone(identity.identity_context_for(directory, "u-frank"))

    def test_matching_tags_uses_enabled_keywords_only(self):
        directory = identity.load_directory(self.make_kb())
        self.assertEqual(
            [tag.id for tag in identity.matching_tags(directory, "这个光路有杂散光")],
            ["optics"],
        )
        self.assertEqual(identity.matching_tags(directory, "测试怎么验收"), [])
        self.assertEqual(identity.matching_tags(directory, "今天天气不错"), [])

    def test_suggest_peers_is_deterministic_and_skips_self_and_inactive(self):
        directory = identity.load_directory(self.make_kb())
        suggestions = identity.suggest_peers(directory, "u-alice", "光路有杂散光")
        self.assertEqual([item.username for item in suggestions], ["bob"])
        self.assertEqual(suggestions[0].tag_label, "光")

        # The asker themself is not suggested; the inactive carol is also skipped.
        suggestions = identity.suggest_peers(directory, "u-bob", "光路有杂散光")
        self.assertEqual([item.username for item in suggestions], ["alice"])

    def test_suggest_peers_orders_primary_before_additional_and_respects_limit(self):
        directory = identity.load_directory(self.make_kb())
        suggestions = identity.suggest_peers(directory, "u-bob", "电源问题", limit=5)
        self.assertEqual([item.username for item in suggestions], ["dave", "alice", "eve"])
        suggestions = identity.suggest_peers(directory, "u-bob", "光路和电源", limit=2)
        self.assertEqual([item.username for item in suggestions], ["alice", "dave"])

    def test_suggest_peers_empty_without_keyword_hit(self):
        directory = identity.load_directory(self.make_kb())
        self.assertEqual(identity.suggest_peers(directory, "u-alice", "今天天气不错"), [])
        self.assertEqual(identity.format_peer_block([]), "")
        block = identity.format_peer_block(
            [identity.PeerSuggestion("u-bob", "bob", "bob", "optics", "光")]
        )
        self.assertIn("- bob（光）", block)
        self.assertNotIn("@bob", block)

    def test_people_directory_is_not_a_knowledge_document(self):
        # Stub optional network deps so this unit test runs with stdlib on a laptop.
        if "requests" not in sys.modules:
            try:
                import requests  # noqa: F401
            except ModuleNotFoundError:
                sys.modules["requests"] = types.ModuleType("requests")
        if "websocket" not in sys.modules:
            try:
                import websocket  # noqa: F401
            except ModuleNotFoundError:
                sys.modules["websocket"] = types.ModuleType("websocket")
        import superagent_bot

        kb = self.make_kb()
        paths = [doc.path for doc in superagent_bot.load_documents(kb)]
        self.assertIn("wiki/sample.md", paths)
        self.assertFalse(any(path.startswith("people/") for path in paths))


class RosterAdminTests(FixtureMixin, unittest.TestCase):
    def run_cli(self, args: list[str], kb: Path) -> tuple[int, str, str]:
        out, err = io.StringIO(), io.StringIO()
        env = {"DEPT_KB_DIR": str(kb)}
        with patch.dict("os.environ", env, clear=False), contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = roster_admin.main(args)
        return code, out.getvalue(), err.getvalue()

    def read_roster(self, kb: Path) -> dict:
        return json.loads((kb / "people" / "roster.json").read_text(encoding="utf-8"))["people"]

    def test_list_and_set_tags_and_clear(self):
        kb = self.make_kb()
        code, out, _ = self.run_cli(["list"], kb)
        self.assertEqual(code, 0)
        self.assertIn("alice", out)
        self.assertIn("光", out)

        code, out, _ = self.run_cli(
            ["set-tags", "bob", "--primary", "软", "--additional", "电，光"], kb
        )
        self.assertEqual(code, 0)
        bob = self.read_roster(kb)["u-bob"]
        self.assertEqual(bob["primary_tag"], "software")
        self.assertEqual(bob["additional_tags"], ["electrical", "optics"])

        code, out, _ = self.run_cli(["clear-tags", "bob"], kb)
        self.assertEqual(code, 0)
        bob = self.read_roster(kb)["u-bob"]
        self.assertIsNone(bob["primary_tag"])
        self.assertEqual(bob["additional_tags"], [])

    def test_set_tags_rejects_unknown_or_disabled_tag_without_writing(self):
        kb = self.make_kb()
        before = (kb / "people" / "roster.json").read_text(encoding="utf-8")
        code, _, err = self.run_cli(["set-tags", "bob", "--primary", "不存在"], kb)
        self.assertEqual(code, 1)
        self.assertIn("未知标签", err)
        code, _, err = self.run_cli(["set-tags", "bob", "--primary", "测试"], kb)
        self.assertEqual(code, 1)
        self.assertIn("未启用", err)
        self.assertEqual(before, (kb / "people" / "roster.json").read_text(encoding="utf-8"))

    def test_last_owner_cannot_be_demoted_or_deactivated(self):
        kb = self.make_kb()
        code, _, err = self.run_cli(["set-role", "alice", "member"], kb)
        self.assertEqual(code, 1)
        self.assertIn("最后一个", err)
        code, _, err = self.run_cli(["deactivate", "alice"], kb)
        self.assertEqual(code, 1)
        self.assertIn("最后一个", err)
        self.assertEqual(self.read_roster(kb)["u-alice"]["kb_role"], "owner")

        code, _, _ = self.run_cli(["set-role", "bob", "owner"], kb)
        self.assertEqual(code, 0)
        code, _, _ = self.run_cli(["set-role", "alice", "member"], kb)
        self.assertEqual(code, 0)
        self.assertEqual(self.read_roster(kb)["u-alice"]["kb_role"], "member")

    def test_deactivate_and_activate(self):
        kb = self.make_kb()
        code, _, _ = self.run_cli(["deactivate", "bob"], kb)
        self.assertEqual(code, 0)
        self.assertFalse(self.read_roster(kb)["u-bob"]["active"])
        code, _, _ = self.run_cli(["activate", "bob"], kb)
        self.assertEqual(code, 0)
        self.assertTrue(self.read_roster(kb)["u-bob"]["active"])


if __name__ == "__main__":
    unittest.main()

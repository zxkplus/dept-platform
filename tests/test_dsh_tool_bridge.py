from __future__ import annotations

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
BOT_DIR = ROOT / "bot"
if str(BOT_DIR) not in sys.path:
    sys.path.insert(0, str(BOT_DIR))

import code_runner  # noqa: E402
import dsh_tool_bridge as bridge  # noqa: E402


def base_env(**extra: str) -> dict[str, str]:
    env = {
        "PATH": os.environ.get("PATH", ""),
        "HOME": os.environ.get("HOME", "/tmp"),
        "LANG": os.environ.get("LANG", "C.UTF-8"),
    }
    env.update(extra)
    return env


def run_bridge(payload: object, *, env: dict[str, str] | None = None) -> tuple[int, dict, str]:
    text = payload if isinstance(payload, str) else json.dumps(payload, ensure_ascii=False)
    result = subprocess.run(
        [sys.executable, "-E", "-s", "-B", str(BOT_DIR / "dsh_tool_bridge.py")],
        input=text.encode("utf-8"),
        capture_output=True,
        env=env if env is not None else base_env(),
        timeout=30,
        check=False,
    )
    stdout = result.stdout.decode("utf-8").strip()
    response = json.loads(stdout) if stdout else {}
    return result.returncode, response, result.stderr.decode("utf-8", "replace")


class BridgeProtocolTests(unittest.TestCase):
    def test_malformed_and_invalid_requests_return_structured_errors(self) -> None:
        code, response, _ = run_bridge("{not json")
        self.assertEqual(code, 0)
        self.assertEqual(response["ok"], False)
        self.assertEqual(response["error"]["code"], "invalid")

        for payload in (
            {"v": 2, "op": "code.repo_info", "args": {}},
            {"v": 1, "op": "nope", "args": {}},
            {"v": 1, "op": "code.search", "args": []},
            {"v": 1, "op": "code.search", "args": {"query": ""}},
        ):
            code, response, _ = run_bridge(payload)
            self.assertEqual(code, 0, payload)
            self.assertEqual(response["ok"], False, payload)
            self.assertEqual(response["error"]["code"], "invalid", payload)

    def test_unconfigured_backends_are_unavailable(self) -> None:
        for payload in (
            {"v": 1, "op": "code.repo_info", "args": {}},
            {"v": 1, "op": "device.system_status", "args": {}},
            {"v": 1, "op": "python.run", "args": {"code": "print(1)", "artifact_dir": "/tmp"}},
        ):
            code, response, _ = run_bridge(payload)
            self.assertEqual(code, 0)
            self.assertEqual(response["ok"], False, payload)
            self.assertEqual(response["error"]["code"], "unavailable", payload)

    def test_chat_extract_text_blackbox(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            source = root / "note.txt"
            source.write_text("附件正文：青色云雀-8432", encoding="utf-8")
            code, response, _ = run_bridge(
                {
                    "v": 1,
                    "op": "chat.extract_text",
                    "args": {
                        "path": str(source),
                        "allowed_root": str(root),
                        "name": "note.txt",
                        "extension": "txt",
                        "display_path": ".dsh/im/abcdef12/note.txt",
                    },
                }
            )
            self.assertEqual(code, 0)
            self.assertEqual(response["ok"], True, response)
            result = response["result"]
            self.assertEqual(result["text"], "附件正文：青色云雀-8432")
            self.assertEqual(result["note"], "")
            self.assertEqual(result["path"], ".dsh/im/abcdef12/note.txt")

            outside = root.parent / "outside.txt"
            code, response, _ = run_bridge(
                {
                    "v": 1,
                    "op": "chat.extract_text",
                    "args": {"path": str(outside), "allowed_root": str(root)},
                }
            )
            self.assertEqual(response["error"]["code"], "invalid")


@unittest.skipUnless(shutil.which("git"), "git is required")
class CodeBridgeIntegrationTests(unittest.TestCase):
    def test_real_git_mirror_through_bridge(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp) / "mirror"
            repo = root / "measure_project"
            (repo / "src").mkdir(parents=True)
            (repo / "src" / "needle.py").write_text(
                "# 示例\n\ndef needle(value: int) -> int:\n    return value + 41\n", encoding="utf-8",
            )
            (repo / ".env").write_text("TOP_SECRET=1\nneedle=hidden\n", encoding="utf-8")
            subprocess.run(["git", "init", "-q"], cwd=repo, check=True)
            subprocess.run(["git", "config", "user.name", "Test"], cwd=repo, check=True)
            subprocess.run(["git", "config", "user.email", "test@example.invalid"], cwd=repo, check=True)
            subprocess.run(["git", "add", "."], cwd=repo, check=True)
            subprocess.run(["git", "commit", "-qm", "init"], cwd=repo, check=True)
            env = base_env(DEPT_CODE_DIR=str(root))

            code, info, _ = run_bridge({"v": 1, "op": "code.repo_info", "args": {}}, env=env)
            self.assertEqual(code, 0)
            self.assertEqual(info["ok"], True, info)
            self.assertEqual([item["repo"] for item in info["result"]["repos"]], ["measure_project"])
            commit = info["result"]["repos"][0]["commit"]

            code, search, _ = run_bridge(
                {"v": 1, "op": "code.search", "args": {"query": "needle", "repo": "measure_project"}}, env=env,
            )
            self.assertEqual(search["ok"], True, search)
            self.assertEqual(search["result"]["count"], 1)
            hit = search["result"]["results"][0]
            self.assertEqual((hit["repo"], hit["path"], hit["line"]), ("measure_project", "src/needle.py", 3))
            self.assertNotIn(".env", json.dumps(search["result"]))

            code, read, _ = run_bridge(
                {
                    "v": 1,
                    "op": "code.read",
                    "args": {"repo": "measure_project", "path": "src/needle.py", "start_line": 1, "end_line": 5},
                },
                env=env,
            )
            self.assertEqual(read["ok"], True, read)
            self.assertEqual(read["result"]["commit"], commit)
            self.assertIn("4:     return value + 41", read["result"]["text"])

            code, secret, _ = run_bridge(
                {"v": 1, "op": "code.read", "args": {"repo": "measure_project", "path": ".env"}}, env=env,
            )
            self.assertEqual(secret["error"]["code"], "invalid")

            code, listing, _ = run_bridge(
                {"v": 1, "op": "code.list_files", "args": {"repo": "measure_project", "prefix": "src"}}, env=env,
            )
            self.assertEqual(listing["result"]["files"], ["src/needle.py"])

            code, missing, _ = run_bridge(
                {"v": 1, "op": "code.repo_info", "args": {"repo": "srv-profilometer-measurement"}}, env=env,
            )
            self.assertEqual(missing["error"]["code"], "unavailable")


class BridgeHandlerTests(unittest.TestCase):
    def setUp(self) -> None:
        self._temp = tempfile.TemporaryDirectory()
        self.root = Path(self._temp.name)
        self.artifact_dir = self.root / "artifact"
        self.artifact_dir.mkdir()

    def tearDown(self) -> None:
        self._temp.cleanup()

    def test_code_dispatch_and_error_mapping(self) -> None:
        class FakeAccess:
            def search(self, query, repo=None, max_results=12):
                return [FakeHit(repo or "measure_project", "a.py", 1, query)]

            def read_file(self, repo, path, start, end):
                return {"repo": repo, "path": path, "commit": "c", "start_line": start, "end_line": end,
                        "total_lines": 10, "truncated": False, "text": "1: x"}

            def list_files(self, repo, prefix, limit):
                return {"repo": repo, "files": ["a.py"], "truncated": False, "total": 1}

            def repo_info(self, repo=None):
                return [{"repo": repo or "measure_project", "commit": "c", "commit_date": "2026-01-01", "subject": "s"}]

        with patch.object(bridge.code_access, "code_access_from_env", return_value=FakeAccess()):
            search = bridge.handle_request({"v": 1, "op": "code.search", "args": {"query": "x", "max_results": 3}})
            self.assertEqual(search["ok"], True)
            self.assertEqual(search["result"]["results"][0]["text"], "x")
            read = bridge.handle_request({"v": 1, "op": "code.read", "args": {"repo": "measure_project", "path": "a.py"}})
            self.assertEqual(read["result"]["text"], "1: x")
            self.assertEqual(bridge.handle_request({"v": 1, "op": "code.search", "args": {"query": "x", "max_results": 0}})["error"]["code"], "invalid")

        class Boom:
            def __init__(self, message):
                self.message = message

            def search(self, *args, **kwargs):
                raise bridge.code_access.CodeAccessError(self.message)

        for message, expected in (
            ("repository not available: x", "unavailable"),
            ("git read command timed out", "timeout"),
            ("file not found in HEAD: x", "invalid"),
            ("git grep failed: boom", "backend"),
        ):
            with patch.object(bridge.code_access, "code_access_from_env", return_value=Boom(message)):
                response = bridge.handle_request({"v": 1, "op": "code.search", "args": {"query": "x"}})
            self.assertEqual(response["error"]["code"], expected, message)

        with patch.object(bridge.code_access, "code_access_from_env", return_value=None):
            self.assertEqual(bridge.handle_request({"v": 1, "op": "code.repo_info", "args": {}})["error"]["code"], "unavailable")

    def test_python_run_collects_images_and_cleans_workdir(self) -> None:
        workdir = Path(tempfile.mkdtemp(prefix="mm-fake-python-"))
        image_path = workdir / "chart.png"
        image_path.write_bytes(b"fake-png")

        class FakeRunner:
            def run(self, code, timeout):
                token = code_runner.code_artifacts.get()
                token.append(code_runner.GeneratedImage(
                    path=image_path, name="chart.png", mime_type="image/png", width=640, height=480, workdir=workdir,
                ))
                return {"ok": True, "exit_code": 0, "stdout": "done", "stderr": "",
                        "images": [{"name": "chart.png", "mime_type": "image/png", "width": 640, "height": 480}]}

        with patch.object(bridge.code_runner, "code_runner_from_env", return_value=FakeRunner()):
            response = bridge.handle_request({
                "v": 1, "op": "python.run",
                "args": {"code": "print('x')", "timeout": 5, "artifact_dir": str(self.artifact_dir)},
            })
        self.assertEqual(response["ok"], True, response)
        result = response["result"]
        self.assertTrue(result["ok"])
        self.assertEqual(result["exit_code"], 0)
        self.assertEqual(result["images"], [{
            "name": "chart.png", "mime_type": "image/png", "width": 640, "height": 480, "path": "chart.png",
        }])
        self.assertEqual((self.artifact_dir / "chart.png").read_bytes(), b"fake-png")
        self.assertEqual((self.artifact_dir / "chart.png").stat().st_mode & 0o777, 0o600)
        self.assertFalse(workdir.exists())

        with patch.object(bridge.code_runner, "code_runner_from_env", return_value=None):
            unavailable = bridge.handle_request({
                "v": 1, "op": "python.run", "args": {"code": "print(1)", "artifact_dir": str(self.artifact_dir)},
            })
        self.assertEqual(unavailable["error"]["code"], "unavailable")
        bad = bridge.handle_request({
            "v": 1, "op": "python.run", "args": {"code": "print(1)", "artifact_dir": str(self.root / "missing")},
        })
        self.assertEqual(bad["error"]["code"], "invalid")

    def test_chat_extract_extracts_docx_and_rejects_non_text_outside_or_too_large(self) -> None:
        try:
            import docx
        except ModuleNotFoundError:
            self.skipTest("python-docx is not installed")
        document = docx.Document()
        document.add_paragraph("文档正文：橙色狐狸-5521")
        path = self.root / "report.docx"
        document.save(path)

        response = bridge.handle_request({
            "v": 1, "op": "chat.extract_text",
            "args": {"path": str(path), "allowed_root": str(self.root), "name": "report.docx", "extension": "docx"},
        })
        self.assertEqual(response["ok"], True, response)
        self.assertIn("橙色狐狸-5521", response["result"]["text"])
        self.assertEqual(response["result"]["note"], "")
        self.assertEqual(response["result"]["bytes"], path.stat().st_size)

        outside_dir = Path(tempfile.mkdtemp(prefix="mm-outside-"))
        outside = outside_dir / "secret.txt"
        outside.write_text("outside", encoding="utf-8")
        try:
            bad = bridge.handle_request({
                "v": 1, "op": "chat.extract_text",
                "args": {"path": str(outside), "allowed_root": str(self.root)},
            })
            self.assertEqual(bad["error"]["code"], "invalid")
        finally:
            shutil.rmtree(outside_dir, ignore_errors=True)

        big = self.root / "big.txt"
        big.write_text("x" * 100, encoding="utf-8")
        limited = bridge.handle_request({
            "v": 1, "op": "chat.extract_text",
            "args": {"path": str(big), "allowed_root": str(self.root)},
            "limits": {"maxAttachmentBytes": 10},
        })
        self.assertEqual(limited["error"]["code"], "limit")

        image = self.root / "photo.png"
        image.write_bytes(b"not-an-image")
        note = bridge.handle_request({
            "v": 1, "op": "chat.extract_text",
            "args": {"path": str(image), "allowed_root": str(self.root), "extension": "png"},
        })
        self.assertEqual(note["ok"], True)
        self.assertIn("图片", note["result"]["note"])

    def test_chat_extract_supports_pptx_xlsx_and_pdf(self) -> None:
        try:
            from pptx import Presentation
            from openpyxl import Workbook
            from pypdf import PdfWriter
            from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject
        except ModuleNotFoundError as exc:
            self.skipTest(f"attachment library not installed: {exc}")

        presentation = Presentation()
        slide = presentation.slides.add_slide(presentation.slide_layouts[6])
        textbox = slide.shapes.add_textbox(0, 0, 100, 100)
        textbox.text = "PPTX 正文：蓝色鲸鱼-7001"
        pptx_path = self.root / "deck.pptx"
        presentation.save(pptx_path)

        workbook = Workbook()
        sheet = workbook.active
        sheet.title = "数据"
        sheet["A1"] = "XLSX 正文：绿色海豚-7002"
        xlsx_path = self.root / "sheet.xlsx"
        workbook.save(xlsx_path)

        writer = PdfWriter()
        page = writer.add_blank_page(width=200, height=200)
        font = DictionaryObject({
            NameObject("/Type"): NameObject("/Font"),
            NameObject("/Subtype"): NameObject("/Type1"),
            NameObject("/BaseFont"): NameObject("/Helvetica"),
        })
        page[NameObject("/Resources")] = DictionaryObject({
            NameObject("/Font"): DictionaryObject({NameObject("/F1"): writer._add_object(font)}),
        })
        stream = DecodedStreamObject()
        stream.set_data(b"BT /F1 12 Tf 20 100 Td (PDF red-fox-7003) Tj ET")
        page[NameObject("/Contents")] = writer._add_object(stream)
        pdf_path = self.root / "report.pdf"
        with pdf_path.open("wb") as handle:
            writer.write(handle)

        for path, marker in (
            (pptx_path, "蓝色鲸鱼-7001"),
            (xlsx_path, "绿色海豚-7002"),
            (pdf_path, "red-fox-7003"),
        ):
            response = bridge.handle_request({
                "v": 1, "op": "chat.extract_text",
                "args": {
                    "path": str(path), "allowed_root": str(self.root),
                    "name": path.name, "extension": path.suffix.lstrip("."),
                },
            })
            self.assertEqual(response["ok"], True, (path.name, response))
            self.assertEqual(response["result"]["note"], "", path.name)
            self.assertIn(marker, response["result"]["text"], path.name)


class DeviceBridgeTests(unittest.TestCase):
    class FakeDevice:
        def __init__(self):
            self.calls = []

        def fetched_at(self):
            return "2026-01-01T00:00:00+08:00"

        def system_status(self):
            return {"version": "1.2.3"}

        def docker_ps(self):
            return "profilometer-measurement|Up|img"

        def docker_logs(self, container, tail):
            self.calls.append(("docker_logs", container, tail))
            return "line-1\nline-2"

        def disk(self):
            return "df output"

        def uptime(self):
            return "up 1 day"

        def list_models(self):
            return {"total": 1, "items": [{"id": "m1"}]}

        def list_runs(self, model_id, limit):
            self.calls.append(("list_runs", model_id, limit))
            return {"model_id": model_id, "total": 1, "items": []}

        def get_run(self, run_id, tail_logs):
            self.calls.append(("get_run", run_id, tail_logs))
            return {"id": run_id, "logs_count": 2}

        def get_gantt_data(self, run_id):
            self.calls.append(("get_gantt_data", run_id))
            return {"run_id": run_id, "included_calls": 0, "calls": []}

        def get_model_summary(self, model_id):
            self.calls.append(("get_model_summary", model_id))
            return {"id": model_id, "revision": 81}

        def read_model_path(self, model_id, path):
            self.calls.append(("read_model_path", model_id, path))
            return {"model_id": model_id, "path": path, "value": 1}

        def update_model(self, model_id, expected_revision, changes, dry_run=False):
            self.calls.append(("update_model", model_id, expected_revision, changes, dry_run))
            return {"model_id": model_id, "revision": expected_revision, "changed": True,
                    "dry_run": dry_run, "changes": []}

        def trial_model(self, model_id, run_id, role, image_index=None, item_id="", changes=None, job_kind=""):
            self.calls.append(("trial_model", model_id, run_id, role, image_index, item_id, changes, job_kind))
            return {"model_id": model_id, "run_id": run_id, "role": role, "trial_project_id": "trial-1",
                    "job_id": "job-1", "job_state": "succeeded", "targets": []}

    def setUp(self) -> None:
        self.device = self.FakeDevice()
        self.patch_device = patch.object(
            bridge.device_access, "device_access_from_env", return_value=self.device,
        )
        self.patch_device.start()
        self.addCleanup(self.patch_device.stop)
        self.write_env = patch.dict(os.environ, {"SUPERAGENT_WRITE_USERS": "alice"})
        self.write_env.start()
        self.addCleanup(self.write_env.stop)

    def test_read_tools_dispatch_and_keep_deploy1_payload_shape(self) -> None:
        status = bridge.handle_request({"v": 1, "op": "device.system_status", "args": {}})
        self.assertEqual(status["ok"], True)
        self.assertEqual(status["result"]["tool"], "deploy1_system_status")
        self.assertEqual(status["result"]["device"], "deploy_1")
        self.assertEqual(status["result"]["fetched_at"], "2026-01-01T00:00:00+08:00")
        self.assertEqual(status["result"]["data"], {"version": "1.2.3"})

        logs = bridge.handle_request({
            "v": 1, "op": "device.docker_logs",
            "args": {"container": "measure-v2", "tail": 5},
        })
        self.assertEqual(logs["result"]["tool"], "deploy1_docker_logs")
        self.assertEqual(logs["result"]["container"], "measure-v2")
        self.assertIn("line-1", logs["result"]["logs"])
        self.assertIn(("docker_logs", "measure-v2", 5), self.device.calls)

        runs = bridge.handle_request({"v": 1, "op": "device.list_runs", "args": {"model_id": "m1", "limit": 3}})
        self.assertEqual(runs["result"]["tool"], "deploy1_list_runs")
        self.assertIn(("list_runs", "m1", 3), self.device.calls)
        run = bridge.handle_request({"v": 1, "op": "device.get_run", "args": {"run_id": "r1", "tail_logs": 2}})
        self.assertEqual(run["result"]["id"], "r1")
        self.assertIn(("get_run", "r1", 2), self.device.calls)
        gantt = bridge.handle_request({"v": 1, "op": "device.gantt_data", "args": {"run_id": "r1"}})
        self.assertEqual(gantt["result"]["tool"], "deploy1_get_gantt_data")
        self.assertIn(("get_gantt_data", "r1"), self.device.calls)
        model = bridge.handle_request({"v": 1, "op": "device.get_model", "args": {"model_id": "m1"}})
        self.assertEqual(model["result"]["revision"], 81)
        read = bridge.handle_request({
            "v": 1, "op": "device.read_model",
            "args": {"model_id": "m1", "path": "/localization/algorithm/edit"},
        })
        self.assertEqual(read["result"]["tool"], "deploy1_read_model")
        self.assertIn(("read_model_path", "m1", "/localization/algorithm/edit"), self.device.calls)

    def test_write_requires_actor_and_write_users_even_for_dry_run(self) -> None:
        request = {
            "v": 1, "op": "device.update_model",
            "args": {"model_id": "m1", "expected_revision": 81, "dry_run": True,
                     "changes": [{"path": "/name", "value": "new"}]},
        }
        for actor in (None, {}, {"mattermostUserId": "bob"}, {"mattermostUserId": "bad id"}):
            response = bridge.handle_request({**request, **({"actor": actor} if actor is not None else {})})
            self.assertEqual(response["error"]["code"], "unauthorized", actor)
        self.assertEqual(self.device.calls, [])

        trial_request = {
            "v": 1, "op": "device.trial_model",
            "args": {"model_id": "m1", "run_id": "r1", "role": "localization"},
        }
        for actor in (None, {"mattermostUserId": "bob"}):
            response = bridge.handle_request({**trial_request, **({"actor": actor} if actor is not None else {})})
            self.assertEqual(response["error"]["code"], "unauthorized", actor)
        self.assertEqual(self.device.calls, [])

    def test_authorized_write_and_trial_forward_arguments_and_actor(self) -> None:
        actor = {"mattermostUserId": "alice"}
        changes = [{"path": "/name", "value": "trial-name"}]
        update = bridge.handle_request({
            "v": 1, "op": "device.update_model", "actor": actor,
            "args": {"model_id": "m1", "expected_revision": 81, "dry_run": True, "changes": changes},
        })
        self.assertEqual(update["ok"], True, update)
        self.assertEqual(update["result"]["tool"], "deploy1_update_model")
        self.assertEqual(update["result"]["device"], "deploy_1")
        self.assertIn(("update_model", "m1", 81, changes, True), self.device.calls)

        trial = bridge.handle_request({
            "v": 1, "op": "device.trial_model", "actor": actor,
            "args": {"model_id": "m1", "run_id": "r1", "role": "measurement",
                     "image_index": 0, "item_id": "tooth-outer", "changes": changes, "job_kind": "run"},
        })
        self.assertEqual(trial["ok"], True, trial)
        self.assertEqual(trial["result"]["tool"], "deploy1_trial_model")
        self.assertEqual(trial["result"]["trial_project_id"], "trial-1")
        self.assertIn(
            ("trial_model", "m1", "r1", "measurement", 0, "tooth-outer", changes, "run"),
            self.device.calls,
        )
        self.assertEqual(sum(1 for call in self.device.calls if call[0] == "trial_model"), 1)

    def test_write_validation_missing_revision_or_protected_field_maps_to_invalid(self) -> None:
        actor = {"mattermostUserId": "alice"}
        no_revision = bridge.handle_request({
            "v": 1, "op": "device.update_model", "actor": actor,
            "args": {"model_id": "m1", "changes": [{"path": "/name", "value": "x"}]},
        })
        self.assertEqual(no_revision["error"]["code"], "invalid")
        bad_changes = bridge.handle_request({
            "v": 1, "op": "device.update_model", "actor": actor,
            "args": {"model_id": "m1", "expected_revision": 81, "changes": []},
        })
        self.assertEqual(bad_changes["error"]["code"], "invalid")
        bad_container = bridge.handle_request({
            "v": 1, "op": "device.docker_logs", "args": {"container": "other"},
        })
        self.assertEqual(bad_container["error"]["code"], "invalid")
        self.assertEqual(self.device.calls, [])

    def test_real_device_access_rejects_protected_field_and_dry_run_does_not_write(self) -> None:
        from device_access import DeviceAccess

        model = {
            "id": "m1", "name": "old", "revision": 7, "items": [{"id": "tooth-outer", "name": "t"}],
            "bottleHeight": 10,
        }
        device = DeviceAccess(host="deploy1.invalid", user="u", http_base="http://deploy1.invalid",
                              backup_dir=tempfile.mkdtemp())
        actor = {"mattermostUserId": "alice"}
        with patch.object(bridge.device_access, "device_access_from_env", return_value=device), \
                patch.object(device, "_http_get", return_value=model), \
                patch.object(device, "_http_put") as put, \
                patch.object(device, "_backup_model") as backup:
            protected = bridge.handle_request({
                "v": 1, "op": "device.update_model", "actor": actor,
                "args": {"model_id": "m1", "expected_revision": 7,
                         "changes": [{"path": "/items/0/id", "value": "hacked"}]},
            })
            self.assertEqual(protected["error"]["code"], "invalid", protected)
            put.assert_not_called()
            backup.assert_not_called()

            dry = bridge.handle_request({
                "v": 1, "op": "device.update_model", "actor": actor,
                "args": {"model_id": "m1", "expected_revision": 7, "dry_run": True,
                         "changes": [{"path": "/name", "value": "new"}]},
            })
            self.assertEqual(dry["ok"], True, dry)
            self.assertEqual(dry["result"]["dry_run"], True)
            self.assertEqual(dry["result"]["changed"], True)
            put.assert_not_called()
            backup.assert_not_called()

            conflict_model = {**model, "revision": 8}
            with patch.object(device, "_http_get", return_value=conflict_model):
                conflict = bridge.handle_request({
                    "v": 1, "op": "device.update_model", "actor": actor,
                    "args": {"model_id": "m1", "expected_revision": 7, "dry_run": True,
                             "changes": [{"path": "/name", "value": "new"}]},
                })
            self.assertEqual(conflict["error"]["code"], "conflict", conflict)

# Small helper kept at module level so the fake accessor above stays readable.
class FakeHit:
    def __init__(self, repo, path, line, text):
        self._data = {"repo": repo, "path": path, "line": line, "text": text}

    def as_dict(self):
        return self._data


if __name__ == "__main__":
    unittest.main()

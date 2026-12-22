from __future__ import annotations

import copy
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
BOT_DIR = ROOT / "bot"
if str(BOT_DIR) not in sys.path:
    sys.path.insert(0, str(BOT_DIR))

import superagent_bot  # noqa: E402
from device_access import DeviceAccess, DeviceAccessError  # noqa: E402


def sample_model() -> dict:
    return {
        "id": "model-1",
        "name": "测试配方",
        "revision": 81,
        "items": [
            {
                "id": "mouth",
                "name": "瓶口内径",
                "kind": "mouth",
                "teaching": {"asset": "x"},
                "algorithm": {
                    "edit": {
                        "localization": {
                            "search": {
                                "region": {"x": 1},
                                "scoreThreshold": 0.7,
                            }
                        }
                    }
                },
            }
        ],
    }


class DeviceAccessModelTests(unittest.TestCase):
    def setUp(self):
        self.device = DeviceAccess(
            host="127.0.0.1",
            user="industai",
            http_base="http://127.0.0.1:6510/api/measurement/v1",
            backup_dir=tempfile.mkdtemp(),
        )

    def test_model_summary_exposes_search_pointer_paths(self):
        summary = self.device._model_summary(sample_model())
        self.assertEqual(summary["revision"], 81)
        self.assertEqual(summary["items"][0]["index"], 0)
        paths = [item["path"] for item in summary["search_parameters"]]
        self.assertIn("/items/0/algorithm/edit/localization/search", paths)

    def test_update_model_dry_run_returns_diff_without_writing(self):
        model = sample_model()
        with patch.object(self.device, "_http_get", return_value=model), patch.object(
            self.device, "_http_put"
        ) as put:
            result = self.device.update_model(
                "model-1",
                81,
                [
                    {
                        "path": "/items/0/algorithm/edit/localization/search/region/x",
                        "value": 2,
                    }
                ],
                dry_run=True,
            )
        self.assertTrue(result["changed"])
        self.assertTrue(result["dry_run"])
        self.assertEqual(result["changes"][0]["old"], 1)
        self.assertEqual(result["changes"][0]["new"], 2)
        put.assert_not_called()

    def test_update_model_saves_with_backup_and_new_revision(self):
        model = sample_model()
        saved = copy.deepcopy(model)
        saved["revision"] = 82
        with patch.object(self.device, "_http_get", return_value=model), patch.object(
            self.device, "_backup_model", return_value="/tmp/backup.json"
        ) as backup, patch.object(self.device, "_http_put", return_value=saved) as put:
            result = self.device.update_model(
                "model-1",
                81,
                [
                    {
                        "path": "/items/0/algorithm/edit/localization/search/scoreThreshold",
                        "value": 0.6,
                    }
                ],
            )
        self.assertEqual(result["after_revision"], 82)
        self.assertEqual(result["backup"], "/tmp/backup.json")
        backup.assert_called_once()
        put.assert_called_once()
        sent = put.call_args.args[1]
        self.assertEqual(
            sent["items"][0]["algorithm"]["edit"]["localization"]["search"]["scoreThreshold"],
            0.6,
        )

    def test_update_model_rejects_stale_revision(self):
        with patch.object(self.device, "_http_get", return_value=sample_model()):
            with self.assertRaises(DeviceAccessError):
                self.device.update_model(
                    "model-1",
                    80,
                    [{"path": "/name", "value": "x"}],
                )

    def test_update_model_rejects_protected_and_whole_recipe_fields(self):
        model = sample_model()
        for path in (
            "/id",
            "/revision",
            "/items/0/teaching",
            "/items/0/algorithm",
            "/localization",
        ):
            with self.subTest(path=path), patch.object(
                self.device, "_http_get", return_value=model
            ):
                with self.assertRaises(DeviceAccessError):
                    self.device.update_model(
                        "model-1",
                        81,
                        [{"path": path, "value": {}}],
                    )

    def test_write_tool_schema_is_gated(self):
        names = lambda allow: {
            item["function"]["name"]
            for item in superagent_bot._device_tool_schemas(allow)
        }
        self.assertNotIn("deploy1_update_model", names(False))
        self.assertNotIn("deploy1_trial_model", names(False))
        self.assertIn("deploy1_update_model", names(True))
        self.assertIn("deploy1_trial_model", names(True))

    def test_trial_model_copies_project_and_applies_model_path_change(self):
        model = {
            "id": "model-1",
            "revision": 81,
            "name": "测试配方",
            "localization": {
                "algorithm": {
                    "projectID": "project-1",
                    "edit": {
                        "schemaVersion": 1,
                        "localization": {"search": {"scoreThreshold": 0.7}},
                    },
                }
            },
            "items": [],
        }
        run = {
            "id": "run-1",
            "modelID": "model-1",
            "images": [
                {
                    "captureID": "cap-1",
                    "acquisitionRunID": "acq-1",
                    "cameraID": "cam-1",
                    "purpose": "定位图",
                    "imageIndex": 0,
                }
            ],
        }
        source_project = {"id": "project-1", "revision": 4}
        copied = {
            "id": "trial-1",
            "revision": 1,
            "edit": {
                "schemaVersion": 1,
                "localization": {"search": {"scoreThreshold": 0.7}},
            },
        }
        captured_posts = []

        def fake_get(path):
            if path == "/machine-mvp/models/model-1":
                return copy.deepcopy(model)
            if path == "/machine-mvp/runs/run-1":
                return copy.deepcopy(run)
            if path == "/measurement-projects/project-1":
                return copy.deepcopy(source_project)
            raise AssertionError(path)

        def fake_post(path, body, timeout=30):
            captured_posts.append((path, copy.deepcopy(body)))
            if path.endswith("/copy"):
                return copy.deepcopy(copied)
            if path == "/measurement-assets/from-capture":
                return {"id": "asset-1"}
            if path.endswith("/jobs"):
                return {
                    "id": "job-1",
                    "state": "succeeded",
                    "targets": [{"id": "0", "valid": True, "score": 0.9}],
                    "templateSearchDiagnostics": {"search_plan": {}},
                }
            raise AssertionError(path)

        with patch.object(self.device, "_http_get", side_effect=fake_get), patch.object(
            self.device, "_http_post", side_effect=fake_post
        ):
            result = self.device.trial_model(
                "model-1",
                "run-1",
                "localization",
                changes=[
                    {
                        "path": "/localization/algorithm/edit/localization/search/scoreThreshold",
                        "value": 0.99,
                    }
                ],
            )

        self.assertEqual(result["job_id"], "job-1")
        self.assertEqual(result["job_state"], "succeeded")
        self.assertEqual(result["targets"][0]["valid"], True)
        job_body = next(body for path, body in captured_posts if path.endswith("/jobs"))
        self.assertEqual(
            job_body["editDTO"]["localization"]["search"]["scoreThreshold"], 0.99
        )
        self.assertEqual(job_body["editDTO"]["detectionAssetID"], "asset-1")

    def test_get_gantt_data_projects_only_cycle_call_timings(self):
        def call(kind, tools, timings=None, execution_order=None):
            detail = {
                "Kind": kind,
                "Job": {
                    "id": "job",
                    "runtime": {"algorithmVersion": "measure-v2-test"},
                    "snapshot": {"tools": tools},
                    "executionOrder": execution_order or [],
                },
            }
            if timings is not None:
                detail["Job"]["timings"] = timings
            return {"step": "algorithm_call", "detail": detail}

        def timing(iso):
            return {key: iso for key in (
                "submitStartedAt", "submitReturnedAt", "claimedAt",
                "terminalObservedAt", "resultSavedAt",
            )}

        record = {
            "id": "run-gantt",
            "modelID": "model-1",
            "status": "succeeded",
            "cycleStartedAt": "2026-12-16T06:55:37.905Z",
            "cycleEndedAt": "2026-12-16T06:56:06.704Z",
            "logs": [
                call("reference_match", []),
                call(
                    "run",
                    [{"name": "周期前"}],
                    timing("2026-12-16T06:55:30.000Z"),
                ),
                call(
                    "run",
                    [{"name": "瓶口外径"}, {"name": "模板匹配点 1"}],
                    {
                        "submitStartedAt": "2026-12-16T06:55:40.385Z",
                        "submitReturnedAt": "2026-12-16T06:55:40.717Z",
                        "claimedAt": "2026-12-16T06:55:40.377Z",
                        "terminalObservedAt": "2026-12-16T06:55:41.776Z",
                        "resultSavedAt": "2026-12-16T06:55:41.781Z",
                    },
                    ["a", "b"],
                ),
                call(
                    "localization_preview",
                    [],
                    {
                        "submitStartedAt": "2026-12-16T06:55:49.401Z",
                        "submitReturnedAt": "2026-12-16T06:55:49.700Z",
                        "claimedAt": "2026-12-16T06:55:49.390Z",
                        "terminalObservedAt": "2026-12-16T06:55:50.000Z",
                        "resultSavedAt": "2026-12-16T06:55:50.010Z",
                    },
                ),
            ],
        }
        with patch.object(self.device, "_http_get", return_value=copy.deepcopy(record)):
            result = self.device.get_gantt_data("run-gantt")

        self.assertEqual(result["included_calls"], 2)
        self.assertEqual(result["total_algorithm_calls"], 4)
        self.assertEqual(result["excluded_calls"], {
            "missing_timings": 1,
            "invalid_timings": 0,
            "before_cycle": 1,
            "after_cycle": 0,
        })
        self.assertEqual(result["algorithm_versions"], ["measure-v2-test"])
        self.assertEqual(result["calls"][0]["label"], "瓶口外径 等2项")
        self.assertEqual(result["calls"][0]["kind"], "run")
        self.assertEqual(result["calls"][0]["submit_ms"], 332)
        self.assertEqual(result["calls"][1]["label"], "定位图匹配")
        self.assertEqual(result["calls"][1]["kind"], "match")


if __name__ == "__main__":
    unittest.main()

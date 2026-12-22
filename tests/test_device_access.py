from __future__ import annotations

import copy
import os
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
from device_access import (  # noqa: E402
    MAX_DIAGNOSTICS,
    DeviceAccess,
    DeviceAccessError,
    diagnosis_summary,
)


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


def sample_run_with_search_frames() -> dict:
    return {
        "id": "run-1",
        "status": "failed",
        "step": "测量异常结束",
        "error": "锁口高度（1）：测量异常，封锁环高度（1） 4 / 5 帧有效",
        "input": {
            "items": [
                {
                    "id": "search-1",
                    "name": "锁口高度（1）",
                    "measurementName": "封锁环高度（1）",
                    "kind": "search",
                }
            ]
        },
        "manual": {
            "searches": {
                "search-1": {
                    "total": 5,
                    "received": 5,
                    "detected": 5,
                    "saved": 5,
                    "scored": 5,
                    "extremaError": "封锁环高度（1） 4 / 5 帧有效",
                    "extrema": [
                        {
                            "outputID": "",
                            "validFrames": 4,
                            "complete": False,
                            "minimum": {
                                "value": 5.83,
                                "unit": "mm",
                                "jobID": "job-2",
                                "image": {"searchFrameIndex": 2},
                            },
                            "maximum": {
                                "value": 5.94,
                                "unit": "mm",
                                "jobID": "job-5",
                                "image": {"searchFrameIndex": 5},
                            },
                        }
                    ],
                    "candidates": [
                        {
                            "jobID": "job-1",
                            "angle": 179.9,
                            "score": 0.9952,
                            "qualified": True,
                            "image": {"searchFrameIndex": 1, "captureID": "cap-1"},
                            "measurements": [{"value": 5.93, "unit": "mm", "jobID": "job-1"}],
                        },
                        {
                            "jobID": "job-3",
                            "angle": 0.08,
                            "score": 0.9962,
                            "qualified": True,
                            "image": {"searchFrameIndex": 3, "captureID": "cap-3"},
                            "measurements": [
                                {
                                    "unit": "px",
                                    "jobID": "job-3",
                                    "reason": "线段距离 1：算法输入无效，请检查图像和工具配置",
                                }
                            ],
                        },
                        {
                            "jobID": "job-5",
                            "angle": -179.99,
                            "score": 0.9954,
                            "qualified": True,
                            "image": {"searchFrameIndex": 5, "captureID": "cap-5"},
                            "measurements": [{"value": 5.94, "unit": "mm", "jobID": "job-5"}],
                        },
                    ],
                }
            }
        },
        "logs": [
            {
                "step": "algorithm_call",
                "detail": {
                    "Image": {"itemID": "search-1", "searchFrameIndex": 3},
                    "Job": {
                        "id": "job-3",
                        "status": "partial_failure",
                        "observations": [
                            {
                                "kind": "fit_line",
                                "toolID": "tool-line",
                                "state": "succeeded",
                                "reason": "insufficient_samples",
                            },
                            {
                                "kind": "two_lines_distance",
                                "toolID": "tool-distance",
                                "state": "succeeded",
                                "reason": "invalid_input",
                            },
                        ],
                    },
                    "Algorithm": {
                        "edit": {
                            "tools": [
                                {"id": "tool-line", "name": "拟合直线 1"},
                                {"id": "tool-distance", "name": "线段距离 1"},
                            ]
                        }
                    },
                },
            },
            {
                "step": "algorithm_call",
                "detail": {
                    "Image": {"itemID": "search-1", "searchFrameIndex": 5},
                    "Job": {
                        "id": "job-5",
                        "status": "completed",
                        "observations": [
                            {
                                "kind": "fit_line",
                                "toolID": "tool-line",
                                "state": "succeeded",
                                "reason": "",
                            }
                        ],
                    },
                    "Algorithm": {
                        "edit": {"tools": [{"id": "tool-line", "name": "拟合直线 1"}]}
                    },
                },
            },
        ],
        "results": [],
        "images": [],
    }


def sample_diagnostics() -> list[dict]:
    return [
        {
            "code": "two_lines_distance_invalid_input",
            "message": "线段距离 1：算法输入无效，请检查图像和工具配置",
            "stage": "search_frame",
            "severity": "error",
            "itemID": "search-1",
            "outputID": "out-1",
            "frameIndex": 3,
            "captureID": "cap-3",
            "jobID": "job-3",
            "traceID": "trace-3",
            "toolID": "tool-distance",
            "toolName": "线段距离 1",
            "toolKind": "two_lines_distance",
            "targetID": "target-3",
            "rootCause": False,
            "details": {"reason": "invalid_input", "line": "线段距离 1"},
        },
        {
            "code": "fit_line_insufficient_samples",
            "message": "拟合直线 1：样本不足（insufficient_samples）",
            "stage": "search_frame",
            "severity": "error",
            "itemID": "search-1",
            "outputID": "out-1",
            "frameIndex": 3,
            "captureID": "cap-3",
            "jobID": "job-3",
            "traceID": "trace-3",
            "toolID": "tool-line",
            "toolName": "拟合直线 1",
            "toolKind": "fit_line",
            "targetID": "target-3",
            "rootCause": True,
            "details": {"reason": "insufficient_samples", "sampleCount": 2},
        },
        {
            "code": "extrema_insufficient_valid_frames",
            "message": "封锁环高度（1） 4 / 5 帧有效",
            "stage": "extrema",
            "severity": "error",
            "itemID": "search-1",
            "outputID": "out-1",
            "frameIndex": None,
            "captureID": None,
            "jobID": "job-extrema",
            "traceID": "trace-extrema",
            "rootCause": False,
            "details": {"validFrames": 4, "totalFrames": 5},
        },
    ]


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

    def test_get_run_exposes_per_frame_search_measurements_and_failed_nodes(self):
        with patch.object(self.device, "_http_get", return_value=sample_run_with_search_frames()):
            summary = self.device.get_run("run-1")

        self.assertEqual(summary["status"], "failed")
        self.assertEqual(
            summary["error"], "锁口高度（1）：测量异常，封锁环高度（1） 4 / 5 帧有效"
        )
        item = summary["search_items"][0]
        self.assertEqual(item["item_name"], "锁口高度（1）")
        self.assertEqual(item["measurement_name"], "封锁环高度（1）")
        self.assertEqual(item["total"], 5)
        self.assertEqual(item["extrema_error"], "封锁环高度（1） 4 / 5 帧有效")
        self.assertEqual(item["extrema"][0]["valid_frames"], 4)
        self.assertFalse(item["extrema"][0]["complete"])

        frames = {candidate["frame_index"]: candidate for candidate in item["candidates"]}
        self.assertTrue(frames[1]["valid"])
        self.assertFalse(frames[3]["valid"])
        self.assertTrue(frames[5]["valid"])
        self.assertEqual(
            frames[3]["measurement_reasons"],
            ["线段距离 1：算法输入无效，请检查图像和工具配置"],
        )

        failures = item["algorithm_failures"]
        self.assertEqual([failure["frame_index"] for failure in failures], [3])
        self.assertEqual(failures[0]["job_id"], "job-3")
        self.assertEqual(failures[0]["job_status"], "partial_failure")
        self.assertEqual(
            [
                (observation["tool_name"], observation["reason"])
                for observation in failures[0]["failed_observations"]
            ],
            [("拟合直线 1", "insufficient_samples"), ("线段距离 1", "invalid_input")],
        )
        # A pre-diagnostics run keeps the old fields and never gets a guessed diagnosis.
        self.assertNotIn("diagnosis", summary)

    def test_get_run_projects_diagnostics_into_diagnosis_and_keeps_existing_fields(self):
        record = sample_run_with_search_frames()
        record["diagnostics"] = sample_diagnostics()
        with patch.object(self.device, "_http_get", return_value=record):
            summary = self.device.get_run("run-1")

        diagnosis = summary["diagnosis"]
        self.assertEqual(diagnosis["count"], 3)
        self.assertTrue(diagnosis["rootCauseMarked"])
        self.assertFalse(diagnosis["truncated"])

        primary = diagnosis["primary"]
        self.assertEqual(primary["code"], "fit_line_insufficient_samples")
        self.assertEqual(primary["stage"], "search_frame")
        self.assertEqual(primary["severity"], "error")
        self.assertEqual(primary["frameIndex"], 3)
        self.assertEqual(primary["jobID"], "job-3")
        self.assertEqual(primary["traceID"], "trace-3")
        self.assertEqual(primary["toolID"], "tool-line")
        self.assertEqual(primary["toolName"], "拟合直线 1")
        self.assertEqual(primary["toolKind"], "fit_line")
        self.assertTrue(primary["rootCause"])
        self.assertEqual(
            primary["details"],
            {"reason": "insufficient_samples", "sampleCount": 2},
        )

        self.assertEqual([item["code"] for item in diagnosis["rootCauses"]], [primary["code"]])
        # Input listed the downstream diagnostic first; chain must be root -> downstream.
        self.assertEqual(
            [item["code"] for item in diagnosis["chain"]],
            [
                "fit_line_insufficient_samples",
                "two_lines_distance_invalid_input",
                "extrema_insufficient_valid_frames",
            ],
        )
        self.assertEqual(
            diagnosis["invalidFrames"],
            [
                {
                    "frameIndex": 3,
                    "itemID": "search-1",
                    "captureID": "cap-3",
                    "rootCause": True,
                    "codes": [
                        "fit_line_insufficient_samples",
                        "two_lines_distance_invalid_input",
                    ],
                }
            ],
        )
        self.assertEqual(
            diagnosis["evidence"],
            {
                "runID": "run-1",
                "itemIDs": ["search-1"],
                "outputIDs": ["out-1"],
                "frameIndexes": [3],
                "captureIDs": ["cap-3"],
                "jobIDs": ["job-3", "job-extrema"],
                "traceIDs": ["trace-3", "trace-extrema"],
                "toolIDs": ["tool-line", "tool-distance"],
                "toolNames": ["拟合直线 1", "线段距离 1"],
                "toolKinds": ["fit_line", "two_lines_distance"],
                "targetIDs": ["target-3"],
            },
        )

        # Existing projections are retained next to diagnosis.
        self.assertEqual(summary["search_items"][0]["item_id"], "search-1")
        self.assertEqual(
            [failure["frame_index"] for failure in summary["search_items"][0]["algorithm_failures"]],
            [3],
        )

    def test_diagnosis_does_not_guess_root_cause_when_no_flag_is_marked(self):
        record = sample_run_with_search_frames()
        record["diagnostics"] = [
            {
                "code": "downstream_a",
                "message": "下游 A",
                "frameIndex": 3,
                "rootCause": False,
            },
            {
                "code": "downstream_b",
                "message": "下游 B",
                "frameIndex": 5,
            },
        ]
        with patch.object(self.device, "_http_get", return_value=record):
            summary = self.device.get_run("run-1")

        diagnosis = summary["diagnosis"]
        self.assertIsNone(diagnosis["primary"])
        self.assertEqual(diagnosis["rootCauses"], [])
        self.assertFalse(diagnosis["rootCauseMarked"])
        # No explicit root marker: keep backend order instead of inventing a root.
        self.assertEqual(
            [item["code"] for item in diagnosis["chain"]],
            ["downstream_a", "downstream_b"],
        )

    def test_get_run_omits_diagnosis_for_missing_empty_or_invalid_diagnostics(self):
        for diagnostics in (None, [], "not-a-list", [None, "x", {}]):
            with self.subTest(diagnostics=diagnostics):
                record = sample_run_with_search_frames()
                if diagnostics is not None:
                    record["diagnostics"] = diagnostics
                with patch.object(self.device, "_http_get", return_value=record):
                    summary = self.device.get_run("run-1")
                self.assertNotIn("diagnosis", summary)
                self.assertIn("search_items", summary)
                self.assertIn("algorithm_failures", summary["search_items"][0])

    def test_diagnosis_bounds_output_and_keeps_root_cause_when_truncating(self):
        downstream = [
            {
                "code": f"downstream_{index}",
                "message": "下游",
                "frameIndex": index,
                "rootCause": False,
            }
            for index in range(MAX_DIAGNOSTICS + 5)
        ]
        long_message = "根因" * 500
        root = {
            "code": "root",
            "message": long_message,
            "frameIndex": 3,
            "rootCause": True,
            "toolName": "拟合直线 1",
            "details": {
                "reason": "x" * 500,
                "nested": {"ignored": True},
                "list": [1, 2],
                "count": 2,
                "ok": True,
            },
        }
        result = diagnosis_summary(downstream + [root], "run-x")

        self.assertIsNotNone(result)
        self.assertEqual(result["count"], MAX_DIAGNOSTICS + 6)
        self.assertTrue(result["truncated"])
        self.assertEqual(len(result["chain"]), MAX_DIAGNOSTICS)
        # The root cause is prioritized into the bounded chain even when it came last.
        self.assertEqual(result["primary"]["code"], "root")
        self.assertEqual(result["primary"]["message"], "根因" * 250 + "…")
        self.assertEqual(len(result["primary"]["message"]), 501)
        self.assertEqual(
            result["primary"]["details"],
            {"reason": "x" * 200 + "…", "count": 2, "ok": True},
        )

    def test_get_run_diagnosis_survives_result_summary_when_results_are_large(self):
        record = sample_run_with_search_frames()
        record["results"] = [{"blob": "x" * 9000}]
        record["diagnostics"] = sample_diagnostics()
        with patch.object(self.device, "_http_get", return_value=record):
            summary = self.device.get_run("run-1", tail_logs=1)
        self.assertIn("results_note", summary)
        self.assertEqual(
            summary["diagnosis"]["primary"]["code"], "fit_line_insufficient_samples"
        )
        self.assertEqual(len(summary["logs_tail"]), 1)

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

    def test_device_tool_description_requires_diagnosis_before_root_cause_guessing(self):
        schema = next(
            item
            for item in superagent_bot._device_tool_schemas(False)
            if item["function"]["name"] == "deploy1_get_run"
        )
        description = schema["function"]["description"]
        for token in (
            "diagnosis",
            "primary",
            "rootCauses",
            "chain",
            "invalidFrames",
            "evidence",
            "code",
            "message",
            "stage",
            "severity",
            "itemID",
            "outputID",
            "frameIndex",
            "captureID",
            "jobID",
            "traceID",
            "toolID",
            "toolName",
            "toolKind",
            "targetID",
            "rootCause",
            "details",
            "不返回 diagnosis",
            "推断根因",
            "qualified",
            "不要从有效帧数量猜是哪一帧",
        ):
            self.assertIn(token, description)

    def test_old_bot_system_prompt_puts_diagnosis_before_frame_and_score_guessing(self):
        with patch.dict(
            os.environ,
            {"LLM_API_KEY": "test-key", "LLM_BASE_URL": "http://127.0.0.1:1", "LLM_MODEL": "test"},
        ), patch.object(
            superagent_bot,
            "_stream_chat_round",
            return_value=("ok", [], None),
        ) as stream:
            result = superagent_bot.llm_answer(
                "为什么测量失败", [], device_access=object()
            )
        self.assertEqual(result, "ok")
        payload = stream.call_args.args[2]
        system_prompt = payload["messages"][0]["content"]
        for token in (
            "diagnosis",
            "primary",
            "rootCauses",
            "chain",
            "invalidFrames",
            "evidence",
            "诊断缺口",
            "不要从 search_items 或 algorithm_failures 推断根因",
            "qualified",
            "不能只凭有效帧数量猜是哪一帧",
        ):
            self.assertIn(token, system_prompt)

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

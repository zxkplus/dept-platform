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
        self.assertIn("deploy1_update_model", names(True))


if __name__ == "__main__":
    unittest.main()

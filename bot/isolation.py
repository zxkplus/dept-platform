#!/usr/bin/env python3
"""Guard rails that keep the department KB separate from the personal KB.

Only the department root may be passed to the bot, roster CLI, or lint tool.
The department root is marked with ``.dept-kb-root.json``; the personal
knowledge base (default ``~/workspace/kb``) is never a fallback.
"""

from __future__ import annotations

import json
import os
from pathlib import Path


MARKER_FILENAME = ".dept-kb-root.json"
MARKER_KIND = "department-kb"
MARKER_SCHEMA_VERSION = 1


class IsolationError(RuntimeError):
    """The supplied path is not an acceptable department knowledge base."""


def personal_kb_root() -> Path:
    configured = os.getenv("PERSONAL_KB_DIR", "").strip()
    path = Path(configured).expanduser() if configured else Path.home() / "workspace" / "kb"
    return path.resolve(strict=False)


def is_inside_root(path: Path | str, root: Path | str) -> bool:
    """True when the resolved path stays inside the resolved root."""

    try:
        Path(path).resolve(strict=False).relative_to(Path(root).resolve(strict=True))
        return True
    except (OSError, ValueError):
        return False


def ensure_department_kb(path: Path | str) -> Path:
    """Validate and return the resolved department KB root.

    Raises IsolationError instead of falling back to another directory.
    """

    try:
        root = Path(path).expanduser().resolve(strict=True)
    except (FileNotFoundError, OSError) as exc:
        raise IsolationError(f"部门知识库目录不存在或不可访问：{path}") from exc
    if not root.is_dir():
        raise IsolationError(f"部门知识库不是目录：{root}")

    personal = personal_kb_root()
    if root == personal or personal in root.parents:
        raise IsolationError(
            f"拒绝把个人知识库当部门库：{root}（个人库边界：{personal}）"
        )

    marker_path = root / MARKER_FILENAME
    if not marker_path.is_file():
        raise IsolationError(
            f"不是部门知识库根：{root} 缺少 {MARKER_FILENAME}；不会回退到个人库"
        )
    try:
        marker = json.loads(marker_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise IsolationError(f"部门库根标记不可读或不是合法 JSON：{marker_path}") from exc
    if not isinstance(marker, dict) or marker.get("kind") != MARKER_KIND:
        raise IsolationError(f"部门库根标记 kind 不是 {MARKER_KIND!r}：{marker_path}")
    if marker.get("schema_version") != MARKER_SCHEMA_VERSION:
        raise IsolationError(
            f"部门库根标记 schema_version 不是 {MARKER_SCHEMA_VERSION}：{marker_path}"
        )
    return root

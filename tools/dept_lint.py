#!/usr/bin/env python3
"""Read-only lint for the isolated department knowledge base.

Run against the private dept-kb checkout (DEPT_KB_DIR or --kb-dir). It never
reads the personal knowledge base and never modifies files.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from dataclasses import asdict, dataclass
from pathlib import Path
from urllib.parse import unquote


ROOT = Path(__file__).resolve().parents[1]
BOT_DIR = ROOT / "bot"
if str(BOT_DIR) not in sys.path:
    sys.path.insert(0, str(BOT_DIR))

from isolation import IsolationError, ensure_department_kb, is_inside_root  # noqa: E402
from roster_admin import load_env_files  # noqa: E402


SKIP_FILES = {"index.md", "log.md", "治理日志.md"}
REQUIRED_METADATA = ("owner", "status", "sensitivity", "sources", "raw", "updated")
VALID_WIKI_STATUSES = {"有效", "待确认", "有争议", "已过期", "Disputed", "Outdated"}
TEAM_WIKI_SENSITIVITY = "内部"
META_RE = re.compile(r"^>\s*(?:\*\*)?([A-Za-z][A-Za-z0-9 _-]*?)(?:\*\*)?\s*:\s*(.*?)\s*$")
LINK_RE = re.compile(r"\[[^\]]*\]\(([^)]+)\)")
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
PERSONAL_PATH_MARKERS = ("workspace/kb", "workspace\\kb")


@dataclass(frozen=True)
class Finding:
    level: str
    code: str
    path: str
    message: str


def _rel(root: Path, path: Path) -> str:
    try:
        return path.relative_to(root).as_posix()
    except ValueError:
        return str(path)


def parse_metadata(text: str) -> dict[str, str]:
    """Read the contiguous blockquote metadata block right after the H1."""

    metadata: dict[str, str] = {}
    after_title = False
    for line in text.splitlines():
        if not after_title:
            if line.startswith("# "):
                after_title = True
            continue
        stripped = line.strip()
        if not stripped:
            continue
        if not stripped.startswith(">"):
            break
        match = META_RE.match(stripped)
        if match:
            key = match.group(1).strip().lower()
            value = match.group(2).strip().strip("*").strip()
            metadata.setdefault(key, value)
    return metadata


def _is_placeholder(value: str) -> bool:
    return not value or "待补" in value or ("{" in value and "}" in value)


def _parse_link_target(raw_target: str) -> str | None:
    target = raw_target.strip()
    if target.startswith("<") and ">" in target:
        target = target[1:target.index(">")]
    else:
        target = target.split(" ", 1)[0]
    target = unquote(target).split("#", 1)[0]
    if not target or "://" in target or target.startswith("mailto:"):
        return None
    return target


def _iter_article_roots(root: Path) -> list[Path]:
    roots: list[Path] = []
    wiki = root / "wiki"
    if wiki.is_dir():
        roots.append(wiki)
    spaces = root / "spaces"
    if spaces.is_dir():
        roots.extend(sorted(p for p in spaces.glob("*/wiki") if p.is_dir()))
    return roots


def iter_articles(root: Path) -> list[Path]:
    articles: list[Path] = []
    for wiki in _iter_article_roots(root):
        for path in sorted(wiki.rglob("*.md")):
            if path.relative_to(wiki).as_posix() in SKIP_FILES:
                continue
            if path.is_symlink():
                continue
            articles.append(path)
    return articles


def _index_targets(index_path: Path) -> tuple[list[Path], list[str]]:
    targets: list[Path] = []
    raw_targets: list[str] = []
    if not index_path.is_file():
        return targets, raw_targets
    try:
        text = index_path.read_text(encoding="utf-8")
    except OSError:
        return targets, raw_targets
    for match in LINK_RE.finditer(text):
        target = _parse_link_target(match.group(1))
        if target is None or not target.endswith(".md"):
            continue
        raw_targets.append(target)
        targets.append((index_path.parent / target).resolve(strict=False))
    return targets, raw_targets


def check_symlinks(root: Path) -> list[Finding]:
    findings: list[Finding] = []
    for name in ("raw", "wiki", "spaces", "drafts", "people"):
        base = root / name
        if not base.exists():
            continue
        candidates = [base]
        try:
            candidates.extend(base.rglob("*"))
        except OSError:
            pass
        for path in candidates:
            if path.is_symlink() and not is_inside_root(path, root):
                findings.append(
                    Finding(
                        "error",
                        "ISOLATION_SYMLINK_ESCAPE",
                        _rel(root, path),
                        f"符号链接解析到部门库根之外：{path.resolve(strict=False)}",
                    )
                )
    return findings


def check_cross_kb_references(root: Path) -> list[Finding]:
    findings: list[Finding] = []
    dirs = [root / "raw", root / "drafts"]
    dirs.extend(_iter_article_roots(root))
    seen: set[Path] = set()
    for base in dirs:
        if not base.is_dir():
            continue
        for path in base.rglob("*"):
            if path.is_symlink() or not path.is_file() or path.suffix.lower() != ".md":
                continue
            if path in seen or not is_inside_root(path, root):
                continue
            seen.add(path)
            try:
                text = path.read_text(encoding="utf-8")
            except OSError:
                continue
            for marker in PERSONAL_PATH_MARKERS:
                if marker in text:
                    findings.append(
                        Finding(
                            "error",
                            "ISOLATION_PERSONAL_PATH",
                            _rel(root, path),
                            f"内容引用了个人知识库路径标记 `{marker}`；部门库不得引用个人库",
                        )
                    )
                    break
    return findings


def check_raw_immutability(root: Path) -> list[Finding]:
    findings: list[Finding] = []
    if not (root / ".git").exists():
        return [
            Finding(
                "warning",
                "RAW_GIT_UNAVAILABLE",
                ".",
                "部门库不是 git 仓库，无法机械核对 raw 是否被修改",
            )
        ]
    completed = subprocess.run(
        ["git", "-C", str(root), "diff", "--name-status", "HEAD", "--", "raw"],
        capture_output=True,
        text=True,
        check=False,
    )
    if completed.returncode != 0:
        return [
            Finding(
                "warning",
                "RAW_GIT_UNAVAILABLE",
                ".",
                "git 无法读取 HEAD（仓库可能尚无提交）："
                + completed.stderr.strip()[:200],
            )
        ]
    for line in completed.stdout.splitlines():
        parts = line.split("\t")
        if len(parts) < 2:
            continue
        status = parts[0]
        path = parts[-1]
        if "M" in status or "D" in status or "R" in status or "C" in status or "T" in status:
            findings.append(
                Finding(
                    "error",
                    "RAW_MODIFIED",
                    path,
                    f"raw 文件被修改/删除（git status {status}）；更新来源请新增一版 raw",
                )
            )
    return findings


def _check_article(root: Path, article: Path) -> tuple[list[Finding], set[Path]]:
    findings: list[Finding] = []
    referenced: set[Path] = set()
    rel = _rel(root, article)
    try:
        text = article.read_text(encoding="utf-8")
    except OSError as exc:
        return [
            Finding("error", "ARTICLE_UNREADABLE", rel, f"无法读取文章：{exc}")
        ], referenced
    metadata = parse_metadata(text)
    for key in REQUIRED_METADATA:
        value = metadata.get(key, "").strip()
        if not value:
            findings.append(
                Finding("error", "META_MISSING", rel, f"缺少元数据字段：{key}")
            )
        elif _is_placeholder(value):
            findings.append(
                Finding(
                    "error",
                    "META_PLACEHOLDER",
                    rel,
                    f"元数据字段仍是占位符：{key}: {value[:80]}",
                )
            )

    status = metadata.get("status", "").strip()
    if status and status not in VALID_WIKI_STATUSES:
        if status == "草稿":
            findings.append(
                Finding(
                    "error",
                    "STATUS_DRAFT_IN_WIKI",
                    rel,
                    "正式 wiki 不能放 Status: 草稿；草稿请放 drafts/",
                )
            )
        elif not _is_placeholder(status):
            findings.append(
                Finding(
                    "error",
                    "STATUS_INVALID",
                    rel,
                    f"Status 不是允许的正式状态：{status}",
                )
            )

    sensitivity = metadata.get("sensitivity", "").strip()
    if sensitivity and not _is_placeholder(sensitivity):
        if sensitivity != TEAM_WIKI_SENSITIVITY:
            findings.append(
                Finding(
                    "error",
                    "SENSITIVITY_NOT_TEAM",
                    rel,
                    f"团队公开 wiki 只接受 Sensitivity: 内部；当前为 {sensitivity}",
                )
            )

    updated = metadata.get("updated", "").strip()
    if updated and not _is_placeholder(updated) and not DATE_RE.match(updated):
        findings.append(
            Finding(
                "error",
                "UPDATED_INVALID",
                rel,
                f"Updated 必须是 YYYY-MM-DD：{updated}",
            )
        )

    raw_value = metadata.get("raw", "").strip()
    if raw_value and not _is_placeholder(raw_value):
        links = [_parse_link_target(m.group(1)) for m in LINK_RE.finditer(raw_value)]
        links = [link for link in links if link]
        if not links:
            findings.append(
                Finding(
                    "error",
                    "RAW_LINK_MISSING",
                    rel,
                    "Raw 字段没有可解析的 markdown 链接",
                )
            )
        raw_root = (root / "raw").resolve(strict=False)
        for link in links:
            target = (article.parent / link).resolve(strict=False)
            if not is_inside_root(target, raw_root):
                findings.append(
                    Finding(
                        "error",
                        "RAW_LINK_OUTSIDE",
                        rel,
                        f"Raw 链接不在本库 raw/ 内：{link}",
                    )
                )
            elif not target.is_file():
                findings.append(
                    Finding(
                        "error",
                        "RAW_LINK_MISSING",
                        rel,
                        f"Raw 链接目标不存在：{link}",
                    )
                )
            else:
                referenced.add(target)
    return findings, referenced


def check_indexes(root: Path) -> list[Finding]:
    findings: list[Finding] = []
    for wiki in _iter_article_roots(root):
        index_path = wiki / "index.md"
        articles = [
            path
            for path in iter_articles(root)
            if path.is_relative_to(wiki)
        ]
        if not index_path.is_file():
            if articles or wiki == root / "wiki":
                findings.append(
                    Finding(
                        "error",
                        "INDEX_MISSING",
                        _rel(root, index_path),
                        "缺少 wiki index.md",
                    )
                )
            continue
        targets, raw_targets = _index_targets(index_path)
        for target, raw_target in zip(targets, raw_targets):
            if not target.exists():
                findings.append(
                    Finding(
                        "error",
                        "INDEX_DEAD_LINK",
                        _rel(root, index_path),
                        f"index 链接目标不存在：{raw_target}",
                    )
                )
        listed = set(targets)
        for article in articles:
            if article.resolve() not in listed:
                findings.append(
                    Finding(
                        "error",
                        "INDEX_MISSING_ENTRY",
                        _rel(root, index_path),
                        f"index 未列出文章：{_rel(root, article)}",
                    )
                )
    return findings


def lint_kb(path: Path | str) -> list[Finding]:
    try:
        root = ensure_department_kb(path)
    except IsolationError as exc:
        return [Finding("error", "ISOLATION_ROOT", str(path), str(exc))]

    findings: list[Finding] = []
    findings.extend(check_symlinks(root))
    findings.extend(check_cross_kb_references(root))
    findings.extend(check_raw_immutability(root))
    findings.extend(check_indexes(root))

    referenced: set[Path] = set()
    for article in iter_articles(root):
        article_findings, article_refs = _check_article(root, article)
        findings.extend(article_findings)
        referenced.update(article_refs)

    raw_dir = root / "raw"
    if raw_dir.is_dir():
        for raw in sorted(raw_dir.rglob("*.md")):
            if raw.is_symlink() or not raw.is_file():
                continue
            if raw.resolve() not in referenced:
                findings.append(
                    Finding(
                        "warning",
                        "RAW_UNREFERENCED",
                        _rel(root, raw),
                        "raw 文件尚未被任何正式 wiki 文章引用（No material 除外）",
                    )
                )
    return findings


def _default_kb_dir() -> Path:
    configured = os.getenv("DEPT_KB_DIR", "").strip()
    if configured:
        return Path(configured).expanduser()
    return Path.home() / "workspace" / "dept-kb"


def main(argv: list[str] | None = None) -> int:
    load_env_files()
    parser = argparse.ArgumentParser(description="只读巡检部门知识库")
    parser.add_argument("--kb-dir", help="部门知识库根；默认取 DEPT_KB_DIR 或 ~/workspace/dept-kb")
    parser.add_argument("--json", action="store_true", help="输出 JSON 结果")
    args = parser.parse_args(argv)
    requested = Path(args.kb_dir).expanduser() if args.kb_dir else _default_kb_dir()
    try:
        root = ensure_department_kb(requested)
    except IsolationError as exc:
        if args.json:
            print(json.dumps({"root": str(requested), "errors": 1, "warnings": 0,
                              "findings": [{"level": "error", "code": "ISOLATION_ROOT",
                                            "path": str(requested), "message": str(exc)}]},
                             ensure_ascii=False, indent=2))
        else:
            print(f"[ERROR] ISOLATION_ROOT {requested}: {exc}")
        return 1
    findings = lint_kb(root)
    errors = sum(1 for item in findings if item.level == "error")
    warnings = sum(1 for item in findings if item.level == "warning")
    if args.json:
        print(json.dumps(
            {"root": str(root), "errors": errors, "warnings": warnings,
             "findings": [asdict(item) for item in findings]},
            ensure_ascii=False, indent=2,
        ))
    else:
        print(f"dept-lint: {errors} error(s), {warnings} warning(s) — {root}")
        for item in findings:
            print(f"[{item.level.upper()}] {item.code} {item.path}: {item.message}")
        if not findings:
            print("clean")
    return 1 if errors else 0


if __name__ == "__main__":
    raise SystemExit(main())

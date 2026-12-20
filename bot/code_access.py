"""Read-only access to the department's source-code mirrors.

The module intentionally exposes only read operations.  It never runs git
commands that modify a repository and never offers a general shell.  The
mirrors live under ``DEPT_CODE_DIR``; only an explicit repository allowlist is
reachable and file paths are resolved through git's committed object tree.
"""

from __future__ import annotations

import os
import subprocess
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import Any

CODE_REPOS: tuple[str, ...] = ("srv-profilometer-measurement", "measure_project")
MAX_SEARCH_RESULTS = 25
MAX_FILE_LINES = 160
MAX_FILE_CHARS = 16000
MAX_QUERY_LENGTH = 160


class CodeAccessError(Exception):
    """A read-only code lookup was invalid or failed."""


@dataclass
class CodeHit:
    repo: str
    path: str
    line: int
    text: str

    def as_dict(self) -> dict[str, Any]:
        return {"repo": self.repo, "path": self.path, "line": self.line, "text": self.text}


def _is_sensitive_path(path: str) -> bool:
    parts = [part.lower() for part in PurePosixPath(path).parts]
    if any(part in {".git", ".env", ".env.local", ".env.production"} for part in parts):
        return True
    name = parts[-1] if parts else ""
    if name.startswith(".env") or name in {
        "id_rsa",
        "id_ed25519",
        "credentials",
        "credentials.json",
        "secrets.json",
    }:
        return True
    return name.endswith((".pem", ".key", ".p12", ".pfx"))


class CodeAccess:
    """Query the two allowlisted source mirrors with literal searches/reads."""

    def __init__(self, root: Path, repos: tuple[str, ...] = CODE_REPOS) -> None:
        self.root = Path(root).expanduser().resolve()
        self.repos = tuple(repos)

    @property
    def available(self) -> bool:
        for repo in self.repos:
            path = self.root / repo
            if (path / ".git").exists() and path.is_dir():
                return True
        return False

    def available_repos(self) -> list[str]:
        result = []
        for repo in self.repos:
            path = self.root / repo
            if (path / ".git").exists() and path.is_dir():
                result.append(repo)
        return result

    def _repo_path(self, repo: str | None) -> tuple[str, Path]:
        if repo not in self.repos:
            raise CodeAccessError(
                "repo must be one of: " + ", ".join(self.repos) + f"; got {repo!r}"
            )
        path = (self.root / repo).resolve()
        if path.parent != self.root or not (path / ".git").exists():
            raise CodeAccessError(f"repository not available: {repo}")
        return repo, path

    @staticmethod
    def _git(repo_path: Path, *args: str, timeout: int = 20) -> subprocess.CompletedProcess[str]:
        env = dict(os.environ)
        env["GIT_OPTIONAL_LOCKS"] = "0"
        env["LC_ALL"] = "C"
        try:
            return subprocess.run(
                ["git", "-C", str(repo_path), *args],
                capture_output=True,
                text=True,
                errors="replace",
                timeout=timeout,
                env=env,
                check=False,
            )
        except subprocess.TimeoutExpired as exc:
            raise CodeAccessError("git read command timed out") from exc
        except OSError as exc:
            raise CodeAccessError(f"git is not available: {exc}") from exc

    def repo_info(self, repo: str | None = None) -> list[dict[str, Any]]:
        names = self.available_repos() if repo is None else [self._repo_path(repo)[0]]
        info = []
        for name in names:
            _, path = self._repo_path(name)
            head = self._git(path, "rev-parse", "HEAD")
            if head.returncode != 0:
                raise CodeAccessError(f"cannot read HEAD for {name}")
            log = self._git(path, "log", "-1", "--format=%cs%n%s")
            lines = log.stdout.splitlines() if log.returncode == 0 else []
            info.append(
                {
                    "repo": name,
                    "commit": head.stdout.strip(),
                    "commit_date": lines[0] if lines else "",
                    "subject": lines[1] if len(lines) > 1 else "",
                }
            )
        return info

    def search(
        self, query: str, repo: str | None = None, max_results: int = 12
    ) -> list[CodeHit]:
        query = (query or "").strip()
        if not query:
            raise CodeAccessError("search query must not be empty")
        if len(query) > MAX_QUERY_LENGTH or "\n" in query or "\r" in query or "\x00" in query:
            raise CodeAccessError("search query is too long or contains control characters")
        try:
            limit = max(1, min(int(max_results), MAX_SEARCH_RESULTS))
        except (TypeError, ValueError) as exc:
            raise CodeAccessError("max_results must be an integer") from exc
        names = self.available_repos() if repo is None else [self._repo_path(repo)[0]]
        hits: list[CodeHit] = []
        for name in names:
            _, path = self._repo_path(name)
            result = self._git(
                path,
                "grep",
                "-n",
                "-I",
                "-F",
                "-i",
                "-m",
                "3",
                "-e",
                query,
                "--",
            )
            if result.returncode not in (0, 1):
                raise CodeAccessError(f"git grep failed for {name}: {result.stderr.strip()[:200]}")
            for raw in result.stdout.splitlines():
                file_part, sep, rest = raw.partition(":")
                if not sep:
                    continue
                line_text, sep2, code_text = rest.partition(":")
                if not sep2:
                    continue
                if _is_sensitive_path(file_part):
                    continue
                try:
                    line_no = int(line_text)
                except ValueError:
                    continue
                hits.append(
                    CodeHit(
                        repo=name,
                        path=file_part,
                        line=line_no,
                        text=code_text.strip()[:500],
                    )
                )
                if len(hits) >= limit:
                    return hits
        return hits

    def list_files(self, repo: str, prefix: str = "", limit: int = 80) -> dict[str, Any]:
        name, path = self._repo_path(repo)
        try:
            cap = max(1, min(int(limit), 200))
        except (TypeError, ValueError) as exc:
            raise CodeAccessError("limit must be an integer") from exc
        prefix = (prefix or "").strip().lstrip("./")
        if ".." in prefix or "\x00" in prefix or "\n" in prefix:
            raise CodeAccessError("prefix must be a normal repository-relative path")
        result = self._git(path, "ls-tree", "-r", "--name-only", "HEAD")
        if result.returncode != 0:
            raise CodeAccessError(f"cannot list {name}")
        files = [line for line in result.stdout.splitlines() if line and line.startswith(prefix)]
        files = [line for line in files if not _is_sensitive_path(line)]
        return {"repo": name, "files": files[:cap], "truncated": len(files) > cap, "total": len(files)}

    @staticmethod
    def _relative_path(path: str) -> str:
        text = (path or "").strip()
        if not text or "\x00" in text or "\n" in text or "\r" in text:
            raise CodeAccessError("path must be a non-empty repository-relative file")
        if text.startswith(("/", "~")) or "\\" in text or ":" in text:
            raise CodeAccessError("path must be a repository-relative POSIX path")
        parts = PurePosixPath(text).parts
        if any(part in {"", ".", ".."} for part in parts):
            raise CodeAccessError("path must not contain . or .. segments")
        if _is_sensitive_path(text):
            raise CodeAccessError("path is blocked by the secret-file guard")
        return PurePosixPath(text).as_posix()

    def read_file(
        self, repo: str, path: str, start_line: int = 1, end_line: int = 80
    ) -> dict[str, Any]:
        name, repo_path = self._repo_path(repo)
        rel = self._relative_path(path)
        try:
            start = max(1, int(start_line))
            end = int(end_line)
        except (TypeError, ValueError) as exc:
            raise CodeAccessError("line range must be integers") from exc
        if end < start:
            raise CodeAccessError("end_line must be >= start_line")
        end = min(end, start + MAX_FILE_LINES - 1)
        blob = self._git(repo_path, "show", f"HEAD:{rel}")
        if blob.returncode != 0:
            raise CodeAccessError(f"file not found in HEAD: {rel}")
        raw = blob.stdout
        if "\x00" in raw[:2000]:
            raise CodeAccessError("file appears to be binary")
        lines = raw.splitlines()
        total = len(lines)
        if start > total:
            raise CodeAccessError(f"start_line {start} is past end of file ({total} lines)")
        end = min(end, total)
        out_lines: list[str] = []
        used = 0
        for number in range(start, end + 1):
            line = f"{number}: {lines[number - 1]}"
            if used + len(line) + 1 > MAX_FILE_CHARS:
                break
            out_lines.append(line)
            used += len(line) + 1
        actual_end = start + len(out_lines) - 1 if out_lines else start - 1
        head = self._git(repo_path, "rev-parse", "HEAD")
        return {
            "repo": name,
            "path": rel,
            "commit": head.stdout.strip(),
            "start_line": start,
            "end_line": actual_end,
            "total_lines": total,
            "truncated": actual_end < end or end < total,
            "text": "\n".join(out_lines),
        }


def code_access_from_env() -> CodeAccess | None:
    """Create the configured accessor only when DEPT_CODE_DIR exists."""

    raw = os.getenv("DEPT_CODE_DIR", "").strip()
    if not raw:
        return None
    access = CodeAccess(Path(raw))
    return access if access.available else None

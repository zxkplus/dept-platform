#!/usr/bin/env python3
"""Extract text from Mattermost chat attachments.

This module is deliberately read-only: files are downloaded by the bot into a
temporary file, parsed with a library for the detected format, and discarded.
The extracted text is later sent to the LLM as untrusted reference material.
"""

from __future__ import annotations

import base64
import io
from dataclasses import dataclass
from pathlib import Path


MAX_TEXT_CHARS = 12000

TEXT_EXTENSIONS = {
    "txt",
    "md",
    "markdown",
    "csv",
    "tsv",
    "json",
    "log",
    "yaml",
    "yml",
    "xml",
    "html",
    "htm",
    "py",
    "go",
    "js",
    "ts",
    "jsx",
    "tsx",
    "sh",
    "sql",
    "ini",
    "cfg",
}


@dataclass
class ChatAttachment:
    file_id: str
    name: str
    extension: str
    mime_type: str
    size: int
    uploader_id: str
    uploader: str
    post_id: str
    channel_id: str
    create_at: int
    text: str
    note: str = ""
    image_data_url: str = ""


def _limit(text: str) -> str:
    text = text.strip()
    if len(text) > MAX_TEXT_CHARS:
        return text[:MAX_TEXT_CHARS] + "\n…（附件内容已截断）"
    return text


def _extract_pptx(path: Path) -> str:
    from pptx import Presentation

    presentation = Presentation(str(path))
    slides: list[str] = []
    for index, slide in enumerate(presentation.slides, 1):
        parts: list[str] = []
        for shape in slide.shapes:
            if getattr(shape, "has_table", False):
                for row in shape.table.rows:
                    cells = [cell.text.strip() for cell in row.cells]
                    if any(cells):
                        parts.append(" | ".join(cells))
            elif getattr(shape, "text", "").strip():
                parts.append(shape.text.strip())
        if parts:
            slides.append(f"--- Slide {index} ---\n" + "\n".join(parts))
    return _limit("\n\n".join(slides))


def _extract_pdf(path: Path) -> str:
    from pypdf import PdfReader

    reader = PdfReader(str(path))
    pages: list[str] = []
    for index, page in enumerate(reader.pages, 1):
        text = page.extract_text() or ""
        if text.strip():
            pages.append(f"--- Page {index} ---\n{text.strip()}")
    return _limit("\n\n".join(pages))


def _extract_docx(path: Path) -> str:
    import docx

    document = docx.Document(str(path))
    parts = [p.text.strip() for p in document.paragraphs if p.text.strip()]
    for table in document.tables:
        for row in table.rows:
            cells = [cell.text.strip() for cell in row.cells]
            if any(cells):
                parts.append(" | ".join(cells))
    return _limit("\n".join(parts))


def _extract_xlsx(path: Path) -> str:
    import openpyxl

    workbook = openpyxl.load_workbook(str(path), read_only=True, data_only=True)
    sheets: list[str] = []
    try:
        for sheet in workbook.worksheets:
            rows: list[str] = []
            for row in sheet.iter_rows(values_only=True):
                cells = ["" if value is None else str(value) for value in row]
                if any(cell.strip() for cell in cells):
                    rows.append(" | ".join(cells))
            if rows:
                sheets.append(f"--- Sheet {sheet.title} ---\n" + "\n".join(rows))
    finally:
        workbook.close()
    return _limit("\n\n".join(sheets))


def _extract_plain(path: Path) -> str:
    data = path.read_bytes()
    for encoding in ("utf-8-sig", "utf-8", "gb18030"):
        try:
            return _limit(data.decode(encoding))
        except UnicodeDecodeError:
            continue
    return _limit(data.decode("utf-8", "replace"))


def extract_text(path: Path, name: str, extension: str = "") -> tuple[str, str]:
    """Return ``(text, note)`` for a downloaded file.

    A parse failure is reported in ``note`` rather than raised, so one bad
    attachment does not prevent other attachments and dept-kb answers.
    """
    ext = (extension or Path(name).suffix.lstrip(".")).lower()
    try:
        if ext == "pptx":
            text = _extract_pptx(path)
        elif ext == "pdf":
            text = _extract_pdf(path)
        elif ext == "docx":
            text = _extract_docx(path)
        elif ext == "xlsx":
            text = _extract_xlsx(path)
        elif ext in TEXT_EXTENSIONS:
            text = _extract_plain(path)
        elif ext in {"png", "jpg", "jpeg", "webp", "gif", "bmp"}:
            return "", "图片附件：由视觉路径随消息提供"
        else:
            return "", f"暂不支持解析 .{ext or '未知'} 文件"
    except Exception as exc:  # noqa: BLE001 - attachment errors are non-fatal
        return "", f"解析失败：{type(exc).__name__}: {exc}"
    if not text.strip():
        return "", "未提取到文字内容"
    return text, ""


def prepare_image_data_url(data: bytes, extension: str = "") -> str:
    """Downscale an image attachment and return a data URL for the vision model."""
    from PIL import Image

    image = Image.open(io.BytesIO(data))
    if getattr(image, "is_animated", False):
        image.seek(0)
    if image.mode not in {"RGB", "L"}:
        image = image.convert("RGB")
    max_side = 1600
    if max(image.size) > max_side:
        image.thumbnail((max_side, max_side), Image.Resampling.LANCZOS)
    buffer = io.BytesIO()
    image.save(buffer, format="JPEG", quality=90, optimize=True)
    encoded = base64.b64encode(buffer.getvalue()).decode("ascii")
    return "data:image/jpeg;base64," + encoded

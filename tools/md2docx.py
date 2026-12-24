# -*- coding: utf-8 -*-
"""把 docs/overview.md 转成 Word（简易 Markdown → docx，够这份设计说明用）。

用法：python tools/md2docx.py docs/overview.md "docs/yuebai-chat 是什么.docx"
"""
import re
import sys
from pathlib import Path

from docx import Document
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml.ns import qn
from docx.shared import Pt, RGBColor

BOLD = re.compile(r"\*\*(.+?)\*\*")
INLINE_CODE = re.compile(r"`([^`]+)`")


def set_cjk(font, name="微软雅黑"):
    font.name = name
    rpr = font.element.rPr
    rfonts = rpr.find(qn("w:rFonts"))
    if rfonts is None:
        rfonts = rpr.makeelement(qn("w:rFonts"), {})
        rpr.append(rfonts)
    rfonts.set(qn("w:eastAsia"), name)


def add_runs(par, text, mono=False):
    """把 **粗体** 和 `代码` 拆成 run。"""
    pos = 0
    for m in BOLD.finditer(text):
        if m.start() > pos:
            _run(par, text[pos:m.start()], mono)
        r = _run(par, m.group(1), mono)
        r.bold = True
        pos = m.end()
    if pos < len(text):
        _run(par, text[pos:], mono)


def _run(par, text, mono=False):
    if not text:
        return par.add_run("")
    # 行内的 `代码` 用等宽字体，其余原样
    r = par.add_run(text)
    if mono:
        r.font.name = "Consolas"
        r.font.size = Pt(9.5)
    return r


def main():
    src = Path(sys.argv[1])
    dst = Path(sys.argv[2])

    doc = Document()
    normal = doc.styles["Normal"]
    normal.font.size = Pt(10.5)
    set_cjk(normal.font)

    lines = src.read_text(encoding="utf-8").splitlines()
    in_code = False
    code_buf = []

    def flush_code():
        if not code_buf:
            return
        p = doc.add_paragraph()
        p.paragraph_format.space_before = Pt(4)
        p.paragraph_format.space_after = Pt(8)
        p.paragraph_format.left_indent = Pt(18)
        r = p.add_run("\n".join(code_buf))
        r.font.name = "Consolas"
        r.font.size = Pt(9)
        code_buf.clear()

    for raw in lines:
        line = raw.rstrip()
        if line.startswith("```"):
            if in_code:
                flush_code()
                in_code = False
            else:
                in_code = True
            continue
        if in_code:
            code_buf.append(raw)
            continue
        if not line.strip():
            continue
        if line.startswith("> "):
            p = doc.add_paragraph()
            p.paragraph_format.left_indent = Pt(18)
            add_runs(p, line[2:])
            for r in p.runs:
                r.font.color.rgb = RGBColor(0x66, 0x66, 0x66)
            continue
        m = re.match(r"(#{1,4})\s+(.*)", line)
        if m:
            level = len(m.group(1)) - 1
            doc.add_heading(m.group(2).strip(), level=min(level, 4))
            continue
        if re.match(r"^\s*[-*]\s+", line):
            p = doc.add_paragraph(style="List Bullet")
            add_runs(p, re.sub(r"^\s*[-*]\s+", "", line))
            continue
        m = re.match(r"^\s*\d+\.\s+(.*)", line)
        if m:
            p = doc.add_paragraph(style="List Number")
            add_runs(p, m.group(1))
            continue
        if line.strip() in ("---", "***"):
            continue
        p = doc.add_paragraph()
        p.paragraph_format.space_after = Pt(6)
        add_runs(p, line)

    flush_code()
    dst.parent.mkdir(parents=True, exist_ok=True)
    doc.save(str(dst))
    print(f"已生成 {dst}")


if __name__ == "__main__":
    main()

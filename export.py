"""Write the Excel workbook: Data (codebook columns only), Flags, Survey Log, Notes."""
from __future__ import annotations

from io import BytesIO

from openpyxl import Workbook
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter

HEAD_FILL = PatternFill("solid", fgColor="1F3A5F")
HEAD_FONT = Font(bold=True, color="FFFFFF")



def _sort_key(s):
    i = s["id"]
    return (0, i, "") if isinstance(i, int) else (1, 0, str(i or ""))


def build_workbook(surveys: list[dict], form: dict, roster: set | None = None) -> BytesIO:
    total = form["total_pages"]
    wb = Workbook()
    ws = wb.active
    ws.title = "Data"
    cols = form["columns"]
    ws.append(cols)
    for s in sorted(surveys, key=_sort_key):
        ws.append([s["row"].get(c) for c in cols])
    _style(ws, cols)
    for c, name in enumerate(cols, 1):
        if name == "Zip":
            for r in range(2, ws.max_row + 1):
                ws.cell(r, c).number_format = "@"

    wf = wb.create_sheet("Flags")
    hdr = ["ID", "Source file", "Survey #", "Page", "Paper Q", "Variable", "Issue",
           "Candidates", "Severity", "Resolved"]
    wf.append(hdr)
    for s in sorted(surveys, key=_sort_key):
        for f in s["flags"]:
            wf.append([s["id"], s["file_name"], s["ordinal"], f["page"], f["paper_q"],
                       f["var"], f["message"],
                       " | ".join(c["label"] for c in f["candidates"]),
                       f["severity"], "yes" if f["resolved"] else "no"])
    _style(wf, hdr, widths={7: 70, 8: 45})

    wl = wb.create_sheet("Survey Log")
    hdr = ["ID", "Source file", "Survey #", "Pages found", "Consent", "Unanswered items",
           "Open flags", "Resolved flags", "Status"]
    wl.append(hdr)
    for s in sorted(surveys, key=_sort_key):
        wl.append([s["id"], s["file_name"], s["ordinal"], f"{len(s['pages'])} of {total}",
                   s.get("consent"), len(s["blank_items"]), s["open_flags"],
                   sum(1 for f in s["flags"] if f["resolved"]), s["status"]])
    _style(wl, hdr)

    if roster:
        seen = {s["id"] for s in surveys}
        missing = sorted((r for r in roster if r not in seen), key=lambda x: (isinstance(x, str), x))
        wm = wb.create_sheet("Roster not seen")
        wm.append(["ID on roster but no survey found"])
        for r in missing:
            wm.append([r])
        _style(wm, ["x"])

    wn = wb.create_sheet("Notes")
    wn.append(["Topic", "Note"])
    for row in form.get("export_notes", []):
        wn.append(list(row))
    _style(wn, ["Topic", "Note"], widths={1: 22, 2: 110})

    buf = BytesIO()
    wb.save(buf)
    buf.seek(0)
    return buf


def _style(ws, headers, widths=None):
    for c in range(1, len(headers) + 1):
        cell = ws.cell(1, c)
        cell.fill, cell.font = HEAD_FILL, HEAD_FONT
        cell.alignment = Alignment(vertical="center")
        w = (widths or {}).get(c, max(10, min(len(str(headers[c - 1])) + 3, 28)))
        ws.column_dimensions[get_column_letter(c)].width = w
    ws.freeze_panes = "B2" if len(headers) > 8 else "A2"
    ws.auto_filter.ref = ws.dimensions

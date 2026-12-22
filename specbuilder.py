"""Build spec.json for a form from its QSF plus a small hand-edited mapping.json.

    python specbuilder.py config/forms/pre_survey_2026 [--codebook codebook.xlsx]

The QSF supplies question wording, answer options and numeric codes.
mapping.json supplies what the QSF cannot know:
  * which printed page each question is on, and the paper question number
  * output column names (e.g. the codebook's names for multi-select options)
  * documented exceptions (code_map, paper_labels), checks and settings

Item types in mapping.json
  single   one choice.     qsf, paper_q, page, [code_map {pos: code}], [paper_labels {pos: text}],
                           [log_only]  (kept out of the Data sheet)
  grid     matrix; one single-select row per statement.
           qsf, paper_q, page, var_prefix, rows [names in QSF row order], [text_row, text_col]
  multi    check all that apply. var, qsf, paper_q, page, columns [one name per option, QSF order],
           text_col, text_option (option position with a write-in line), exclusive [positions],
           [select_one_on_paper]
  id | number | zip | text    handwritten entry. var, paper_q, page, [qsf], [min, max], [prompt], [hint]
Positions are 1-based, in the QSF's displayed choice order.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import formspec
from formspec import clean


def _opts(var, p, spec_item):
    order = p.get("ChoiceOrder") or list(p["Choices"])
    rec = p.get("RecodeValues") or {}
    code_map = {int(k): v for k, v in spec_item.get("code_map", {}).items()}
    labels = {int(k): v for k, v in spec_item.get("paper_labels", {}).items()}
    out = []
    for pos, cid in enumerate(order, 1):
        if pos in code_map:
            code = code_map[pos]
        else:
            v = rec.get(str(cid))
            code = pos if v in (None, "") else int(float(v))
        label = labels.get(pos) or clean(p["Choices"][str(cid)]["Display"])
        out.append({"id": str(pos), "label": label, "code": code})
    return out


def build_spec(mapping: dict, qsf_path: str) -> dict:
    with open(qsf_path, encoding="utf-8-sig") as f:
        qsf = json.load(f)
    Q = {e["Payload"]["DataExportTag"]: e["Payload"]
         for e in qsf["SurveyElements"] if e["Element"] == "SQ"}
    items: dict[str, dict] = {}
    order: list[str] = []

    def add(it):
        if it["var"] in items:
            raise ValueError(f"duplicate item {it['var']}")
        items[it["var"]] = it
        order.append(it["var"])

    for m in mapping["items"]:
        t = m["type"]
        if t == "single":
            p = Q[m["qsf"]]
            var = m["var"]
            add(dict(var=var, kind="single", page=m["page"], paper_q=m["paper_q"],
                     prompt=clean(p["QuestionText"]), options=_opts(var, p, m),
                     cols=[] if m.get("log_only") else [var],
                     log_only=bool(m.get("log_only"))))
        elif t == "grid":
            g = Q[m["qsf"]]
            ans = [(clean(g["Answers"][str(a)]["Display"]), int(float(g["RecodeValues"][str(a)])))
                   for a in g["AnswerOrder"]]
            stem = clean(g["QuestionText"])
            if len(m["rows"]) != len(g["ChoiceOrder"]):
                raise ValueError(f"grid {m['qsf']}: {len(m['rows'])} row names for {len(g['ChoiceOrder'])} rows")
            for name, cid in zip(m["rows"], g["ChoiceOrder"]):
                var = m["var_prefix"] + name
                row = clean(g["Choices"][str(cid)]["Display"])
                is_text = name == m.get("text_row")
                add(dict(var=var, kind="single", page=m["page"], paper_q=m["paper_q"], grid=True,
                         prompt=f"{stem}  ROW: {row}", row_label=row,
                         options=[{"id": str(i), "label": lab, "code": code}
                                  for i, (lab, code) in enumerate(ans, 1)],
                         cols=[var] + ([m["text_col"]] if is_text else []),
                         text_col=m["text_col"] if is_text else None))
        elif t == "multi":
            p = Q[m["qsf"]]
            order_ids = p["ChoiceOrder"]
            if len(order_ids) != len(m["columns"]):
                raise ValueError(f"{m['var']}: {len(order_ids)} options but {len(m['columns'])} column names")
            opts = [{"id": str(pos), "col": col,
                     "label": clean(p["Choices"][str(cid)]["Display"]).rstrip(":").strip()}
                    for pos, (cid, col) in enumerate(zip(order_ids, m["columns"]), 1)]
            add(dict(var=m["var"], kind="multi", page=m["page"], paper_q=m["paper_q"],
                     prompt=clean(p["QuestionText"]), options=opts,
                     cols=list(m["columns"]) + [m["text_col"]],
                     text_col=m["text_col"], text_option=str(m["text_option"]),
                     exclusive=[str(x) for x in m.get("exclusive", [])],
                     select_one_on_paper=bool(m.get("select_one_on_paper"))))
        elif t in ("id", "number", "zip", "text"):
            prompt = m.get("prompt") or clean(Q[m["qsf"]]["QuestionText"])
            it = dict(var=m["var"], kind=t, page=m["page"], paper_q=m["paper_q"],
                      prompt=prompt, cols=[m["var"]],
                      min=m.get("min"), max=m.get("max"))
            if m.get("hint"):
                it["hint"] = m["hint"]
            add(it)
        else:
            raise ValueError(f"unknown item type {t!r}")

    total = mapping["total_pages"]
    pages = {p: [v for v in order if items[v]["page"] == p] for p in range(1, total + 1)}
    return {"name": mapping["name"], "total_pages": total,
            "page_marker": mapping["page_marker"],
            "reading_notes": mapping.get("reading_notes", []),
            "settings": mapping["settings"], "items": items,
            "pages": {str(k): v for k, v in pages.items()},
            "columns": mapping["output_columns"],
            "export_notes": mapping.get("export_notes", [])}


def codebook_names(path: str, sheet: str | None = None) -> set[str]:
    """All values in the 'VARIABLE NAME' column of a codebook workbook."""
    from openpyxl import load_workbook
    wb = load_workbook(path, data_only=True, read_only=True)
    ws = wb[sheet] if sheet else wb.worksheets[0]
    names, col = set(), None
    for row in ws.iter_rows(values_only=True):
        if col is None:
            for i, v in enumerate(row):
                if str(v or "").strip().upper() == "VARIABLE NAME":
                    col = i
            continue
        if col < len(row) and row[col]:
            names.add(str(row[col]).strip())
    return names


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("form_dir")
    ap.add_argument("--codebook", help="codebook .xlsx; reports output columns it does not contain")
    ap.add_argument("--sheet", help="codebook sheet name (default: first sheet)")
    a = ap.parse_args(argv)
    d = Path(a.form_dir)
    mapping = json.loads((d / "mapping.json").read_text(encoding="utf-8"))
    spec = build_spec(mapping, str(d / mapping["qsf"]))
    (d / "spec.json").write_text(json.dumps(spec, indent=1, ensure_ascii=False), encoding="utf-8")
    formspec.load_spec.cache_clear()
    try:
        formspec.load_spec(str(d / "spec.json"))
    except ValueError as e:
        print(e, file=sys.stderr)
        return 1
    n_items = len(spec["items"])
    print(f"Wrote {d / 'spec.json'}: {n_items} items on {spec['total_pages']} pages, "
          f"{len(spec['columns'])} output columns. Spec is consistent.")
    if a.codebook:
        names = codebook_names(a.codebook, a.sheet)
        missing = [c for c in spec["columns"] if c not in names]
        print(f"{len(missing)} output column(s) are not in the codebook:", ", ".join(missing) or "none")
    return 0


if __name__ == "__main__":
    sys.exit(main())

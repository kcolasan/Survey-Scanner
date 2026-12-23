"""Turn what was read from a page into column values plus review flags.

Policies (agreed with the project team):
  * single-select with 2+ marks  -> left blank, flagged, both candidates shown
  * multi-select, question answered -> 1 for marked boxes, 0 for unmarked boxes
  * multi-select, nothing marked    -> every column left blank (not 0)
  * write-in text with its box unchecked -> text kept, flagged
"""
from __future__ import annotations

import re

from formspec import clean, option_by_id


def _flag(code, severity, message, candidates=None):
    return {"code": code, "severity": severity, "message": message,
            "candidates": candidates or []}


def _ids(item, seq):
    seen, out = set(), []
    for x in seq or []:
        x = str(x)
        if x not in seen and option_by_id(item, x):
            seen.add(x)
            out.append(x)
    return out


def _cands(item, ids):
    return [{"id": i, "label": option_by_id(item, i)["label"]} for i in ids]


# a suggested number at least this likely is shown as a normal suggestion; below it, as unsure
SUGGEST_SURE = 0.85

CHECK_BLANK = ("No mark was found for this question. Check the scan in case a light or small mark was missed "
               "(saving the page confirms it was left blank).")


def resolve_item(item: dict, res: dict | None) -> tuple[dict, list, dict]:
    """Return (values by column, flags, selection) for one item.

    `res` uses the extractor's format:
      choice items: {"marked": [ids], "uncertain": [ids], "write_in": str}
      text items:   {"text": str, "legible": bool}
    Pages read in the browser (web/omr.js) can't read handwriting; they report
    "handwriting": true (text items) or "write_in_ink": true (write-in lines) so the
    reviewer is asked to type it.
    `selection` is what the review screen shows as the current answer.
    """
    res = res or {}
    kind = item["kind"]
    values = {c: None for c in item["cols"]}
    flags: list = []

    if kind == "single":
        marked = _ids(item, res.get("marked"))
        unc = [i for i in _ids(item, res.get("uncertain")) if i not in marked]
        wi = clean(res.get("write_in"))
        if len(marked) == 1:
            if item["cols"]:
                values[item["var"]] = option_by_id(item, marked[0])["code"]
            if unc:
                flags.append(_flag("stray_mark", "warn",
                    "One clear mark plus a faint or ambiguous mark on another option.",
                    _cands(item, marked + unc)))
        elif len(marked) > 1:
            flags.append(_flag("double_mark", "warn",
                "More than one option is marked; left blank.", _cands(item, marked)))
        elif unc:
            flags.append(_flag("uncertain_mark", "warn",
                "A mark may be present but is faint or ambiguous; left blank.",
                _cands(item, unc)))
        elif res.get("check_blank") and not (item.get("text_col") and not res.get("write_in_ink")):
            # an "Other - please specify" row left completely empty is normal: no flag.
            # If something is written on its line, the type_in flag below still asks for it.
            flags.append(_flag("check_blank", "warn", CHECK_BLANK))
        if item.get("text_col"):
            values[item["text_col"]] = wi or None
            if not wi and res.get("write_in_ink"):
                flags.append(_flag("type_in", "warn",
                    "Something is written in this row's write-in space. Type it (or confirm it is blank)."))
            if wi and not marked:
                flags.append(_flag("writein_no_mark", "warn",
                    f"Write-in text found (\"{wi}\") but no answer is marked in that row."))
        sel = marked if len(marked) == 1 else []
        return values, flags, {"selected": sel, "text": wi or None}

    if kind == "multi":
        marked = _ids(item, res.get("marked"))
        unc = [i for i in _ids(item, res.get("uncertain")) if i not in marked]
        wi = clean(res.get("write_in"))
        answered = bool(marked or wi)
        for o in item["options"]:
            values[o["col"]] = (1 if o["id"] in marked else 0) if answered else None
        values[item["text_col"]] = wi or None
        if not wi and res.get("write_in_ink"):
            flags.append(_flag("type_in", "warn",
                "Something is written on the write-in line. Type it (or confirm it is blank)."))
        if wi and item["text_option"] not in marked:
            lab = option_by_id(item, item["text_option"])["label"]
            flags.append(_flag("writein_no_box", "warn",
                f"Write-in text found (\"{wi}\") but the \"{lab}\" box is not checked. "
                "Text kept; box left as unchecked."))
        ex = [i for i in item["exclusive"] if i in marked]
        if ex and len(marked) > 1:
            flags.append(_flag("exclusive_conflict", "warn",
                "An exclusive option (such as \"None\" or \"Prefer not to answer\") "
                "is marked together with other options.", _cands(item, marked)))
        if unc:
            flags.append(_flag("uncertain_mark", "warn",
                "Possible extra mark that is faint or ambiguous.", _cands(item, unc)))
        if res.get("check_blank") and not marked and not unc:
            flags.append(_flag("check_blank", "warn", CHECK_BLANK))
        if item.get("select_one_on_paper") and len(marked) > 1:
            flags.append(_flag("select_one_violated", "info",
                "Paper says \"Select one\" but more than one box is marked. "
                "All marked boxes were kept.", _cands(item, marked)))
        return values, flags, {"selected": marked, "text": wi or None}

    # text / number / id / zip
    raw = clean(res.get("text"))
    var = item["var"]
    if not raw:
        sug = clean(res.get("suggest"))
        if res.get("handwriting"):
            if sug:
                sure = (res.get("suggest_conf") or 0) >= SUGGEST_SURE
                flags.append(_flag("type_in", "warn",
                    f"Handwriting found here. The reader suggests \"{sug}\""
                    + ("" if sure else " but is not sure") + ": check it against the scan, correct it if needed, and save."))
            else:
                flags.append(_flag("type_in", "warn", "Handwriting found here. Type what is written."))
        return values, flags, {"selected": [], "text": None,
                               "suggest": sug or None, "suggest_conf": res.get("suggest_conf")}
    if res.get("legible") is False:
        flags.append(_flag("illegible", "warn", f"Handwriting hard to read (read as \"{raw}\")."))
    val = raw
    if kind in ("id", "number"):
        compact = re.sub(r"\s+", "", raw).rstrip(".")
        if re.fullmatch(r"\d+", compact):
            val = int(compact)
        else:
            flags.append(_flag("not_numeric", "warn", f"Expected a whole number, read \"{raw}\"."))
    elif kind == "zip":
        compact = re.sub(r"[\s-]", "", raw)
        val = compact
        if not re.fullmatch(r"\d{5}", compact):
            flags.append(_flag("bad_zip", "warn", f"Zip code should be 5 digits, read \"{raw}\"."))
    if isinstance(val, int) and item.get("min") is not None:
        if val < item["min"] or val > item["max"]:
            flags.append(_flag("out_of_range", "warn",
                f"Value {val} is outside the expected range {item['min']}-{item['max']}."))
    values[var] = val
    return values, flags, {"selected": [], "text": str(val)}

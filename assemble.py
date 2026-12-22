"""Group pages into surveys, resolve every item, validate, apply human corrections.

Everything survey-specific (page count, ID item, consent rule, site ranges, skip rules)
comes from the form spec's `settings`; nothing here is tied to one survey.
"""
from __future__ import annotations

from formspec import option_by_id
from resolve import resolve_item
from store import natural_key


def site_for(id_value, ranges):
    if isinstance(id_value, int):
        for s in ranges:
            if s["min"] <= id_value <= s["max"]:
                return s
    return None


def _split_pages(file_info: dict, raws: list) -> list[dict]:
    """Walk a file's pages in scan order and cut a new survey at each page 1."""
    # A new survey starts at page 1, or when a page number repeats (which means the
    # previous survey's page 1 was lost).  Pages that merely arrive out of order stay
    # in the same survey, because the printed number, not position, decides where
    # each page's answers go.
    surveys, cur = [], None
    for idx, raw in enumerate(raws):
        if raw is not None and raw.get("blank"):
            continue   # an empty back of a sheet (two-sided scanning): not part of any survey
        if raw is None or raw.get("error"):
            page_no = None
        else:
            page_no = raw.get("spec_page")
        if cur is None or page_no == 1 or (page_no is not None and page_no in cur["pages"]):
            cur = {"pages": {}, "unreadable": []}
            surveys.append(cur)
        if page_no is None:
            cur["unreadable"].append(idx)
        else:
            cur["pages"][page_no] = {"idx": idx, "raw": raw}
    return surveys


def build_surveys(form: dict, store, cfg: dict | None = None) -> list[dict]:
    registry = store.registry()
    overrides = store.overrides()
    roster = store.roster()
    out = []

    for fhash in sorted(registry, key=lambda h: natural_key(registry[h]["name"])):
        info = registry[fhash]
        raws = [store.load_raw(fhash, i) for i in range(info["pages"])]
        for n, sv in enumerate(_split_pages(info, raws), 1):
            out.append(_build_one(form, fhash, info, n, sv, overrides, roster))

    # cross-survey check: duplicate IDs
    by_id: dict = {}
    for s in out:
        if s["id"] not in (None, ""):
            by_id.setdefault(s["id"], []).append(s)
    id_var = form["settings"]["id_item"]
    for sid, group in by_id.items():
        if len(group) > 1:
            for s in group:
                names = ", ".join(f"{g['file_name']} #{g['ordinal']}" for g in group if g is not s)
                _add(s, id_var, "duplicate_id", "error", f"ID {sid} also appears on: {names}.")
    return out


# Checks that depend on other surveys or on the roster are only cleared by an
# explicit "accept as is", not merely because a value was edited.
NEEDS_CONFIRM = {"duplicate_id", "id_not_on_roster", "id_no_site", "missing_id"}


def _add(s, var, code, severity, message, candidates=None, page=None):
    ov = s["overrides"].get(var)
    resolved = bool(ov) and (code not in NEEDS_CONFIRM or bool(ov.get("confirmed")))
    item = s["form"]["items"].get(var)
    s["flags"].append({
        "survey_key": s["key"], "var": var, "code": code, "severity": severity,
        "message": message, "candidates": candidates or [],
        "page": page or (item["page"] if item else None),
        "paper_q": item["paper_q"] if item else "",
        "resolved": resolved})


def _build_one(form, fhash, info, ordinal, sv, overrides, roster) -> dict:
    st = form["settings"]
    total = form["total_pages"]
    id_var = st["id_item"]
    key = f"{fhash}-{ordinal}"
    s = {"key": key, "file_hash": fhash, "file_name": info["name"], "ordinal": ordinal,
         "form": form, "overrides": overrides.get(key, {}), "pages": sv["pages"],
         "items": {}, "row": {}, "flags": [], "id": None, "site": None, "consent": None}

    # ---- page-level problems ---------------------------------------------
    def has_items(p):
        return bool(form["pages"].get(p) or form["pages"].get(str(p)))

    # a page with no questions (e.g. one left blank on purpose) is not reported missing
    for p in [p for p in range(1, total + 1) if p not in sv["pages"] and has_items(p)]:
        _add(s, "", "missing_page", "error", f"Page {p} of {total} was not found in the scan.", page=p)
    for idx in sv["unreadable"]:
        _add(s, "", "page_failed", "error",
             f"Page at scan position {idx + 1} in {info['name']} could not be read (see Process log). Retry processing.")
    for p, pg in sv["pages"].items():
        raw = pg["raw"]
        if raw.get("local") and raw.get("page_note") and raw.get("footer_page") is not None:
            _add(s, "", "page_check", "warn", f"Page {p}: {raw['page_note']}", page=p)
        if raw.get("footer_page") is None:
            _add(s, "", "footer_unreadable", "warn",
                 f"Could not be sure which page this is (it looks most like page {p}). Check it is the right page, and check its answers.", page=p)
        elif raw.get("footer_total") not in (None, total):
            _add(s, "", "footer_total", "warn",
                 f"Page footer says 'of {raw['footer_total']}' (expected {total}). Is this the right form version?", page=p)

    # ---- items -------------------------------------------------------------
    for page_no, var_list in form["pages"].items():
        pg = sv["pages"].get(page_no)
        for var in var_list:
            item = form["items"][var]
            ov = s["overrides"].get(var)
            raw_res = pg["raw"].get("items", {}).get(var) if pg else None
            if ov and not ov.get("confirmed"):
                res = {"marked": ov.get("selected", []), "write_in": ov.get("text"),
                       "text": ov.get("text"), "legible": True}
                values, flags, sel = resolve_item(item, res)
                # keep the issues found in the original reading so the Flags sheet
                # still shows what was wrong and that a reviewer resolved it
                have = {f["code"] for f in flags}
                flags += [f for f in resolve_item(item, raw_res)[1] if f["code"] not in have]
            else:
                values, flags, sel = resolve_item(item, raw_res)
            s["items"][var] = {"values": values, "selection": sel,
                               "answered": any(v not in (None, "") for v in values.values()),
                               "overridden": bool(ov)}
            s["row"].update(values)
            for f in flags:
                _add(s, var, f["code"], f["severity"], f["message"], f["candidates"])

    row = s["row"]

    # ---- consent -----------------------------------------------------------
    c = st.get("consent")
    if c:
        picked = s["items"][c["item"]]["selection"]["selected"]
        s["consent"] = option_by_id(form["items"][c["item"]], picked[0])["label"] if picked else None
        if s["consent"] != c["accept"]:
            _add(s, c["item"], "no_consent", "error",
                 f"Consent is not marked {c['accept']} ({s['consent'] or 'not marked'}).")

    # ---- name visible on the form (privacy) ---------------------------------
    vn = st.get("check_visible_name")
    if vn:
        pg = sv["pages"].get(vn["page"])
        if pg and pg["raw"].get("legible_name_present"):
            _add(s, id_var, "name_visible", "error",
                 f"A legible name appears on page {vn['page']}. Redact it before sharing or exporting.",
                 page=vn["page"])

    # ---- ID, site, roster ---------------------------------------------------
    sid = row.get(id_var)
    s["id"] = sid
    if sid in (None, ""):
        _add(s, id_var, "missing_id", "error", "No respondent ID yet: type it from the scan.")
    else:
        site_cfg = st.get("site")
        if site_cfg:
            site = site_for(sid, site_cfg["ranges"])
            row[site_cfg["column"]] = site["code"] if site else None
            if site:
                s["site"] = site["name"]
            else:
                _add(s, id_var, "id_no_site", "warn",
                     f"ID {sid} is outside the known site ranges, so {site_cfg['column']} was left blank.")
        if roster and sid not in roster:
            _add(s, id_var, "id_not_on_roster", "error", f"ID {sid} is not on the roster of valid IDs.")

    # ---- skip logic (from the spec) -----------------------------------------
    for rule in st.get("skip_rules", []):
        cond = row.get(rule["when"]["var"])
        if cond in rule["when"]["in"]:
            if "require" in rule and row.get(rule["require"]) in (None, ""):
                _add(s, rule["require"], "skip_logic", "warn", rule["message"])
            if "forbid" in rule and row.get(rule["forbid"]) not in (None, ""):
                _add(s, rule["forbid"], "skip_logic", "warn", rule["message"])

    # ---- summary -------------------------------------------------------------
    skip_in_summary = {id_var} | ({c["item"]} if c else set())
    s["blank_items"] = [v for v, it in s["items"].items()
                        if v not in skip_in_summary and not it["answered"]]
    open_flags = [f for f in s["flags"] if not f["resolved"]]
    s["open_flags"] = len(open_flags)
    s["status"] = ("needs review" if any(f["severity"] != "info" for f in open_flags)
                   else "reviewed" if s["flags"] else "clean")
    return s

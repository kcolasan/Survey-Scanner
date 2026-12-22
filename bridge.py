"""Glue between the browser version of the app (web/app.js) and the Python engine.

The page runs this module in Pyodide (Python compiled to WebAssembly). The browser
keeps everything in its own storage (IndexedDB) and hands the data to this module;
this module runs the same engine as the local app (formspec, resolve, assemble,
export) and hands back JSON or bytes. Nothing here touches the network.
"""
from __future__ import annotations

import json
import re
import time

import assemble
import export
import extractor
import formspec
import layout
import specbuilder

FORM: dict | None = None


class MemStore:
    """The parts of store.Store that assemble.build_surveys reads, held in memory."""

    def __init__(self):
        self.files: dict = {}        # fhash -> {"name", "pages", "added"}
        self.raws: dict = {}         # "fhash/idx" -> raw page reading
        self.ov: dict = {}           # survey key -> var -> override
        self.roster_set: set = set()

    def registry(self):
        return self.files

    def load_raw(self, fhash, idx):
        return self.raws.get(f"{fhash}/{idx}")

    def overrides(self):
        return self.ov

    def roster(self):
        return self.roster_set


STORE = MemStore()
_cache = {"surveys": None}


def _dirty():
    _cache["surveys"] = None


def parse_roster(text: str) -> set:
    out = set()
    for tok in re.split(r"[\s,;]+", text or ""):
        tok = tok.strip()
        if tok.isdigit():
            out.add(int(tok))
        elif tok and not tok.lower().startswith(("id", "member")):
            out.add(tok)
    return out


# ------------------------------------------------------------------ form ---
def load_form(spec_text: str) -> str:
    """Validate and load a spec.json. Returns a JSON summary, or raises ValueError."""
    global FORM
    path = "/tmp/spec.json"
    with open(path, "w", encoding="utf-8") as f:
        f.write(spec_text)
    formspec.load_spec.cache_clear()
    FORM = formspec.load_spec(path)
    _dirty()
    return json.dumps(form_summary())


def build_spec(mapping_text: str, qsf_text: str) -> str:
    """Build spec.json text from a mapping.json and a QSF (same as specbuilder.py)."""
    path = "/tmp/survey.qsf"
    with open(path, "w", encoding="utf-8") as f:
        f.write(qsf_text)
    spec = specbuilder.build_spec(json.loads(mapping_text), path)
    return json.dumps(spec, indent=1, ensure_ascii=False)


def form_summary() -> dict:
    if FORM is None:
        return {}
    return {"name": FORM["name"], "total_pages": FORM["total_pages"],
            "items": FORM["items"], "pages": {str(k): v for k, v in FORM["pages"].items()},
            "columns": FORM["columns"], "id_item": FORM["settings"]["id_item"]}


# ------------------------------------------------------------------ state ---
def set_state(files_json: str, raws_json: str, overrides_json: str, roster_text: str):
    STORE.files = json.loads(files_json or "{}")
    STORE.raws = json.loads(raws_json or "{}")
    STORE.ov = json.loads(overrides_json or "{}")
    STORE.roster_set = parse_roster(roster_text)
    _dirty()


def put_file(fhash: str, info_json: str):
    STORE.files[fhash] = json.loads(info_json)
    _dirty()


def remove_file(fhash: str):
    STORE.files.pop(fhash, None)
    for k in [k for k in STORE.raws if k.startswith(fhash + "/")]:
        del STORE.raws[k]
    _dirty()


def put_raw(key: str, raw_json: str):
    STORE.raws[key] = json.loads(raw_json)
    _dirty()


def set_roster(text: str) -> int:
    STORE.roster_set = parse_roster(text)
    _dirty()
    return len(STORE.roster_set)


def build_layout(runs_json: str) -> str:
    """Answer-box and handwriting positions on the blank form (see layout.py).
    runs_json: one list of positioned text runs per page, from pdf.js."""
    return json.dumps(layout.build_layout(FORM, json.loads(runs_json)))


# ------------------------------------------------------------- reading -----
def request_body(spec_page: int, model: str, effort: str) -> str:
    """The API request for one page; the page fills in the image data."""
    return json.dumps(extractor.request_body(FORM, spec_page, "", model or None, effort or None))


def parse_response(resp_json: str, spec_page: int) -> str:
    """Returns {"ok": raw} or {"retry": msg} or {"error": msg}."""
    try:
        raw = extractor.parse_response(json.loads(resp_json), FORM, spec_page)
    except extractor.RetryableResponse as e:
        return json.dumps({"retry": str(e)})
    except extractor.ExtractionError as e:
        return json.dumps({"error": str(e)})
    return json.dumps({"ok": raw})


def replay_fixture(fixture_json: str, spec_page: int) -> str:
    """Demo mode: a saved reading, normalised the same way as a live one."""
    return json.dumps(extractor.normalise(json.loads(fixture_json), FORM, spec_page, keep_all=True))


# -------------------------------------------------------------- surveys ----
def _surveys():
    if _cache["surveys"] is None:
        _cache["surveys"] = assemble.build_surveys(FORM, STORE)
    return _cache["surveys"]


def _plain(s: dict) -> dict:
    out = {k: v for k, v in s.items() if k not in ("form", "pages")}
    out["pages"] = {str(p): pg["idx"] for p, pg in s["pages"].items()}
    return out


def surveys_json() -> str:
    return json.dumps([_plain(s) for s in _surveys()], default=str)


def save_page(key: str, page: int, values_json: str, ack_page_level: bool) -> str:
    """Same rules as the local app's review form. values: var -> {"sel": [...], "txt": str}."""
    s = next((x for x in _surveys() if x["key"] == key), None)
    if s is None:
        raise ValueError("unknown survey " + key)
    values = json.loads(values_json)
    stamp = time.strftime("%Y-%m-%d %H:%M:%S")
    changed = 0
    for var in FORM["pages"][page]:
        item = FORM["items"][var]
        v = values.get(var, {})
        sel = [x for x in v.get("sel", []) if x] if item["kind"] in ("single", "multi") else []
        txt = (v.get("txt") or "").strip() or None
        cur = s["items"][var]
        old_sel, old_txt = cur["selection"]["selected"], cur["selection"]["text"]
        has_open = any(not f["resolved"] and f["var"] == var for f in s["flags"])
        if sorted(sel) != sorted(old_sel) or (txt or None) != (old_txt or None):
            STORE.ov.setdefault(key, {})[var] = {"selected": sel, "text": txt, "at": stamp}
            changed += 1
        elif has_open:
            STORE.ov.setdefault(key, {})[var] = {"confirmed": True, "at": stamp}
            changed += 1
    if ack_page_level:
        STORE.ov.setdefault(key, {})[""] = {"confirmed": True, "at": stamp}
        changed += 1
    _dirty()
    return json.dumps({"changed": changed, "overrides": STORE.ov})


def clear_override(key: str, var: str) -> str:
    if STORE.ov.get(key, {}).pop(var, None) is not None:
        _dirty()
    return json.dumps(STORE.ov)


def export_xlsx():
    buf = export.build_workbook(_surveys(), FORM, STORE.roster_set)
    return buf.getvalue()

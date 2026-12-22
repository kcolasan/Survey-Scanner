"""Loads a form spec (spec.json) and offers small helpers.

A spec is a self-contained description of one paper form: pages, questions, options,
numeric codes, output columns and checks. Nothing in the engine is specific to any
survey; to support a new survey you produce a new spec (see specbuilder.py).
"""
from __future__ import annotations

import html
import json
import re
from functools import lru_cache


def clean(s) -> str:
    s = re.sub(r"<[^>]+>", " ", s or "")
    s = html.unescape(s).replace("\xa0", " ")
    return re.sub(r"\s+", " ", s).strip()


def option_by_id(item: dict, oid: str):
    for o in item.get("options", []):
        if o["id"] == oid:
            return o
    return None


def validate_spec(spec: dict) -> list[str]:
    """Return a list of problems (empty if the spec is internally consistent)."""
    errs = []
    items, pages, cols = spec["items"], spec["pages"], spec["columns"]
    total = spec["total_pages"]
    if sorted(pages) != list(range(1, total + 1)):
        errs.append(f"pages must be numbered 1..{total}")
    seen = set()
    for p, vars_ in pages.items():
        for v in vars_:
            if v not in items:
                errs.append(f"page {p} lists unknown item {v}")
            elif items[v]["page"] != p:
                errs.append(f"item {v} says page {items[v]['page']} but is listed on page {p}")
            if v in seen:
                errs.append(f"item {v} appears on more than one page")
            seen.add(v)
    for v in items:
        if v not in seen:
            errs.append(f"item {v} is not on any page")
    produced = [c for it in items.values() for c in it["cols"]]
    site = spec["settings"].get("site")
    if site:
        produced.append(site["column"])
    for c in produced:
        if produced.count(c) > 1:
            errs.append(f"column {c} is produced by more than one item")
    for c in cols:
        if c not in produced:
            errs.append(f"output column {c} is not produced by any item")
    for c in set(produced):
        if c not in cols:
            errs.append(f"column {c} is produced but not listed in output_columns "
                        "(add it, or it will be missing from the export)")
    if len(set(cols)) != len(cols):
        errs.append("output_columns has duplicate names")
    for v, it in items.items():
        ids = [o["id"] for o in it.get("options", [])]
        if len(ids) != len(set(ids)):
            errs.append(f"item {v} has duplicate option ids")
    st = spec["settings"]
    for key in ("id_item",):
        if st.get(key) not in items:
            errs.append(f"settings.{key} refers to unknown item {st.get(key)}")
    if st.get("consent"):
        c = st["consent"]
        if c["item"] not in items:
            errs.append(f"settings.consent.item {c['item']} is not an item")
        elif c["accept"] not in [o["label"] for o in items[c["item"]]["options"]]:
            errs.append(f"consent accept label {c['accept']!r} is not an option of {c['item']}")
    for r in st.get("skip_rules", []):
        for k in ("require", "forbid"):
            if k in r and r[k] not in items:
                errs.append(f"skip rule refers to unknown item {r[k]}")
        if r["when"]["var"] not in items:
            errs.append(f"skip rule refers to unknown item {r['when']['var']}")
    return errs


@lru_cache(maxsize=8)
def load_spec(path: str) -> dict:
    with open(path, encoding="utf-8") as f:
        spec = json.load(f)
    spec["pages"] = {int(k): v for k, v in spec["pages"].items()}
    errs = validate_spec(spec)
    if errs:
        raise ValueError("Invalid form spec " + path + ":\n  " + "\n  ".join(errs))
    spec.setdefault("reading_notes", [])
    spec.setdefault("export_notes", [])
    return spec

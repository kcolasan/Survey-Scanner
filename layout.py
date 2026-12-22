"""Find where each answer box and handwriting area is on the blank paper form.

Input: the form spec, and the text of the blank form's PDF as positioned text runs
(what pdf.js `getTextContent()` gives, one list per page):
    {"s": text, "x": left, "y": baseline (from the top), "w": width, "h": font size, "font": family}
Units are PDF points, measured from the top-left corner of the page.

Answer boxes are the printed bubble ("o" in a monospace font) and checkbox ("▢")
characters. Each one is tied to a question by the question number printed above it,
and to an answer option by the label printed to its right (grid rows by their row text,
grid columns left to right). Anything that can't be tied by its label falls back to its
position within the question, and is reported in `notes`, so a person can check it.

Output (JSON-serialisable):
    {"pages": {"<n>": {"boxes": [{"var", "opt", "shape", "x0", "y0", "x1", "y1",
                                  "lx1"}],          # lx1: right end of the label
                        "zones": [{"var", "role", "x0", "y0", "x1", "y1"}]}},
     "notes": [...], "problems": [...]}
role is "text" for a handwritten answer (ID, number, zip) and "write_in" for the
handwritten line of an "Other" option. Box rectangles are approximate (from the font
metrics); the browser refines them on the rendered blank page.
"""
from __future__ import annotations

import re
import unicodedata

BUBBLE_CHARS = {"o"}
SQUARE_CHARS = {"▢", "☐", "□"}
FOOTER_TOP = 725.0           # runs below this are the page footer
LINE_TOL = 2.5               # runs within this many points share a line


def norm(s: str) -> str:
    s = unicodedata.normalize("NFKD", s or "").lower()
    s = s.replace("’", "'").replace("‘", "'").replace("“", '"').replace("”", '"')
    return re.sub(r"[^a-z0-9]+", "", s)


def _is_box(r) -> str | None:
    t = r["s"].strip()
    if t in SQUARE_CHARS:
        return "square"
    if t in BUBBLE_CHARS and r.get("font") == "monospace" and r["h"] >= 14:
        return "circle"
    return None


def _box_rect(r, shape):
    x, y = r["x"], r["y"]
    if shape == "circle":     # Courier "o": a ring between the baseline and the x-height
        return x + 1.0, y - 9.5, x + 10.5, y + 1.0
    return x + 0.5, y - 11.5, x + 12.0, y + 1.5


def _lines(runs):
    """Group text runs into lines: [(y, [runs sorted by x])]."""
    out = []
    for r in sorted(runs, key=lambda r: (r["y"], r["x"])):
        if out and abs(out[-1][0] - r["y"]) <= LINE_TOL:
            out[-1][1].append(r)
        else:
            out.append([r["y"], [r]])
    return [(y, sorted(rs, key=lambda r: r["x"])) for y, rs in out]


def _underscores(r):
    """Rectangles (x0, x1) of each run of underscores inside a text run."""
    s = r["s"]
    if "__" not in s or not s:
        return []
    cw = r["w"] / max(len(s), 1)
    return [(r["x"] + m.start() * cw, r["x"] + m.end() * cw) for m in re.finditer(r"_{2,}", s)]


def _write_zone(y, x0, x1, page_w):
    # handwriting sits on and above the line; allow a little below and to the right
    return {"x0": max(x0 - 6, 0), "y0": y - 17, "x1": min(x1 + 30, page_w - 20), "y1": y + 5}


def _match_label(opts, label, used):
    """Best option for a printed label: same text, or one is a prefix of the other."""
    lab = norm(label)
    if not lab:
        return None
    best, score = None, 0
    for o in opts:
        if o["id"] in used:
            continue
        ol = norm(o["label"])
        if not ol:
            continue
        if ol == lab:
            s = 1000
        elif lab.startswith(ol) or ol.startswith(lab):
            s = 500 + min(len(ol), len(lab))
        else:
            n = 0
            while n < min(len(ol), len(lab)) and ol[n] == lab[n]:
                n += 1
            s = n if n >= 8 else 0
        if s > score:
            best, score = o, s
    return best


def build_layout(spec: dict, pages_runs: list[list[dict]], page_w: float = 612.0) -> dict:
    total = spec["total_pages"]
    out = {"pages": {}, "notes": [], "problems": []}
    if len(pages_runs) != total:
        out["problems"].append(f"The blank form has {len(pages_runs)} pages; the spec expects {total}.")
    for pno in range(1, total + 1):
        page = {"boxes": [], "zones": []}
        out["pages"][str(pno)] = page
        vars_ = spec["pages"].get(pno) or spec["pages"].get(str(pno)) or []
        if not vars_ or pno > len(pages_runs):
            continue
        runs = [r for r in pages_runs[pno - 1] if r["s"].strip() and r["y"] < FOOTER_TOP]
        boxes = []
        for r in runs:
            shape = _is_box(r)
            if shape:
                x0, y0, x1, y1 = _box_rect(r, shape)
                boxes.append({"shape": shape, "x0": x0, "y0": y0, "x1": x1, "y1": y1, "y": r["y"], "x": r["x"]})
        text_runs = [r for r in runs if not _is_box(r)]
        lines = _lines(text_runs)

        # labels: the text to the right of each box on its line, up to the next box
        for b in boxes:
            nxt = min([c["x"] for c in boxes if abs(c["y"] - b["y"]) <= LINE_TOL and c["x"] > b["x"]] or [1e9])
            parts = [r for r in text_runs if abs(r["y"] - b["y"]) <= LINE_TOL and b["x"] + 5 < r["x"] < nxt]
            b["label"] = " ".join(r["s"] for r in sorted(parts, key=lambda r: r["x"]))
            b["label_runs"] = parts
            b["lx1"] = max([r["x"] + r["w"] for r in parts] or [b["x1"]])

        # question headers: "12." or "A." at the left margin (the number can be its own run)
        heads = []
        for y, rs in lines:
            txt = "".join(r["s"] for r in rs).strip()
            m = re.match(r"^(\d+|[A-Z])\s*\.\s", txt + " ")
            if m and rs[0]["x"] < 80:
                heads.append((y, m.group(1)))
            elif txt.lower().startswith("consent"):
                heads.append((y, "Consent"))
        heads.sort()

        def region(paper_q):
            for i, (y, q) in enumerate(heads):
                if q == str(paper_q):
                    end = heads[i + 1][0] - 6 if i + 1 < len(heads) else FOOTER_TOP - 8
                    return y - 12, end
            return None

        used_boxes = set()
        grid_vars = [v for v in vars_ if spec["items"][v].get("grid")]
        if grid_vars:
            _grid(spec, grid_vars, boxes, lines, used_boxes, page, out, pno)

        for var in vars_:
            it = spec["items"][var]
            if it.get("grid"):
                continue
            reg = region(it["paper_q"])
            if reg is None:
                out["problems"].append(f"Page {pno}: question {it['paper_q']} ({var}) was not found on the blank form.")
                continue
            y0, y1 = reg
            if it["kind"] in ("single", "multi"):
                mine = [i for i, b in enumerate(boxes) if y0 <= b["y"] <= y1 and i not in used_boxes]
                # an item with a follow-up number question nested inside keeps only its own boxes
                if len(mine) < len(it["options"]):
                    out["problems"].append(f"Page {pno}: {var} has {len(it['options'])} options but "
                                           f"{len(mine)} boxes were found.")
                used_opts, assign = set(), {}
                for i in mine:
                    o = _match_label(it["options"], boxes[i]["label"], used_opts)
                    if o:
                        assign[i] = o["id"]
                        used_opts.add(o["id"])
                left = [i for i in mine if i not in assign]
                rest = [o for o in it["options"] if o["id"] not in used_opts]
                left.sort(key=lambda i: (boxes[i]["x"] > 300, boxes[i]["y"]))   # column, then down
                for i, o in zip(left, rest):
                    assign[i] = o["id"]
                    out["notes"].append(f"Page {pno}: {var} option \"{o['label']}\" was matched by position "
                                        f"to the box labelled \"{boxes[i]['label']}\".")
                for i in mine:
                    if i not in assign:
                        out["problems"].append(f"Page {pno}: an extra box (\"{boxes[i]['label']}\") inside {var} "
                                               "matches no option and is ignored.")
                for i, oid in assign.items():
                    b = boxes[i]
                    used_boxes.add(i)
                    page["boxes"].append({"var": var, "opt": oid, "shape": b["shape"], "x0": b["x0"],
                                          "y0": b["y0"], "x1": b["x1"], "y1": b["y1"], "lx1": b["lx1"]})
                    if it["kind"] == "multi" and oid == it.get("text_option"):
                        segs = [(r["y"], u) for r in b["label_runs"] for u in _underscores(r)]
                        if segs:
                            y, (ux0, ux1) = segs[-1]
                            page["zones"].append({"var": var, "role": "write_in", **_write_zone(y, ux0, ux1, page_w)})
                        else:
                            page["zones"].append({"var": var, "role": "write_in",
                                                  **_write_zone(b["y"], b["lx1"] + 4, page_w - 80, page_w)})
                            out["notes"].append(f"Page {pno}: {var} has no printed write-in line; "
                                                "the area right of the label is used.")
            else:
                # handwritten answer: the underscore line in its question, else the whole question area
                segs = []
                for y, rs in lines:
                    if y0 <= y <= y1:
                        for r in rs:
                            segs += [(y, u) for u in _underscores(r)]
                # a number question nested in another question's area takes the line after its own prompt
                taken = {(z["y0"], z["x0"]) for z in page["zones"]}
                segs = [s for s in segs if (s[0] - 17, max(s[1][0] - 6, 0)) not in taken]
                if segs:
                    y, (ux0, ux1) = segs[0]
                    page["zones"].append({"var": var, "role": "text", **_write_zone(y, ux0, ux1, page_w)})
                else:
                    page["zones"].append({"var": var, "role": "text", "x0": 60, "y0": y0, "x1": page_w - 60, "y1": y1})
                    out["notes"].append(f"Page {pno}: {var} has no printed answer line; "
                                        "the whole question area is checked for handwriting.")
        stray = [b for i, b in enumerate(boxes) if i not in used_boxes]
        for b in stray:
            out["notes"].append(f"Page {pno}: box \"{b['label']}\" at y={b['y']:.0f} belongs to no question "
                                "in the spec and is ignored.")
    return out


def _grid(spec, grid_vars, boxes, lines, used_boxes, page, out, pno):
    """Matrix: one row of boxes per statement, columns are the options left to right."""
    rows = {}
    for i, b in enumerate(boxes):
        rows.setdefault(round(b["y"]), []).append(i)
    box_rows = sorted((y, sorted(ix, key=lambda i: boxes[i]["x"])) for y, ix in rows.items() if len(ix) >= 2)
    # start line of each statement's text
    starts = []
    for v in grid_vars:
        target = norm(spec["items"][v].get("row_label") or spec["items"][v]["prompt"])
        hit = None
        for y, rs in lines:
            t = norm(" ".join(r["s"] for r in rs if r["x"] < 340))
            if t and len(t) >= 6 and (target.startswith(t[:30]) or t.startswith(target[:30])):
                hit = (y, rs)
                break
        if hit is None:
            out["problems"].append(f"Page {pno}: grid row {v} was not found on the blank form.")
            continue
        starts.append((hit[0], v, hit[1]))
    starts.sort()
    for k, (y, v, rs) in enumerate(starts):
        nxt = starts[k + 1][0] if k + 1 < len(starts) else FOOTER_TOP
        cand = [r for r in box_rows if y - 3 <= r[0] < nxt - 3]
        if not cand:
            out["problems"].append(f"Page {pno}: no boxes found for grid row {v}.")
            continue
        by, ix = cand[0]
        it = spec["items"][v]
        if len(ix) != len(it["options"]):
            out["problems"].append(f"Page {pno}: grid row {v} has {len(ix)} boxes for {len(it['options'])} options.")
        for i, o in zip(ix, it["options"]):
            b = boxes[i]
            used_boxes.add(i)
            page["boxes"].append({"var": v, "opt": o["id"], "shape": b["shape"], "x0": b["x0"], "y0": b["y0"],
                                  "x1": b["x1"], "y1": b["y1"], "lx1": b["x1"]})
        if it.get("text_col"):
            first_col = boxes[ix[0]]["x0"]
            page["zones"].append({"var": v, "role": "write_in", "x0": 76, "y0": y + 4,
                                  "x1": first_col - 22, "y1": min(by + 14, nxt - 2)})

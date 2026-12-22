"""Local web app: upload scans, watch progress, review flagged answers, export Excel.

Run:  python app.py            (then open http://127.0.0.1:5000)
Needs ANTHROPIC_API_KEY in the environment, or SURVEY_MOCK_FIXTURES=<json> for a demo.
"""
from __future__ import annotations

import json
import os
import re
import time
from datetime import date
from pathlib import Path

from flask import (Flask, abort, flash, jsonify, redirect, render_template,
                   request, send_file, url_for)
from werkzeug.utils import secure_filename

import assemble
import export
import extractor
import formspec
import pipeline
from store import Store

ROOT = Path(__file__).resolve().parent


def load_config() -> dict:
    cfg = {"form_dir": "config/forms/my_survey", "model": "claude-sonnet-5-5",
           "workers": 4, "dpi": 150}
    p = ROOT / "config" / "config.json"
    if p.exists():
        cfg.update(json.loads(p.read_text()))
    return cfg


def create_app(data_dir: str | None = None, mock_fixtures: str | None = None) -> Flask:
    cfg = load_config()
    form_dir = Path(os.environ.get("SURVEY_FORM_DIR") or cfg["form_dir"])
    if not form_dir.is_absolute():
        form_dir = ROOT / form_dir
    form = formspec.load_spec(str(form_dir / "spec.json"))
    store = Store(data_dir or os.environ.get("DATA_DIR") or str(ROOT / "data"))
    mock = mock_fixtures or os.environ.get("SURVEY_MOCK_FIXTURES")
    if mock:
        ex = extractor.MockExtractor(form, mock)
    else:
        ex = extractor.ClaudeExtractor(form, model=cfg["model"])
    runner = pipeline.Runner(store, ex, cfg)

    app = Flask(__name__)
    app.secret_key = os.environ.get("SECRET_KEY", "local-only-" + store.root.name)
    app.config["MAX_CONTENT_LENGTH"] = 2 * 1024 ** 3
    cache = {"v": -1, "surveys": []}

    def surveys():
        if cache["v"] != store.version:
            cache["surveys"] = assemble.build_surveys(form, store, cfg)
            cache["v"] = store.version
        return cache["surveys"]

    def find(key):
        for s in surveys():
            if s["key"] == key:
                return s
        abort(404)

    def needs_review(s):
        return [f for f in s["flags"] if not f["resolved"] and f["severity"] != "info"]

    def first_review_target(after_key=None, after_page=0):
        """Next (survey, page) with an open flag, searching forward from the current spot."""
        order = surveys()
        started = after_key is None
        for s in order:
            if not started:
                if s["key"] == after_key:
                    started = True
                    pages = sorted({f["page"] or 1 for f in needs_review(s) if (f["page"] or 1) > after_page})
                    if pages:
                        return s["key"], pages[0]
                continue
            pages = sorted({f["page"] or 1 for f in needs_review(s)})
            if pages:
                return s["key"], pages[0]
        return None

    app.jinja_env.globals.update(
        TOTAL=form["total_pages"], PAGE_ITEMS=form["pages"], ITEMS=form["items"],
        FORM_NAME=form["name"],
        mock=bool(mock), has_key=bool(os.environ.get("ANTHROPIC_API_KEY")), model=cfg["model"])

    # --------------------------------------------------------------- dashboard
    @app.get("/")
    def index():
        ss = surveys()
        stats = {
            "files": len(store.registry()), "surveys": len(ss),
            "clean": sum(s["status"] == "clean" for s in ss),
            "reviewed": sum(s["status"] == "reviewed" for s in ss),
            "needs": sum(s["status"] == "needs review" for s in ss),
            "open_flags": sum(len(needs_review(s)) for s in ss),
        }
        roster = store.roster()
        seen = {s["id"] for s in ss}
        reg = store.registry()
        files = [{"hash": h, **reg[h]} for h in sorted(reg, key=lambda h: reg[h]["name"].lower())]
        inbox = sorted(p.name for p in (store.root / "inbox").glob("*.pdf"))
        return render_template("index.html", stats=stats, files=files, inbox=inbox,
                               roster_n=len(roster),
                               roster_missing=len([r for r in roster if r not in seen]),
                               status=runner.status)

    @app.get("/api/status")
    def api_status():
        st = dict(runner.status)
        st["version"] = store.version
        return jsonify(st)

    @app.post("/upload")
    def upload():
        saved = []
        for f in request.files.getlist("pdfs"):
            name = secure_filename(f.filename or "")
            if not name.lower().endswith(".pdf"):
                continue
            dest = store.root / "inbox" / name
            f.save(dest)
            saved.append(str(dest))
        if not saved:
            flash("No PDF files were selected.", "warn")
        elif runner.start(saved):
            flash(f"Processing {len(saved)} file(s).", "ok")
        else:
            flash("Files saved to the inbox, but processing is already running. Press 'Process inbox' when it finishes.", "warn")
        return redirect(url_for("index"))

    @app.post("/process")
    def process():
        paths = [str(p) for p in sorted((store.root / "inbox").glob("*.pdf"),
                                        key=lambda p: [int(t) if t.isdigit() else t.lower()
                                                       for t in re.split(r"(\d+)", p.name)])]
        if not paths:
            flash("The inbox is empty. Put PDFs in the data/inbox folder or upload them above.", "warn")
        elif not mock and not os.environ.get("ANTHROPIC_API_KEY"):
            flash("ANTHROPIC_API_KEY is not set, so pages cannot be read.", "err")
        elif not runner.start(paths):
            flash("Processing is already running.", "warn")
        else:
            flash(f"Processing {len(paths)} file(s) from the inbox. Finished pages are skipped.", "ok")
        return redirect(url_for("index"))

    @app.post("/files/<fhash>/remove")
    def remove_file(fhash):
        if not re.fullmatch(r"[0-9a-f]{12}", fhash):
            abort(400)
        store.remove_file(fhash)
        flash("Removed that file's pages and readings. The PDF in the inbox was not deleted.", "ok")
        return redirect(url_for("index"))

    @app.post("/roster")
    def roster():
        text = request.form.get("text", "")
        up = request.files.get("file")
        if up and up.filename:
            text = up.read().decode("utf-8-sig", "replace")
        store.save_roster(text)
        flash(f"Roster saved: {len(store.roster())} IDs.", "ok")
        return redirect(url_for("index"))

    # ------------------------------------------------------------------ lists
    @app.get("/surveys")
    def survey_list():
        show = request.args.get("show", "review")
        rows = surveys()
        if show == "review":
            rows = [s for s in rows if s["status"] == "needs review"]
        elif show in ("clean", "reviewed"):
            rows = [s for s in rows if s["status"] == show]
        order = sorted(rows, key=lambda s: (str(type(s["id"])), s["id"] if isinstance(s["id"], int) else 0))
        return render_template("surveys.html", rows=order, show=show, needs=needs_review)

    @app.get("/flags")
    def flag_queue():
        rows = []
        for s in surveys():
            for f in s["flags"]:
                if not f["resolved"] and f["severity"] != "info":
                    rows.append((s, f))
        return render_template("flags.html", rows=rows)

    @app.get("/next")
    def next_flag():
        t = first_review_target(request.args.get("key"), int(request.args.get("page", 0)))
        if not t:
            flash("Nothing left to review.", "ok")
            return redirect(url_for("index"))
        return redirect(url_for("survey_view", key=t[0], page=t[1]))

    # ------------------------------------------------------------- one survey
    @app.get("/survey/<key>")
    def survey_view(key):
        s = find(key)
        page = min(max(int(request.args.get("page", 1)), 1), form["total_pages"])
        pg = s["pages"].get(page)
        page_flags = {p: [f for f in s["flags"] if not f["resolved"] and f["severity"] != "info"
                          and (f["page"] or 1) == p] for p in range(1, form["total_pages"] + 1)}
        return render_template("survey.html", s=s, page=page, pg=pg, page_flags=page_flags,
                               vars=form["pages"][page],
                               page_level=[f for f in s["flags"] if f["var"] == "" and (f["page"] in (None, page))])

    @app.post("/survey/<key>/save")
    def survey_save(key):
        s = find(key)
        page = int(request.form.get("page", 1))
        changed = 0
        for var in form["pages"][page]:
            item = form["items"][var]
            cur = s["items"][var]
            if item["kind"] in ("single", "multi"):
                sel = request.form.getlist("sel_" + var)
                sel = [x for x in sel if x]
                txt = request.form.get("txt_" + var, "").strip() or None
            else:
                sel, txt = [], (request.form.get("txt_" + var, "").strip() or None)
            old_sel, old_txt = cur["selection"]["selected"], cur["selection"]["text"]
            has_open = any(not f["resolved"] and f["var"] == var for f in s["flags"])
            if sorted(sel) != sorted(old_sel) or (txt or None) != (old_txt or None):
                store.set_override(key, var, {"selected": sel, "text": txt})
                changed += 1
            elif has_open:
                store.set_override(key, var, {"confirmed": True})
                changed += 1
        if request.form.get("ack_page_level"):
            store.set_override(key, "", {"confirmed": True})
            changed += 1
        flash(f"Saved page {page} ({changed} item(s) confirmed or changed).", "ok")
        if request.form.get("go") == "next":
            t = first_review_target(key, page)
            if t:
                return redirect(url_for("survey_view", key=t[0], page=t[1]))
            t = first_review_target()
            if t:
                return redirect(url_for("survey_view", key=t[0], page=t[1]))
            return redirect(url_for("index"))
        return redirect(url_for("survey_view", key=key, page=page))

    @app.post("/survey/<key>/undo/<var>")
    def survey_undo(key, var):
        store.clear_override(key, var)
        return redirect(request.referrer or url_for("survey_view", key=key))

    @app.get("/img/<fhash>/<int:idx>")
    def page_img(fhash, idx):
        if not re.fullmatch(r"[0-9a-f]{12}", fhash):
            abort(400)
        p = store.page_image(fhash, idx)
        if not p.exists():
            abort(404)
        return send_file(p, mimetype="image/jpeg", max_age=3600)

    # ------------------------------------------------------------------ export
    @app.get("/export.xlsx")
    def export_xlsx():
        buf = export.build_workbook(surveys(), form, store.roster())
        base = re.sub(r"[^A-Za-z0-9]+", "_", form["name"]).strip("_") or "Survey"
        name = f"{base}_{date.today():%Y-%m-%d}.xlsx"
        return send_file(buf, as_attachment=True, download_name=name,
                         mimetype="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")

    return app


if __name__ == "__main__":
    host = os.environ.get("HOST", "127.0.0.1")   # keep local: these pages are sensitive data
    create_app().run(host=host, port=int(os.environ.get("PORT", 5000)), threaded=True)

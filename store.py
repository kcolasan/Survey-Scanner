"""On-disk state.  Everything the app knows is derived from three things:

  data/raw/<file>/pNNN.json     what the model read from each page (never edited)
  data/overrides.json           corrections made by a person in the review screen
  data/roster.txt               optional list of valid respondent IDs

so re-running assemble() always gives a consistent dataset.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import threading
import time
from pathlib import Path


def natural_key(s: str):
    return [int(t) if t.isdigit() else t.lower() for t in re.split(r"(\d+)", s)]


class Store:
    def __init__(self, root: str):
        self.root = Path(root)
        for sub in ("raw", "pages", "inbox"):
            (self.root / sub).mkdir(parents=True, exist_ok=True)
        self.lock = threading.RLock()
        self.version = 0          # bumps whenever anything changes (cache key)

    # ---- helpers ---------------------------------------------------------
    def _read(self, name, default):
        p = self.root / name
        if p.exists():
            try:
                return json.loads(p.read_text())
            except json.JSONDecodeError:
                return default
        return default

    def _write(self, name, obj):
        p = self.root / name
        tmp = p.with_suffix(p.suffix + ".tmp")
        tmp.write_text(json.dumps(obj, indent=1, ensure_ascii=False))
        os.replace(tmp, p)

    def bump(self):
        with self.lock:
            self.version += 1

    # ---- files -----------------------------------------------------------
    @staticmethod
    def file_hash(path) -> str:
        h = hashlib.sha1()
        with open(path, "rb") as f:
            for chunk in iter(lambda: f.read(1 << 20), b""):
                h.update(chunk)
        return h.hexdigest()[:12]

    def registry(self) -> dict:
        return self._read("files.json", {})

    def register_file(self, fhash: str, name: str, n_pages: int):
        with self.lock:
            reg = self.registry()
            reg[fhash] = {"name": name, "pages": n_pages, "added": time.time()}
            self._write("files.json", reg)
            self.bump()

    def page_image(self, fhash: str, idx: int) -> Path:
        return self.root / "pages" / fhash / f"p{idx + 1:04d}.jpg"

    def raw_path(self, fhash: str, idx: int) -> Path:
        return self.root / "raw" / fhash / f"p{idx + 1:04d}.json"

    def load_raw(self, fhash: str, idx: int):
        p = self.raw_path(fhash, idx)
        if p.exists():
            try:
                return json.loads(p.read_text())
            except json.JSONDecodeError:
                return None
        return None

    def save_raw(self, fhash: str, idx: int, raw: dict):
        p = self.raw_path(fhash, idx)
        p.parent.mkdir(parents=True, exist_ok=True)
        tmp = p.with_suffix(".tmp")
        tmp.write_text(json.dumps(raw, ensure_ascii=False))
        os.replace(tmp, p)
        self.bump()

    def remove_file(self, fhash: str):
        with self.lock:
            reg = self.registry()
            reg.pop(fhash, None)
            self._write("files.json", reg)
            for sub in ("raw", "pages"):
                shutil.rmtree(self.root / sub / fhash, ignore_errors=True)
            self.bump()

    # ---- overrides (human corrections) --------------------------------------
    def overrides(self) -> dict:
        return self._read("overrides.json", {})

    def set_override(self, survey_key: str, var: str, entry: dict):
        with self.lock:
            ov = self.overrides()
            entry = dict(entry, at=time.strftime("%Y-%m-%d %H:%M:%S"))
            ov.setdefault(survey_key, {})[var] = entry
            self._write("overrides.json", ov)
            self.bump()

    def clear_override(self, survey_key: str, var: str):
        with self.lock:
            ov = self.overrides()
            if ov.get(survey_key, {}).pop(var, None) is not None:
                self._write("overrides.json", ov)
                self.bump()

    # ---- roster ---------------------------------------------------------------
    def roster(self) -> set:
        p = self.root / "roster.txt"
        if not p.exists():
            return set()
        out = set()
        for tok in re.split(r"[\s,;]+", p.read_text()):
            tok = tok.strip()
            if tok.isdigit():
                out.add(int(tok))
            elif tok and not tok.lower().startswith(("id", "member")):
                out.add(tok)
        return out

    def save_roster(self, text: str):
        (self.root / "roster.txt").write_text(text)
        self.bump()

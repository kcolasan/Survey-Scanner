"""Render PDFs to page images and read every page.  Safe to stop and restart:
pages that were already read successfully are never sent to the API again."""
from __future__ import annotations

import shutil
import threading
import time
import traceback
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from extractor import ExtractionError


def render_pdf(pdf_path: str, out_dir: Path, dpi: int = 150) -> int:
    """Render each page to out_dir/pNNNN.jpg and return the page count."""
    from pdf2image import convert_from_path, pdfinfo_from_path
    out_dir.mkdir(parents=True, exist_ok=True)
    n = int(pdfinfo_from_path(pdf_path)["Pages"])
    have = sum(1 for i in range(n) if (out_dir / f"p{i + 1:04d}.jpg").exists())
    if have == n:
        return n
    step = 20  # render in chunks to keep memory flat on long files
    for first in range(1, n + 1, step):
        last = min(first + step - 1, n)
        pages = convert_from_path(pdf_path, dpi=dpi, first_page=first, last_page=last)
        for k, im in enumerate(pages):
            im.convert("RGB").save(out_dir / f"p{first + k:04d}.jpg", "JPEG", quality=82)
    return n


class Runner:
    def __init__(self, store, extractor, cfg):
        self.store, self.extractor, self.cfg = store, extractor, cfg
        self.thread = None
        self.status = self._blank()
        self._lock = threading.Lock()

    @staticmethod
    def _blank():
        return {"running": False, "files_total": 0, "files_done": 0, "pages_total": 0,
                "pages_done": 0, "current": "", "errors": [], "started": None, "finished": None}

    # ------------------------------------------------------------------ api
    def start(self, pdf_paths: list[str]) -> bool:
        with self._lock:
            if self.status["running"]:
                return False
            self.status = self._blank()
            self.status.update(running=True, files_total=len(pdf_paths), started=time.time())
        self.thread = threading.Thread(target=self._run, args=(pdf_paths,), daemon=True)
        self.thread.start()
        return True

    def wait(self):
        if self.thread:
            self.thread.join()

    # ------------------------------------------------------------- internals
    def _err(self, msg):
        with self._lock:
            self.status["errors"].append(msg)
            self.status["errors"] = self.status["errors"][-50:]

    def _run(self, pdf_paths):
        try:
            for path in pdf_paths:
                with self._lock:
                    self.status["current"] = Path(path).name
                try:
                    self._do_file(path)
                except Exception as e:  # keep going with the other files
                    self._err(f"{Path(path).name}: {e}")
                    traceback.print_exc()
                with self._lock:
                    self.status["files_done"] += 1
        finally:
            with self._lock:
                self.status.update(running=False, finished=time.time(), current="")
            self.store.bump()

    def _do_file(self, path):
        st = self.store
        fhash = st.file_hash(path)
        name = Path(path).name
        n = render_pdf(path, st.root / "pages" / fhash, self.cfg.get("dpi", 150))
        st.register_file(fhash, name, n)
        with self._lock:
            self.status["pages_total"] += n

        def todo(i):
            r = st.load_raw(fhash, i)
            return r is None or r.get("error")

        def read(i, spec_page):
            try:
                raw = self.extractor.extract(str(st.page_image(fhash, i)), spec_page, i)
            except ExtractionError as e:
                raw = {"error": str(e), "spec_page": None}
                self._err(f"{name} scan page {i + 1}: {e}")
            st.save_raw(fhash, i, raw)
            return raw

        pending = [i for i in range(n) if todo(i)]
        with self._lock:
            self.status["pages_done"] += n - len(pending)
        total = self.extractor.form["total_pages"]
        workers = int(self.cfg.get("workers", 4))
        # pass 1: assume pages arrive in order (page 1..12, 1..12, ...)
        with ThreadPoolExecutor(max_workers=workers) as ex:
            for _ in ex.map(lambda i: (read(i, i % total + 1), self._tick())[0], pending):
                pass
        # pass 2: any page whose printed number disagrees with its position is re-read
        # with the right question list (this is what keeps a shuffled stack from corrupting data)
        redo = []
        for i in pending:
            raw = st.load_raw(fhash, i)
            if raw and not raw.get("error"):
                fp = raw.get("footer_page")
                if fp is not None and fp != raw["spec_page"]:
                    redo.append((i, fp))
        if redo:
            with ThreadPoolExecutor(max_workers=workers) as ex:
                list(ex.map(lambda t: read(*t), redo))

    def _tick(self):
        with self._lock:
            self.status["pages_done"] += 1

"""Read one scanned page with Claude vision and return structured marks.

The model is only asked to *report what is marked on the page*.  Mapping marks
to codes, double-mark handling and validation all happen in resolve.py, so the
rules stay deterministic and auditable.

The request asks for JSON that matches a per-page schema (structured outputs,
`output_config.format`).  Current models reject a forced `tool_choice`, so that is
not used.  `request_body()` and `parse_response()` are shared with the browser
version of the app, which sends the same request from the page.

Only `requests` is needed here (no SDK).  Set ANTHROPIC_API_KEY.  ANTHROPIC_BASE_URL
may be set to point at a proxy or a test server.
"""
from __future__ import annotations

import base64
import json
import os
import time

API_VERSION = "2023-06-01"
DEFAULT_MODEL = "claude-sonnet-5-5"
DEFAULT_EFFORT = "medium"
MAX_TOKENS = 16000

SYSTEM = (
    "You are a careful data-entry transcriber for scanned paper surveys. You report "
    "exactly what the respondent marked or wrote. You never guess, never infer an "
    "answer from context, and never fill in a blank. If something is unclear, say so "
    "using the 'uncertain' field or the note field."
)

RULES = """READING RULES
- Each answer option has a printed empty circle or square. An EMPTY printed circle/square is NOT a mark.
- A mark can be a check, an X, a slash, a scribble, a fully filled circle, or a circle drawn around the option. Pen may be blue or black.
- Match each mark to the option by the label text printed beside it, not by position. Some questions use two columns of options.
- Report every option that carries a deliberate mark in "marked" (use the option numbers given below). If a question has two marked options, report both; do not choose between them. This includes a mark plus a circled correction.
- Use "uncertain" only for a faint stray mark, smudge or partial mark you cannot call deliberate.
- A mark that has been completely scribbled out or erased by the respondent is not a mark.
- Handwriting: transcribe exactly what is written. Use "[illegible]" for words you cannot read. Never invent text. Return an empty string when nothing is written.
- Ignore staff annotations in the margins, printed headers and footers, and any redaction marks.
- Report only what is on THIS page. Do not guess answers for items you cannot see."""


# ---------------------------------------------------------------- page spec ---
def describe_items(form: dict, page: int) -> str:
    lines = []
    for var in form["pages"].get(page, []):
        it = form["items"][var]
        head = f'ITEM "{var}" (paper question {it["paper_q"]}) - '
        if it["kind"] == "single":
            what = "ROW of a grid; choose among the three column headings" if it.get("grid") \
                else "choose ONE (single select)"
            q = it.get("row_label") or it["prompt"]
            lines.append(head + what + f'\n  Text: {q}')
            lines.append("  Options: " + "; ".join(f'{o["id"]} = {o["label"]}' for o in it["options"]))
            if it.get("text_col"):
                lines.append('  This row also has a space to write in text: put it in "write_in".')
        elif it["kind"] == "multi":
            lines.append(head + "check all that apply (multi select)\n  Text: " + it["prompt"])
            lines.append("  Options: " + "; ".join(f'{o["id"]} = {o["label"]}' for o in it["options"]))
            lines.append(f'  Option {it["text_option"]} has a handwritten line after it: put that text in "write_in" '
                         "(even if its box is not checked).")
        else:
            extra = {"zip": " 5-digit zip code.", "number": " A whole number."}.get(it["kind"], "")
            if it.get("hint"):
                extra = " " + it["hint"]
            lines.append(head + "handwritten entry" + f'\n  Text: {it["prompt"]}.{extra}')
    return "\n".join(lines)


def page_prompt(form: dict, page: int) -> str:
    body = describe_items(form, page)
    if not body:
        body = "(This page should have no answers on it. Just report the page number.)"
    total = form["total_pages"]
    notes = "".join(f"- {n}\n" for n in form.get("reading_notes", []))
    return (f"This is one scanned page of the paper form '{form['name']}'. By position it should be "
            f"page {page} of {total}. The page number is {form['page_marker']}: report X and the total "
            f"exactly as printed, then the items below.\n\n"
            f"{RULES}\n{notes}\nITEMS ON THIS PAGE\n{body}")


def page_schema(form: dict, page: int) -> dict:
    props, req = {}, []
    for var in form["pages"].get(page, []):
        it = form["items"][var]
        if it["kind"] in ("single", "multi"):
            ids = [o["id"] for o in it["options"]]
            p = {"type": "object", "additionalProperties": False, "required": ["marked"], "properties": {
                "marked": {"type": "array", "items": {"type": "string", "enum": ids}},
                "uncertain": {"type": "array", "items": {"type": "string", "enum": ids}},
                "note": {"type": "string"}}}
            if it["kind"] == "multi" or it.get("text_col"):
                p["properties"]["write_in"] = {"type": "string"}
        else:
            p = {"type": "object", "additionalProperties": False, "required": ["text"], "properties": {
                "text": {"type": "string"}, "legible": {"type": "boolean"},
                "note": {"type": "string"}}}
        props[var] = p
        req.append(var)
    top = {
        "footer_page_number": {"type": ["integer", "null"],
                               "description": "X from the printed page number; null if unreadable"},
        "footer_page_total": {"type": ["integer", "null"]},
        "items": {"type": "object", "additionalProperties": False, "properties": props, "required": req},
        "page_note": {"type": "string"},
    }
    vn = form["settings"].get("check_visible_name")
    if vn and page == vn["page"]:
        top["legible_name_present"] = {
            "type": "boolean",
            "description": "true if a person's name is legibly written anywhere on the page "
                           "(not redacted). Do not transcribe it."}
    return {"type": "object", "additionalProperties": False, "properties": top,
            "required": ["footer_page_number", "items"]}


# ---------------------------------------------------------------- request ---
def request_body(form: dict, spec_page: int, image_b64_data: str,
                 model: str | None = None, effort: str | None = None) -> dict:
    """The Messages API request for one page (shared with the browser version)."""
    return {
        "model": model or DEFAULT_MODEL, "max_tokens": MAX_TOKENS,
        "system": SYSTEM,
        "output_config": {"effort": effort or DEFAULT_EFFORT,
                          "format": {"type": "json_schema", "schema": page_schema(form, spec_page)}},
        "messages": [{"role": "user", "content": [
            {"type": "image", "source": {"type": "base64", "media_type": "image/jpeg",
                                         "data": image_b64_data}},
            {"type": "text", "text": page_prompt(form, spec_page)}]}],
    }


class RetryableResponse(Exception):
    """A 200 response whose output can't be used, but a new attempt may succeed."""


def parse_response(resp: dict, form: dict, spec_page: int) -> dict:
    """Turn a Messages API response into the stored raw-page format.

    Raises ExtractionError for a response that will not improve on retry (refusal),
    RetryableResponse for one that might (schema failure, truncated output)."""
    stop = resp.get("stop_reason")
    if stop == "refusal":
        raise ExtractionError("the model declined to read this page (refusal)")
    if stop in ("schema_enforcement_failed", "max_tokens"):
        raise RetryableResponse(f"unusable output (stop_reason {stop})")
    text = "".join(b.get("text", "") for b in resp.get("content", []) if b.get("type") == "text")
    try:
        data = json.loads(text)
    except json.JSONDecodeError:
        raise RetryableResponse("response was not valid JSON")
    if not isinstance(data, dict):
        raise RetryableResponse("response JSON was not an object")
    return normalise(data, form, spec_page)


# ------------------------------------------------------------------ images ---
def image_b64(path: str, max_side: int = 1800, quality: int = 85) -> str:
    from io import BytesIO

    from PIL import Image
    im = Image.open(path).convert("RGB")
    if max(im.size) > max_side:
        s = max_side / max(im.size)
        im = im.resize((int(im.width * s), int(im.height * s)), Image.LANCZOS)
    buf = BytesIO()
    im.save(buf, "JPEG", quality=quality)
    return base64.b64encode(buf.getvalue()).decode()


# ----------------------------------------------------------------- clients ---
class ClaudeExtractor:
    def __init__(self, form, api_key=None, model=None, base_url=None, max_tries=5, effort=None):
        self.form = form
        self.api_key = api_key or os.environ.get("ANTHROPIC_API_KEY", "")
        self.model = model or os.environ.get("CLAUDE_MODEL", DEFAULT_MODEL)
        self.effort = effort or os.environ.get("CLAUDE_EFFORT", DEFAULT_EFFORT)
        self.base_url = (base_url or os.environ.get("ANTHROPIC_BASE_URL")
                         or "https://api.anthropic.com").rstrip("/")
        self.max_tries = max_tries

    def extract(self, image_path: str, spec_page: int, idx: int = 0) -> dict:
        import requests
        body = request_body(self.form, spec_page, image_b64(image_path), self.model, self.effort)
        headers = {"x-api-key": self.api_key, "anthropic-version": API_VERSION,
                   "content-type": "application/json"}
        last = None
        for attempt in range(self.max_tries):
            try:
                r = requests.post(f"{self.base_url}/v1/messages", headers=headers,
                                  data=json.dumps(body), timeout=300)
            except requests.RequestException as e:
                last = f"network error: {e}"
            else:
                if r.status_code == 200:
                    try:
                        return parse_response(r.json(), self.form, spec_page)
                    except RetryableResponse as e:
                        last = str(e)
                elif r.status_code in (408, 409, 429, 500, 502, 503, 529):
                    last = f"HTTP {r.status_code}: {r.text[:200]}"
                else:  # 400/401/403/404 etc: retrying will not help
                    raise ExtractionError(f"HTTP {r.status_code}: {r.text[:300]}")
            time.sleep(min(2 ** attempt, 30))
        raise ExtractionError(last or "unknown error")


class MockExtractor:
    """Replays saved page results (used for tests and for trying the UI with no API key)."""

    def __init__(self, form, fixtures_path):
        self.form = form
        with open(fixtures_path) as f:
            self.pages = json.load(f)["pages"]

    def extract(self, image_path, spec_page, idx=0):
        raw = self.pages[idx % len(self.pages)]
        return normalise(raw, self.form, spec_page, keep_all=True)


class ExtractionError(Exception):
    pass


def normalise(data: dict, form: dict, spec_page: int, keep_all: bool = False) -> dict:
    """Coerce a model response into the stored raw-page format."""
    fp = data.get("footer_page_number")
    fp = fp if isinstance(fp, int) and 1 <= fp <= form["total_pages"] else None
    ft = data.get("footer_page_total")
    out = {"footer_page": fp, "footer_total": ft if isinstance(ft, int) else None,
           "spec_page": spec_page, "items": {}, "page_note": data.get("page_note", ""),
           "legible_name_present": bool(data.get("legible_name_present", False))}
    for var, v in (data.get("items") or {}).items():
        if var in form["items"] and (keep_all or var in form["pages"].get(spec_page, [])):
            out["items"][var] = v
    return out
